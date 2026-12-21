using System.Net.Sockets;
using System.Text.Json;
using Renci.SshNet.Common;

namespace TermLume.Shared.Services;

/// <summary>将系统、SSH 库及服务端错误映射到可翻译的消息键，不向界面传递路径、堆栈或远端自由文本。</summary>
public static class UserMessages
{
    public static string From(Exception error, string? operation = null)
    {
        // 已登记的业务提示保留具体原因。先判断外层异常，避免泄漏内部异常中的文件名、凭据等。
        if (Localization.HasTranslation(error.Message)) return error.Message;
        return error switch
        {
            SftpPermissionDeniedException => "当前账号没有权限访问远端文件或目录。",
            SftpPathNotFoundException => "远端文件或目录不存在，请刷新后重试。",
            SftpException => "SFTP 操作失败，请检查远端路径、权限和可用空间。",
            SshPassPhraseNullOrEmptyException => "此私钥需要口令，请重新连接并输入口令。",
            SshAuthenticationException => "SSH 认证失败，请检查用户名、密码或私钥。",
            SshOperationTimeoutException or TimeoutException => "操作超时，请稍后重试。",
            SshConnectionException => "网络连接已中断，请检查网络后重试。",
            OperationCanceledException => "操作已取消。",
            UnauthorizedAccessException => "无法访问该文件或目录，请检查本机权限。",
            FileNotFoundException or DirectoryNotFoundException or DriveNotFoundException => "找不到本地文件或目录，请检查路径。",
            PathTooLongException => "路径过长，请缩短文件名或目录路径。",
            _ when operation == "privateKey" => "无法读取私钥，请检查文件格式和私钥口令。",
            SshException => "SSH 连接失败，请检查服务器和认证设置。",
            HttpRequestException or SocketException => "网络连接失败，请检查网络后重试。",
            _ when operation == "startup" => "无法读取启动配置，请检查本地配置文件。",
            _ when operation is "connect" or "sftpConnect" => "SSH 连接失败，请检查服务器和认证设置。",
            _ when operation == "sftpTransfer" => "文件传输失败，请检查连接、路径、权限和可用空间。",
            _ when operation is "workspace" or "workspaceAdmin" or "workspaceSync" or "workspaceConflicts" or "profileSync" => "工作区请求失败，请刷新后重试。",
            JsonException or InvalidDataException or FormatException => "数据格式无效，请检查后重试。",
            IOException => "文件操作失败，请检查路径、权限和可用空间。",
            _ => "操作失败，请稍后重试。"
        };
    }
}
