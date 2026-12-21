using Renci.SshNet;
using Renci.SshNet.Common;
using TermLume.Shared.Models;

namespace TermLume.Shared.Services;

/// <summary>一次连接独占的传输路径。跳板只提供到指定目标的回环通道，目标仍独立认证和校验指纹。</summary>
public sealed class SshTransport
{
    internal ProxyTypes Proxy { get; }
    internal string Host { get; }
    internal int Port { get; private set; }
    private readonly SshAuthentication? authentication;
    private readonly SshClient? client;
    private readonly ForwardedPortLocal? tunnel;
    private int references = 1;
    private int closed;

    internal SshTransport(ProxyTypes proxy, string host, int port)
    {
        Proxy = proxy;
        Host = host;
        Port = port;
    }

    private SshTransport(SshAuthentication auth, SshClient jump, ForwardedPortLocal forward)
        : this(ProxyTypes.None, "127.0.0.1", 0)
    {
        authentication = auth;
        client = jump;
        tunnel = forward;
    }

    internal static async Task<SshTransport> OpenJumpAsync(HostProfile jump, HostProfile target, SshLogin login,
        ConnectionSettings settings, Func<HostKeyEventArgs, bool> verify, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var auth = new SshAuthentication(jump, login.Secret, settings, login: login);
        SshClient? client = null;
        ForwardedPortLocal? forward = null;
        try
        {
            client = new SshClient(auth.Connection);
            auth.Configure(client, settings, verify);
            await auth.ConnectAsync(client, token).ConfigureAwait(false);
            token.ThrowIfCancellationRequested();
            forward = new ForwardedPortLocal("127.0.0.1", 0, target.Address, (uint)target.Port);
            client.AddForwardedPort(forward);
            return new SshTransport(auth, client, forward);
        }
        catch
        {
            forward?.Dispose();
            client?.Dispose();
            auth.Dispose();
            throw;
        }
    }

    // 等到用户已确认目标凭据再打开回环端口，避免凭据窗口等待时留下闲置监听。
    internal void Start()
    {
        if (tunnel is null || Port != 0) return;
        tunnel.Start();
        Port = checked((int)tunnel.BoundPort);
        if (Port == 0) throw new IOException("跳板机通道未能建立，请检查连接。");
    }

    // 连接阶段与每次目标认证尝试各持有一个引用。密码重输复用同一跳板，最后一个会话释放时关闭。
    internal void Retain() => Interlocked.Increment(ref references);

    internal void Release()
    {
        if (Interlocked.Decrement(ref references) == 0) Close();
    }

    internal void Close()
    {
        if (client is null || Interlocked.Exchange(ref closed, 1) != 0) return;
        try { tunnel!.Dispose(); }
        finally
        {
            try { client.Dispose(); }
            finally { authentication!.Dispose(); }
        }
    }
}
