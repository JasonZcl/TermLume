using System.Security.Cryptography;
using System.Text.Json;

namespace TermLume.Shared.Services;

/// <summary>只清除由本应用写入的当前账号缓存，不递归删除用户目录、SSH 私钥、导出文件或传输目标。</summary>
internal static class AccountDataCleanup
{
    private static readonly string[] ManagedFiles =
    [
        "workspace.json", "pending-changes.json", "selected-workspace.json", "personal-workspace.json",
        "activity-log.json", "activity-sync-enabled.json", "activity-synced.json",
        ConnectionSettings.FileName, "connection-routes.json", "forwarding-templates.json",
        "sftp-places.json", "sftp-checkpoints.bin", "terminal-layout.json", "workspace-display.json", "ssh-credentials.json",
        "local-protection.json", "clipboard-settings.json"
    ];

    private static bool IsManaged(string name)
    {
        if (ManagedFiles.Contains(name)) return true;
        if (!name.EndsWith(".tmp", StringComparison.Ordinal)) return false;
        var stem = name[..^4];
        if (ManagedFiles.Contains(stem)) return true;
        var dot = stem.LastIndexOf('.');
        return dot > 0 && Guid.TryParseExact(stem[(dot + 1)..], "N", out _) && ManagedFiles.Contains(stem[..dot]);
    }

    private static void CheckPath(string path)
    {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidDataException("不能清理链接指向的账号数据。");
    }

    private static void ClearWorkspace(string directory)
    {
        CheckPath(directory);
        var files = Directory.EnumerateFiles(directory).Where(path => IsManaged(Path.GetFileName(path))).ToArray();
        foreach (var file in files) CheckPath(file);
        // 必须在删除凭据索引、清除解密密钥前完成系统凭据删除。
        new SshCredentialStore(directory).ForgetAll();
        if (SshCredentialStore.Supported) new SftpCheckpointStore(directory).Delete();
        LocalDataProtection.RemoveKeys(directory);
        foreach (var file in files) File.Delete(file);
        if (!Directory.EnumerateFileSystemEntries(directory).Any()) Directory.Delete(directory);
    }

    private static bool CleanupError(Exception error) => error is IOException or UnauthorizedAccessException
        or InvalidDataException or JsonException or CryptographicException or NotSupportedException or ArgumentException;

    internal static bool Clear(string directory)
    {
        try
        {
            var root = new DirectoryInfo(directory);
            if (root.Name.Length != 64 || !root.Name.All(char.IsAsciiHexDigit) || root.Parent?.Name != "accounts") return false;
            CheckPath(root.Parent.FullName);
            CheckPath(directory);
            bool complete = true;
            var teams = Path.Combine(directory, "workspaces");
            if (Directory.Exists(teams))
            {
                try
                {
                    CheckPath(teams);
                    foreach (var team in Directory.GetDirectories(teams))
                    {
                        if (!Guid.TryParseExact(Path.GetFileName(team), "N", out _)) continue;
                        try { ClearWorkspace(team); }
                        catch (Exception ex) when (CleanupError(ex)) { complete = false; }
                    }
                    if (!Directory.EnumerateFileSystemEntries(teams).Any()) Directory.Delete(teams);
                }
                catch (Exception ex) when (CleanupError(ex)) { complete = false; }
            }
            ClearWorkspace(directory);
            return complete;
        }
        catch (Exception ex) when (CleanupError(ex)) { return false; }
    }
}
