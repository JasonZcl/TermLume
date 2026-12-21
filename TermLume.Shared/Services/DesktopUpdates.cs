using System.Net;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace TermLume.Shared.Services;

public sealed record DesktopRelease(string Tag, string Version, string Asset, string Notes);
public sealed record UpdateStatus(bool Automatic, string? SkippedVersion, int RetryAfterSeconds,
    string Status, DesktopRelease? Available, bool Checked);

// 只读取公开版本信息。使用独立的 HTTP 客户端，绝不把 IAM 请求头、Cookie 或工作区数据带到 GitHub。
public sealed class DesktopUpdates(string directory, Version currentVersion, string platform, HttpClient client, TimeProvider clock)
{
    private const string Feed = "https://api.github.com/repos/JasonZcl/TermLume/releases?per_page=100";
    private static readonly HttpClient PublicClient = new(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
    {
        Timeout = TimeSpan.FromSeconds(8),
        MaxResponseContentBufferSize = 2 * 1024 * 1024
    };

    public DesktopUpdates(string directory) : this(directory,
        Version.Parse(typeof(DesktopUpdates).Assembly.GetName().Version!.ToString(3)),
        (OperatingSystem.IsWindows(), OperatingSystem.IsMacOS(), RuntimeInformation.ProcessArchitecture) switch
        {
            (true, _, Architecture.X64) => "win-x64",
            (_, true, Architecture.Arm64) => "macOS-arm64",
            (_, true, Architecture.X64) => "macOS-x64",
            _ => ""
        }, PublicClient, TimeProvider.System) { }

    private sealed record Preferences(bool Automatic = true, DateTimeOffset? AttemptedAt = null, string? SkippedVersion = null);
    private sealed record Asset(string? Name, string? State, long Size);
    private sealed record Release([property: JsonPropertyName("tag_name")] string? Tag, bool? Draft, bool? Prerelease,
        string? Body, Asset?[]? Assets);
    private readonly string file = Path.Combine(directory, "desktop-updates.json");
    private Preferences? preferences;
    private DesktopRelease? available;
    private string status = "idle";
    private bool checking;

    private Preferences ReadPreferences()
    {
        try
        {
            return JsonSerializer.Deserialize<Preferences>(File.ReadAllText(file), WorkspaceStore.JsonOptions)
                ?? new Preferences(false);
        }
        catch (FileNotFoundException) { return new(); }
        catch (DirectoryNotFoundException) { return new(); }
        // 无法确认用户的选择时不发起后台访问。仍允许用户手动检查和重设开关。
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        { return new(false); }
    }

    private Preferences Options => preferences ??= ReadPreferences();
    private void Save(Preferences next)
    {
        Directory.CreateDirectory(directory);
        File.WriteAllText(file + ".tmp", JsonSerializer.Serialize(next, WorkspaceStore.JsonOptions));
        File.Move(file + ".tmp", file, true);
        preferences = next;
    }

    public UpdateStatus Snapshot(bool inspected = false)
    {
        var elapsed = clock.GetUtcNow() - Options.AttemptedAt;
        var delay = elapsed is { TotalDays: >= 0 and < 1 } age ? Math.Ceiling((TimeSpan.FromDays(1) - age).TotalSeconds) : 0;
        return new(Options.Automatic, Options.SkippedVersion, (int)delay, status, available, inspected);
    }

    public UpdateStatus SetAutomatic(bool enabled)
    {
        Save(Options with { Automatic = enabled });
        return Snapshot();
    }

    public DesktopRelease RequireRelease(string? version) =>
        available is not null && available.Version == version ? available : throw new InvalidOperationException("请重新检查更新。");

    public UpdateStatus Skip(string? version)
    {
        Save(Options with { SkippedVersion = RequireRelease(version).Version });
        return Snapshot();
    }

    public async Task<UpdateStatus> CheckAsync(bool manual, CancellationToken token)
    {
        if (checking) return Snapshot() with { RetryAfterSeconds = 10 };
        if (!manual && (!Options.Automatic || Snapshot().RetryAfterSeconds > 0)) return Snapshot();
        token.ThrowIfCancellationRequested();
        var previousAttempt = Options.AttemptedAt;
        checking = true;
        try
        {
            // 先记下尝试时间，网络不可达时重启应用也不会重复请求。
            Save(Options with { AttemptedAt = clock.GetUtcNow() });
            using var request = new HttpRequestMessage(HttpMethod.Get, Feed);
            request.Headers.UserAgent.ParseAdd("TermLume-Desktop");
            request.Headers.Accept.ParseAdd("application/vnd.github+json");
            using var response = await client.SendAsync(request, token);
            if (response.StatusCode != HttpStatusCode.OK) throw new HttpRequestException();
            var releases = JsonSerializer.Deserialize<Release?[]>(await response.Content.ReadAsByteArrayAsync(token), WorkspaceStore.JsonOptions)
                ?? throw new JsonException();
            token.ThrowIfCancellationRequested();
            var newest = SelectRelease(releases);
            available = newest is not null && Version.Parse(newest.Version) > currentVersion ? newest : null;
            status = available is not null ? "available" : newest is null ? "missing" : "current";
        }
        catch (Exception error) when (token.IsCancellationRequested && error is OperationCanceledException or HttpRequestException or IOException)
        {
            // 切换工作区或退出账号取消的请求不占用当天的检查机会。
            Save(Options with { AttemptedAt = previousAttempt });
            throw;
        }
        catch (Exception error) when (!token.IsCancellationRequested &&
            error is HttpRequestException or IOException or JsonException or OperationCanceledException)
        {
            status = "failed";
            available = null;
        }
        finally { checking = false; }
        return Snapshot(inspected: true);
    }

    // 仅接收 vX.Y.Z / X.Y.Z，按数字比较。使用与构建脚本完全一致的文件名，不读取远端给出的链接。
    public static bool IsReleaseTag(string? tag)
    {
        if (tag is not { Length: >= 5 and <= 33 }) return false;
        var number = tag.StartsWith('v') ? tag[1..] : tag;
        return Version.TryParse(number, out var parsed) && parsed.Build >= 0 && parsed.Revision < 0 && parsed.ToString(3) == number;
    }

    private DesktopRelease? SelectRelease(Release?[] releases)
    {
        DesktopRelease? chosen = null;
        Version? best = null;
        foreach (var item in releases)
        {
            if (item is not { Draft: false, Prerelease: false, Assets: { } assets, Tag: { } tag } || !IsReleaseTag(tag)) continue;
            var number = tag.TrimStart('v');
            var version = Version.Parse(number);
            if (best is not null && version <= best) continue;
            var prefix = $"TermLume-{number}-{platform}";
            string[] names = platform switch
            {
                "win-x64" => [prefix + "-Setup.exe"],
                "macOS-x64" or "macOS-arm64" => [prefix + ".dmg", prefix + ".zip"],
                _ => []
            };
            var asset = names.FirstOrDefault(name => assets.Any(file => file is { State: "uploaded", Size: > 0 } && file.Name == name));
            if (asset is null) continue;
            var notes = item.Body?.Trim() ?? "";
            if (notes.Length > 2000) notes = notes[..(char.IsHighSurrogate(notes[1999]) ? 1999 : 2000)] + "…";
            chosen = new(tag, number, asset, notes);
            best = version;
        }
        return chosen;
    }
}
