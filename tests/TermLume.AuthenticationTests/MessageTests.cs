using Renci.SshNet.Common;
using TermLume.Shared.Services;

internal static class MessageTests
{
    public static void Run(string root, Action<bool, string> check)
    {
        Directory.CreateDirectory(root);
        var preferences = Path.Combine(root, "device-preferences.json");
        var workspace = Path.Combine(root, "workspace.json");
        File.WriteAllText(workspace, """{"preferences":{"language":"en"}}""");
        check(Localization.LoadLanguage(root) == "en", "Startup notices use the saved workspace language on older installations");
        File.WriteAllText(preferences, """{"language":"zh-CN"}""");
        check(Localization.LoadLanguage(root) == "zh-CN", "The device language takes priority for startup notices");
        File.WriteAllText(preferences, """{ "corrupt" """);
        check(Localization.LoadLanguage(root) == "en", "Damaged startup preferences do not prevent language fallback");

        const string sensitive = "Permission denied: /sample/private/path/secret";
        var cases = new (Exception Error, string Operation, string Expected)[]
        {
            (new IOException("密码认证连续失败 3 次，请检查用户名和密码后重新连接。"), "connect", "密码认证连续失败 3 次，请检查用户名和密码后重新连接。"),
            (new SftpPermissionDeniedException(sensitive), "sftpTransfer", "当前账号没有权限访问远端文件或目录。"),
            (new SftpPathNotFoundException(sensitive), "sftpList", "远端文件或目录不存在，请刷新后重试。"),
            (new SshAuthenticationException(sensitive), "connect", "SSH 认证失败，请检查用户名、密码或私钥。"),
            (new InvalidDataException(sensitive), "workspaceAdmin", "工作区请求失败，请刷新后重试。"),
            (new FileNotFoundException(sensitive), "sftpTransfer", "找不到本地文件或目录，请检查路径。"),
            (new InvalidOperationException(sensitive), "privateKey", "无法读取私钥，请检查文件格式和私钥口令。"),
            (new UnauthorizedAccessException(sensitive), "exportLogs", "无法访问该文件或目录，请检查本机权限。"),
            (new Exception(sensitive), "unknown", "操作失败，请稍后重试。")
        };
        var original = Localization.Language;
        try
        {
            foreach (var (error, operation, expected) in cases)
            {
                var key = UserMessages.From(error, operation);
                check(key == expected, "A fixed message key replaces raw exceptions for " + operation);
                Localization.Language = "en";
                var message = Localization.Text(key);
                check(message != key && !message.Any(c => c >= '\u4e00' && c <= '\u9fff') && !message.Contains("secret"),
                    "An English explanation is available for " + error.GetType().Name);
                Localization.Language = "zh-CN";
                check(Localization.Text(key) == expected, "Previously received errors follow the latest language setting");
            }
            check(!ConnectionFailure.Classify(new SshException(sensitive)).Message.Contains("secret"),
                "Connection failures do not expose server text");
        }
        finally { Localization.Language = original; }
    }
}
