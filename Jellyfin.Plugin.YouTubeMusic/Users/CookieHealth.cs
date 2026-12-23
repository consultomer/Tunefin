using System;
using System.IO;
using System.Text.Json;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.YouTubeMusic.Users;

/// <summary>A problem with a user's YouTube connection that they can fix by reconnecting.</summary>
public sealed class CookieProblem
{
    /// <summary>Gets or sets the sidecar's code: "cookies_expired" or "bot_check".</summary>
    public string Code { get; set; } = string.Empty;

    /// <summary>Gets or sets the message shown to the user.</summary>
    public string Message { get; set; } = string.Empty;

    /// <summary>Gets or sets when it was first seen (UTC).</summary>
    public DateTime Since { get; set; }

    /// <summary>Gets or sets when it was last seen (UTC).</summary>
    public DateTime LastSeen { get; set; }
}

/// <summary>
/// Remembers when YouTube stops accepting a user's cookies, so the account page can ask them to
/// reconnect. Kept in its own file per user (<c>{id}.problem.json</c>), separate from the sync
/// status, because downloads, playback and imports report it concurrently. It's cleared when the
/// user reconnects or a download with their cookies works again; a bot check (often temporary) is
/// also dropped after a day without another one.
/// </summary>
public static class CookieHealth
{
    /// <summary>YouTube no longer accepts the cookies.</summary>
    public const string CookiesExpired = "cookies_expired";

    /// <summary>YouTube asked the server to confirm it isn't a bot.</summary>
    public const string BotCheck = "bot_check";

    private static readonly TimeSpan BotCheckLifetime = TimeSpan.FromHours(24);

    private static string ProblemPath(Guid userId) => Path.Combine(LikesSyncService.DataDir, $"{userId:N}.problem.json");

    /// <summary>Gets the user's current problem, if any.</summary>
    /// <param name="userId">User id.</param>
    /// <returns>The problem, or null.</returns>
    public static CookieProblem? Get(Guid userId)
    {
        try
        {
            var path = ProblemPath(userId);
            var problem = File.Exists(path) ? JsonSerializer.Deserialize<CookieProblem>(File.ReadAllText(path)) : null;
            return problem?.Code == BotCheck && DateTime.UtcNow - problem.LastSeen > BotCheckLifetime ? null : problem;
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    /// <summary>Records a problem reported by the sidecar (keeps the original "since" time).</summary>
    /// <param name="userId">User id.</param>
    /// <param name="code">Sidecar error code.</param>
    /// <param name="message">Message for the user.</param>
    /// <param name="logger">Logger; the first report is logged as a warning.</param>
    public static void Report(Guid userId, string code, string message, ILogger logger)
    {
        var existing = Get(userId);
        var now = DateTime.UtcNow;

        // An expired-cookies report is more specific than a bot check, so it wins; not the other way round.
        if (existing?.Code == CookiesExpired && code == BotCheck)
        {
            code = CookiesExpired;
            message = existing.Message;
        }

        if (existing is not null && existing.Code == code && now - existing.LastSeen < TimeSpan.FromMinutes(5))
        {
            return; // already recorded recently; spare the disk
        }

        if (existing?.Code != code)
        {
            logger.LogWarning("YouTube connection of user {UserId} needs attention ({Code}): {Message}", userId.ToString("N"), code, message);
        }

        try
        {
            var since = existing?.Code == code ? existing.Since : now;
            File.WriteAllText(ProblemPath(userId), JsonSerializer.Serialize(new CookieProblem { Code = code, Message = message, Since = since, LastSeen = now }));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // best effort
        }
    }

    /// <summary>Clears the user's problem (their cookies worked, or they reconnected).</summary>
    /// <param name="userId">User id.</param>
    public static void Clear(Guid userId)
    {
        try
        {
            var path = ProblemPath(userId);
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // best effort
        }
    }

    /// <summary>Records a problem if a failed sidecar response made with the user's cookies reports one.</summary>
    /// <param name="userId">User whose cookies were used (nothing happens when null).</param>
    /// <param name="body">Error body (JSON).</param>
    /// <param name="logger">Logger.</param>
    public static void ObserveFailure(Guid? userId, string? body, ILogger logger)
    {
        if (userId is not Guid id)
        {
            return;
        }

        var (code, message) = ParseError(body);
        if (code is CookiesExpired or BotCheck)
        {
            Report(id, code, message ?? code, logger);
        }
    }

    /// <summary>Reads <c>code</c> and <c>error</c> from a sidecar error body.</summary>
    /// <param name="body">Body.</param>
    /// <returns>Code and message (either may be null).</returns>
    public static (string? Code, string? Message) ParseError(string? body)
    {
        if (string.IsNullOrWhiteSpace(body))
        {
            return (null, null);
        }

        try
        {
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return (null, null);
            }

            string? Str(string name) => root.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
            return (Str("code"), Str("error"));
        }
        catch (JsonException)
        {
            return (null, null);
        }
    }
}
