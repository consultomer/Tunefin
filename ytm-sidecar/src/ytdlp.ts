import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';

/**
 * Why a yt-dlp run failed, when it's something the user can act on:
 * - `cookies_expired`: YouTube no longer accepts the account's cookies; the user must reconnect.
 * - `bot_check`: YouTube asked to "confirm you're not a bot". Fresh cookies usually fix it; if it
 *   keeps happening with fresh cookies, the server's IP is blocked.
 */
export type YtDlpErrorKind = 'cookies_expired' | 'bot_check' | 'other';

export class YtDlpError extends Error {
  readonly kind: YtDlpErrorKind;
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {
    super(message);
    this.kind = classify(stderr);
  }
}

export function classify(stderr: string): YtDlpErrorKind {
  // yt-dlp prints this WARNING when the cookies it was given turn out to be logged out.
  if (/account cookies are no longer valid/i.test(stderr)) return 'cookies_expired';
  if (/sign in to confirm you.{1,3}re not a bot/i.test(stderr)) return 'bot_check';
  return 'other';
}

/** Thrown when a request names a Jellyfin account that has no YouTube cookies stored. */
export class NoAccountError extends Error {}

/** Account keys are Jellyfin user ids in "N" format (32 hex chars). */
export function isValidAccount(account: string): boolean {
  return /^[0-9a-f]{32}$/.test(account);
}

/** True if the Jellyfin plugin has stored YouTube cookies for this account. */
export function hasAccount(account: string): boolean {
  return isValidAccount(account) && existsSync(path.join(config.userCookiesDir, `${account}.cookies.txt`));
}

// ---- cookies ----------------------------------------------------------------------
//
// YouTube rotates session cookies while they're in use, and yt-dlp writes the refreshed ones back
// to its --cookies file. We keep that refreshed "working copy" per account in COOKIE_STATE_DIR, so
// it survives container restarts. Without it the sidecar would fall back to the plugin's original
// file after every restart, which YouTube may already have rotated out.
//
// The original (written by the Jellyfin plugin, mounted read-only) is never modified. When the user
// reconnects, the original's mtime/size changes and the working copy is re-seeded from it.

let stateDir: string | undefined;
function cookieStateDir(): string {
  if (stateDir) return stateDir;
  if (config.cookieStateDir) {
    try {
      mkdirSync(config.cookieStateDir, { recursive: true, mode: 0o700 });
      accessSync(config.cookieStateDir, constants.W_OK);
      // Per-run copies left behind by a crash or restart are stale.
      for (const f of readdirSync(config.cookieStateDir)) {
        if (f.endsWith('.run') || f.endsWith('.tmp')) rmSync(path.join(config.cookieStateDir, f), { force: true });
      }
      return (stateDir = config.cookieStateDir);
    } catch (err) {
      console.warn(
        `COOKIE_STATE_DIR ${config.cookieStateDir} is not writable (${(err as Error).message}); ` +
          'refreshed YouTube cookies will be lost on restart',
      );
    }
  }
  // Private dir (not sticky /tmp, where protected_regular blocks rewriting foreign-owned files).
  return (stateDir = mkdtempSync(path.join(os.tmpdir(), 'ytm-cookies-')));
}

function sourceFile(account?: string): string | undefined {
  if (account) {
    if (!isValidAccount(account)) throw new NoAccountError('invalid account');
    return path.join(config.userCookiesDir, `${account}.cookies.txt`);
  }
  return config.cookiesFile;
}

/**
 * Path of the account's working copy, (re-)seeded from the plugin's file when that changed.
 * Returns undefined when there are no cookies to use (no account and no server-wide file).
 */
function workingCookies(account?: string): string | undefined {
  const src = sourceFile(account);
  if (!src) return undefined;

  let stamp: string;
  try {
    const st = statSync(src);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    if (account) throw new NoAccountError('this user has not connected a YouTube account');
    return undefined;
  }

  const dir = cookieStateDir();
  const key = account ?? '_server';
  const file = path.join(dir, `${key}.cookies.txt`);
  const stampFile = path.join(dir, `${key}.source`);
  let seededFrom: string | undefined;
  try {
    seededFrom = readFileSync(stampFile, 'utf8').trim();
  } catch {
    /* first use */
  }
  if (seededFrom !== stamp || !existsSync(file)) {
    writeAtomic(file, readFileSync(src));
    writeAtomic(stampFile, stamp);
  }
  return file;
}

