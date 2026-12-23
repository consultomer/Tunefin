# syntax=docker/dockerfile:1

# ---- build -------------------------------------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime -----------------------------------------------------------------
FROM node:22-bookworm-slim

# ffmpeg: remux/extract + thumbnail embedding. python3 + pip: yt-dlp from PyPI so the
# "default" extras (mutagen for Opus cover art, yt-dlp-ejs for YouTube's JS challenges) come along.
# bgutil-ytdlp-pot-provider: yt-dlp plugin that fetches PO tokens from the bgutil-provider container
# (POT_PROVIDER_URL). Keep its version equal to that container's image tag.
ARG BGUTIL_POT_VERSION=2.0.2
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates tini \
 && pip3 install --no-cache-dir --break-system-packages "yt-dlp[default]" "bgutil-ytdlp-pot-provider==${BGUTIL_POT_VERSION}" \
 && apt-get purge -y python3-pip && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production PORT=8787 MUSIC_DIR=/music COOKIE_STATE_DIR=/state
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# Run as the same UID/GID as Jellyfin (override with `user:` in compose) so files are readable.
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/server.js"]
