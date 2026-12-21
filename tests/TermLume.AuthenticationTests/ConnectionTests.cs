using System.Net.Sockets;
using System.Text.Json;
using Renci.SshNet.Common;
using Renci.SshNet.Messages.Transport;
using TermLume.Shared.Models;
using TermLume.Shared.Services;

internal static class ConnectionTests
{
    public static void Run(string root, Action<bool, string> check)
    {
        var directory = Path.Combine(root, "connection-settings");
        var path = Path.Combine(directory, "connection-settings.json");
        var defaults = ConnectionSettings.Load(directory);
        check(defaults is { KeepAliveSeconds: 25, ConnectTimeoutSeconds: 20, SftpTimeoutSeconds: 30, AutoReconnect: false }
            && !File.Exists(path), "Connection defaults require no existing file and leave reconnect disabled");

        var changed = new ConnectionSettings { KeepAliveSeconds = 0, ConnectTimeoutSeconds = 5, SftpTimeoutSeconds = 300, AutoReconnect = true };
        changed.Save(directory);
        check(ConnectionSettings.Load(directory) == changed && Directory.GetFiles(directory).Length == 1,
            "Connection options survive restart in a separate device file");
        var host = new HostProfile { Address = "127.0.0.1", Username = "test" };
        using (var credentials = new SshAuthentication(host, "fixture-only", changed))
        using (var ssh = new SshSession(host, "fixture-only", _ => false, changed))
        using (var sftp = new SftpSession(host, "fixture-only", _ => false, changed))
            check(credentials.Connection.Timeout == TimeSpan.FromSeconds(5) && ssh.Failure is null && sftp.Failure is null,
                "Both clients can be created with keepalive disabled and a custom connect timeout");

        foreach (var invalid in new[]
        {
            changed with { KeepAliveSeconds = -1 }, changed with { KeepAliveSeconds = 4 }, changed with { KeepAliveSeconds = 301 },
            changed with { ConnectTimeoutSeconds = 4 }, changed with { ConnectTimeoutSeconds = 121 },
            changed with { SftpTimeoutSeconds = 4 }, changed with { SftpTimeoutSeconds = 301 }
        })
        {
            Reject(() => invalid.Save(directory));
            Reject(() => ConnectionSettings.Parse(JsonSerializer.SerializeToElement(invalid, WorkspaceStore.JsonOptions)));
        }
        check(ConnectionSettings.Load(directory) == changed, "Rejected settings preserve the previous device configuration");
        foreach (var raw in new[]
        {
            """{"autoReconnect":true}""",
            """{"keepAliveSeconds":0,"connectTimeoutSeconds":"10","sftpTimeoutSeconds":30,"autoReconnect":true}""",
            """{"keepAliveSeconds":0,"connectTimeoutSeconds":10,"sftpTimeoutSeconds":30,"autoReconnect":"true"}""",
            """{"keepAliveSeconds":0,"connectTimeoutSeconds":10,"sftpTimeoutSeconds":30,"autoReconnect":false,"autoReconnect":true}"""
        })
        {
            Reject(() => ConnectionSettings.Parse(JsonSerializer.Deserialize<JsonElement>(raw)));
            File.WriteAllText(path, raw);
            check(ConnectionSettings.Load(directory) == defaults && File.ReadAllText(path) == raw,
                "Invalid device settings cannot enable automatic reconnect or trigger a silent rewrite");
        }
        File.WriteAllText(path, "{");
        check(ConnectionSettings.Load(directory) == defaults && File.ReadAllText(path) == "{",
            "Truncated connection settings do not block startup");
        var limits = changed with { KeepAliveSeconds = 300, ConnectTimeoutSeconds = 120, SftpTimeoutSeconds = 5 };
        limits.Save(directory);
        check(ConnectionSettings.Load(directory) == limits, "Valid timeout limits can replace a damaged local file");

        var reset = new SocketException((int)SocketError.ConnectionReset);
        foreach (var error in new Exception[]
        {
            reset, new IOException("stream", reset), new SocketException((int)SocketError.NetworkUnreachable),
            new SocketException((int)SocketError.TimedOut), new SshOperationTimeoutException("timeout"),
            new SshConnectionException("transport", DisconnectReason.ConnectionLost)
        })
            check(ConnectionFailure.Classify(error).Retryable, "Temporary network errors allow reconnect: " + error.GetType().Name);

        foreach (var error in new Exception[]
        {
            new OperationCanceledException("stop", reset), new SshAuthenticationException("authentication", reset),
            new SshConnectionException("host key", DisconnectReason.HostKeyNotVerifiable, reset),
            new SshConnectionException("limit", DisconnectReason.TooManyConnections, reset),
            new SshConnectionException("end", DisconnectReason.ByApplication),
            new SshConnectionException("Terminal receive buffer limit exceeded.", DisconnectReason.ProtocolError),
            new IOException("Connection reset by peer"), new IOException("终端界面响应超时，为保护内存已断开连接。"),
            new SocketException((int)SocketError.ConnectionRefused), new SocketException((int)SocketError.HostNotFound)
        })
            check(!ConnectionFailure.Classify(error).Retryable, "A non-network failure cannot trigger reconnect: " + error.GetType().Name);
        check(ConnectionFailure.Classify(reset).Code == "network_lost" &&
            ConnectionFailure.Classify(new SshConnectionException("rejected", DisconnectReason.HostKeyNotVerifiable)).Code == "host_key",
            "Host key rejection has a distinct diagnosis from transport loss");
    }

    private static void Reject(Action action)
    {
        try { action(); }
        catch (InvalidDataException) { return; }
        throw new InvalidOperationException("Invalid local connection settings were accepted");
    }
}
