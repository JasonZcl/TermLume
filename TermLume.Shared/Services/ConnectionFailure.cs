using System.Net.Sockets;
using Renci.SshNet.Common;
using Renci.SshNet.Messages.Transport;

namespace TermLume.Shared.Services;

/// <summary>只对可辨认的临时网络故障允许重试。服务器发来的自由文本不能启用重连。</summary>
public sealed record ConnectionFailure(string Code, string Message, bool Retryable = false)
{
    internal static readonly ConnectionFailure RendererTimeout =
        new("renderer_timeout", "终端界面响应超时，为保护内存已断开连接。");
    internal static readonly ConnectionFailure HostKeyRejected =
        new("host_key", "服务器身份验证未通过，请核对主机指纹。");
    private static readonly ConnectionFailure NetworkLost =
        new("network_lost", "网络连接已中断，请检查网络后重试。", true);
    private static readonly ConnectionFailure TimedOut =
        new("timeout", "连接超时，请检查网络和服务器状态。", true);

    public static ConnectionFailure Classify(Exception error)
    {
        return error switch
        {
            OperationCanceledException => new("cancelled", UserMessages.From(error)),
            ProxyException => new("proxy", "代理连接失败，请核对代理类型、地址和端口，并确认代理允许免密连接。"),
            SshAuthenticationException => new("authentication", UserMessages.From(error)),
            SshConnectionException { DisconnectReason: DisconnectReason.HostKeyNotVerifiable } => HostKeyRejected,
            SshConnectionException { DisconnectReason: DisconnectReason.AuthenticationCanceledByUser
                or DisconnectReason.NoMoreAuthenticationMethodsAvailable or DisconnectReason.IllegalUserName } =>
                new("authentication", "SSH 认证失败，请检查用户名、密码或私钥。"),
            SshConnectionException { DisconnectReason: DisconnectReason.TooManyConnections } =>
                new("connection_limit", "服务器连接数已达上限，请稍后再试。"),
            // 本项目维护的 SSH.NET 补丁在读缓冲达到上限时使用 ProtocolError。
            SshConnectionException { DisconnectReason: DisconnectReason.ProtocolError, Message: "Terminal receive buffer limit exceeded." } =>
                new("buffer_limit", "远端输出超过安全缓冲上限，连接已断开。"),
            SshConnectionException { DisconnectReason: DisconnectReason.ConnectionLost } => NetworkLost,
            SshConnectionException { DisconnectReason: not DisconnectReason.None } =>
                new("ssh_protocol", "服务器拒绝连接或 SSH 协议协商失败，请检查服务器配置。"),
            SshOperationTimeoutException => TimedOut,
            SocketException socket => ClassifySocket(socket.SocketErrorCode),
            IOException { InnerException: SocketException socket } => ClassifySocket(socket.SocketErrorCode),
            SshException { InnerException: SocketException socket } => ClassifySocket(socket.SocketErrorCode),
            _ => new("connection_failed", UserMessages.From(error, "connect"))
        };
    }

    private static ConnectionFailure ClassifySocket(SocketError code) => code switch
    {
        SocketError.TimedOut => TimedOut,
        SocketError.ConnectionReset or SocketError.ConnectionAborted or SocketError.NetworkReset => NetworkLost,
        SocketError.HostDown or SocketError.NetworkDown or SocketError.HostUnreachable or SocketError.NetworkUnreachable =>
            new("network_unreachable", "无法到达服务器，请检查网络和路由。", true),
        SocketError.ConnectionRefused => new("connection_refused", "服务器拒绝连接，请检查地址、端口和 SSH 服务。"),
        SocketError.TryAgain or SocketError.HostNotFound or SocketError.NoData or SocketError.NoRecovery =>
            new("dns", "无法解析主机名，请检查主机地址和 DNS 设置。", code == SocketError.TryAgain),
        _ => new("socket_error", "无法建立网络连接，请检查主机地址和网络设置。")
    };
}