function writeAtomic(file: string, data: string | Buffer): void {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, file);
}

/** Current cookies.txt text for an account (the refreshed working copy), for non-yt-dlp callers. */
export function readAccountCookies(account: string): string {
  const file = workingCookies(account);
  if (!file) throw new NoAccountError('this user has not connected a YouTube account');
  return readFileSync(file, 'utf8');
}

/**
 * A per-run copy of the working cookies. Several yt-dlp processes run at once and each rewrites
 * its --cookies file on exit, so each gets its own copy; a successful run then atomically replaces
 * the working copy with what yt-dlp saved (last writer wins, and every candidate is fresh).
 */
function runCookies(account?: string): { file: string; commit(stderr: string): void; discard(): void } | undefined {
  const working = workingCookies(account);
  if (!working) return undefined;
  const before = readFileSync(working);
  const file = `${working}.${randomBytes(6).toString('hex')}.run`;
  writeFileSync(file, before, { mode: 0o600 });
  const hadLogin = before.includes('LOGIN_INFO');
  const discard = () => rmSync(file, { force: true });
  return {
    file,
    discard,
    commit(stderr) {
      try {
        const saved = readFileSync(file, 'utf8');
        // Only keep a complete Netscape cookie file that is still signed in. YouTube signs a
        // session out by clearing LOGIN_INFO; saving that would throw away the user's login.
        const ok =
          saved.includes('\t') &&
          /SAPISID/.test(saved) &&
          (!hadLogin || saved.includes('LOGIN_INFO')) &&
          classify(stderr) !== 'cookies_expired';
        if (ok) renameSync(file, working);
        else discard();
      } catch {
        discard();
      }
    },
  };
}

/** Arguments shared by every yt-dlp invocation (without cookies). */
export function baseArgs(): string[] {
  // No --no-warnings: yt-dlp reports expired cookies only as a WARNING, and we classify stderr.
  const args = ['--ignore-config', '--no-playlist', '--no-progress', '--js-runtimes', config.ytDlpJsRuntime];
  if (config.potProviderUrl) {
    // bgutil-ytdlp-pot-provider: generates the PO tokens YouTube wants before it serves audio.
    args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${config.potProviderUrl}`);
  }
  return args;
}

/**
 * Run yt-dlp with an argv array (never a shell string, so user-provided
 * metadata can't inject commands). Resolves with stdout.
 */
export function runYtDlp(args: string[], timeoutMs: number, account?: string): Promise<string> {
  let cookies: ReturnType<typeof runCookies>;
  try {
    cookies = runCookies(account);
  } catch (err) {
    return Promise.reject(err);
  }
  const fullArgs = [...baseArgs(), ...(cookies ? ['--cookies', cookies.file] : []), ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(config.ytDlpPath, fullArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      stderr += d;
      if (stderr.length > 64_000) stderr = stderr.slice(-32_000);
    });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      cookies?.discard();
      reject(new YtDlpError(`yt-dlp timed out after ${timeoutMs} ms`, null, stderr));
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      cookies?.discard();
      reject(new YtDlpError(`failed to start yt-dlp: ${err.message}`, null, ''));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        cookies?.commit(stderr);
        resolve(stdout);
      } else {
        cookies?.discard();
        const lastError = stderr.split('\n').filter((l) => l.includes('ERROR')).pop() ?? stderr.trim().split('\n').pop() ?? '';
        reject(new YtDlpError(`yt-dlp exited with code ${code}: ${lastError}`, code, stderr));
      }
    });
  });
}

/** YouTube video IDs are exactly 11 chars of [A-Za-z0-9_-]. */
export function isValidVideoId(id: string): boolean {
  return /^[A-Za-z0-9_-]{11}$/.test(id);
}

export function watchUrl(videoId: string): string {
  return `https://music.youtube.com/watch?v=${videoId}`;
}
