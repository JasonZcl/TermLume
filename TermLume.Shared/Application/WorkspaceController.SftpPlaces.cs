using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private const int SftpPlacesMaxBytes = 2 * 1024 * 1024;
    private const int SftpFavoriteLimit = 20;
    private const int SftpRecentLimit = 10;
    private const string SftpPlacesInvalid = "SFTP 目录记录损坏。请先备份并移走本机 sftp-places.json 文件。";
    private const string SftpPlacePathError = "此目录路径无效、过长或含有控制字符，无法保存。";
    private sealed record SftpPlaces(string[] Favorites, string[] Recent, bool Remember);
    private static readonly JsonSerializerOptions SftpPlacesJson = new(WorkspaceStore.JsonOptions)
    {
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectRequiredConstructorParameters = true
    };

    private string SftpPlaceScope(JsonElement payload)
    {
        if (!payload.TryGetProperty("workspaceId", out var context) || context.GetString() != workspaceContext?.Id)
            throw new InvalidOperationException("工作区已切换，请重试。");
        var side = payload.GetProperty("side").GetString();
        if (side == "local") return "local";
        if (side != "remote") throw new InvalidDataException("操作参数无效。");
        if (!payload.TryGetProperty("sessionId", out var id) || id.GetString() is not { } sessionId ||
            !sftpSessions.ContainsKey(sessionId) || !sftpIdentities.TryGetValue(sessionId, out var identity))
            throw new InvalidOperationException("SFTP 会话已断开，请重新连接。");

        // 端点来自已校验的连接快照。改用户名、地址、端口或服务器密钥后不沿用旧目录。
        var target = identity.Target;
        var scope = new { target.Id, target.Address, target.Port, target.Username, identity.Fingerprint };
        return Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(scope)));
    }

    // 这里只校验目录文本，不探测磁盘、共享或远端。点击跳转仍需通过正常的 SFTP 目录请求。
    private static bool ValidSftpPlace(string? path, bool local)
    {
        if (path is not { Length: > 0 and <= 4096 } || path.Any(c => char.IsControl(c) ||
            c is '\u2028' or '\u2029' or >= '\u202a' and <= '\u202e' or >= '\u2066' and <= '\u2069'))
            return false;
        if (local ? !Path.IsPathFullyQualified(path) : !path.StartsWith('/')) return false;
        if (local && OperatingSystem.IsWindows())
        {
            if (path.StartsWith(@"\\?\") || path.StartsWith(@"\\.\")) return false;
            path = path.Replace('\\', '/');
        }
        return !path.Split('/').Any(segment => segment is "." or "..");
    }

    private static Dictionary<string, SftpPlaces> ReadSftpPlaces(string file)
    {
        try
        {
            using var input = File.OpenRead(file);
            if (input.Length > SftpPlacesMaxBytes) throw new InvalidDataException(SftpPlacesInvalid);
            var all = JsonSerializer.Deserialize<Dictionary<string, SftpPlaces>>(input, SftpPlacesJson)
                ?? throw new InvalidDataException(SftpPlacesInvalid);
            foreach (var (scope, places) in all)
            {
                var local = scope == "local";
                if (!local && (scope.Length != 64 || !scope.All(char.IsAsciiHexDigit)) ||
                    places is not { Favorites.Length: <= SftpFavoriteLimit, Recent.Length: <= SftpRecentLimit } ||
                    !places.Remember && places.Recent.Length != 0 ||
                    places.Favorites.Concat(places.Recent).Any(path => !ValidSftpPlace(path, local)))
                    throw new InvalidDataException(SftpPlacesInvalid);
            }
            return all;
        }
        catch (FileNotFoundException) { return []; }
        catch (JsonException error) { throw new InvalidDataException(SftpPlacesInvalid, error); }
    }

    private SftpPlaces ConfigureSftpPlaces(JsonElement payload)
    {
        var scope = SftpPlaceScope(payload);
        var file = Path.Combine(store.DirectoryPath, "sftp-places.json");
        var all = ReadSftpPlaces(file);
        var current = all.GetValueOrDefault(scope) ?? new SftpPlaces([], [], true);
        var action = payload.GetProperty("action").GetString();
        var path = payload.TryGetProperty("path", out var value) ? value.GetString() : null;
        if (action is "visit" or "pin" or "unpin" && !ValidSftpPlace(path, scope == "local"))
            throw new InvalidDataException(SftpPlacePathError);
        var comparer = scope == "local" && OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;
        var updated = action switch
        {
            "read" => current,
            "visit" when !current.Remember || comparer.Equals(current.Recent.FirstOrDefault(), path) => current,
            "visit" => current with { Recent = current.Recent.Prepend(path!).Distinct(comparer).Take(SftpRecentLimit).ToArray() },
            "pin" when current.Favorites.Contains(path!, comparer) => current,
            "pin" when current.Favorites.Length >= SftpFavoriteLimit => throw new InvalidOperationException("最多收藏 20 个目录，请先取消部分收藏。"),
            "pin" => current with { Favorites = [path!, .. current.Favorites] },
            "unpin" => current with { Favorites = current.Favorites.Where(p => !comparer.Equals(p, path)).ToArray() },
            "clear" => current with { Recent = [] },
            "pause" => current with { Recent = [], Remember = false },
            "resume" => current with { Remember = true },
            _ => throw new InvalidDataException("操作参数无效。")
        };
        if (updated == current) return current;

        all[scope] = updated;
        WriteSftpPlaces(file, all);
        return updated;
    }

    private static void WriteSftpPlaces(string file, Dictionary<string, SftpPlaces> all)
    {
        var output = JsonSerializer.SerializeToUtf8Bytes(all, SftpPlacesJson);
        if (output.Length > SftpPlacesMaxBytes) throw new InvalidDataException("SFTP 目录记录已满，请清空最近目录或取消部分收藏。");
        var temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllBytes(temp, output);
            File.Move(temp, file, true);
        }
        finally { File.Delete(temp); }
    }
}
