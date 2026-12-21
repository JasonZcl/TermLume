using System.Collections.Concurrent;
using System.Net.Sockets;
using Renci.SshNet;
using Renci.SshNet.Common;

namespace TermLume.Shared.Services;

public sealed partial class SshSession
{
    private const string PortUnavailable = "本地端口已被占用或无法监听，请更换端口。";
    internal const string SessionClosed = "SSH 会话未连接，无法管理端口转发。";
    private sealed record Binding(ForwardingRequest Request, ForwardedPortLocal Listener);
    internal sealed record ForwardInfo(int LocalPort, string RemoteHost, int RemotePort);

    // 串行修改 SSH.NET 的转发集合。错误通知可能来自传输线程，只读查询不能等待 Stop 或 Dispose。
    private readonly Lock forwardingLock = new();
    private readonly ConcurrentDictionary<int, Binding> forwards = new();

    internal bool HasForward(ForwardingRequest request) =>
        !lifetime.IsCancellationRequested && forwards.TryGetValue(request.LocalPort, out var entry) &&
        ReferenceEquals(entry.Request, request);

    internal Task<ForwardInfo[]> ManageForwardingAsync(ForwardingRequest request, Action reportError, CancellationToken cancellation) =>
        Task.Run(() =>
        {
            lock (forwardingLock)
            {
                cancellation.ThrowIfCancellationRequested();
                if (shell is null || lifetime.IsCancellationRequested || !client.IsConnected)
                    throw new InvalidOperationException(SessionClosed);
                if (request.Action == "start") StartForward(request, reportError, cancellation);
                if (request.Action == "stop")
                {
                    if (!forwards.TryRemove(request.LocalPort, out var old))
                        throw new InvalidOperationException("该端口转发已停止，请刷新列表。");
                    Detach(old.Listener);
                }
                return forwards.Values.Select(entry => entry.Request).OrderBy(item => item.LocalPort)
                    .Select(item => new ForwardInfo(item.LocalPort, item.RemoteHost, item.RemotePort)).ToArray();
            }
        }, cancellation);

    private void StartForward(ForwardingRequest request, Action reportError, CancellationToken cancellation)
    {
        if (forwards.ContainsKey(request.LocalPort)) throw new InvalidOperationException(PortUnavailable);
        if (forwards.Count >= 8) throw new InvalidOperationException("每个 SSH 会话最多开启 8 个本地端口转发。");
        var listener = new ForwardedPortLocal("127.0.0.1", (uint)request.LocalPort, request.RemoteHost, (uint)request.RemotePort);
        var nextNotice = 0L;
        listener.Exception += (_, _) =>
        {
            // 一个目标服务离线时，本地应用可能高频建立连接。不要向界面转发底层异常文本。
            var now = Environment.TickCount64;
            var next = Interlocked.Read(ref nextNotice);
            if (now >= next && HasForward(request) && Interlocked.CompareExchange(ref nextNotice, now + 5000, next) == next)
                reportError();
        };
        try
        {
            client.AddForwardedPort(listener);
            listener.Start();
            cancellation.ThrowIfCancellationRequested();
            if (!listener.IsStarted || lifetime.IsCancellationRequested)
                throw new InvalidOperationException(SessionClosed);
            forwards[request.LocalPort] = new(request, listener);
        }
        catch (Exception error)
        {
            Detach(listener);
            if (error is SocketException { SocketErrorCode: SocketError.AddressAlreadyInUse or SocketError.AccessDenied })
                throw new IOException(PortUnavailable, error);
            if (error is SshException or SocketException)
                throw new IOException("无法启动端口转发，请检查 SSH 连接和本地端口。", error);
            throw;
        }
    }

    internal Task RollbackForwardAsync(ForwardingRequest request) => Task.Run(() =>
    {
        lock (forwardingLock)
        {
            // 重复使用同一端口时，旧请求的回滚不能关闭新监听。
            if (HasForward(request) && forwards.TryRemove(request.LocalPort, out var old)) Detach(old.Listener);
        }
    });

    private void Detach(ForwardedPortLocal listener)
    {
        // 远端断开时 SSH.NET 可能已移除监听，但本地套接字仍需明确释放。
        try { client.RemoveForwardedPort(listener); }
        catch (Exception error) when (error is SshException or SocketException or ObjectDisposedException or InvalidOperationException) { }
        finally { listener.Dispose(); }
    }

    private void CloseForwards()
    {
        lock (forwardingLock)
        {
            foreach (var port in forwards.Keys)
                if (forwards.TryRemove(port, out var old)) Detach(old.Listener);
        }
    }
}
