using System.IO;
using Renci.SshNet;
using Renci.SshNet.Common;
using Renci.SshNet.Sftp;
using TermLume.Shared.Models;

namespace TermLume.Shared.Services;

/// <summary>串行执行单个 SFTP 连接的目录操作与普通文件传输。</summary>
public sealed partial class SftpSession : IDisposable
{
    private readonly SshAuthentication authentication;
    private readonly SftpClient client;
    private readonly SemaphoreSlim gate = new(1, 1);
    private readonly CancellationTokenSource lifetime = new();
    private int disposed;
    private ConnectionFailure? failure;
    public ConnectionFailure? Failure => Volatile.Read(ref failure);
    public HostProfile Host { get; }
    internal string? TrustEndpoint { get; private set; }
    internal string? Fingerprint { get; private set; }
    public event Action? Ended;

    public SftpSession(HostProfile host, string secret, Func<HostKeyEventArgs, bool> verifyHostKey, ConnectionSettings? settings = null, SshTransport? transport = null, SshLogin? login = null)
    {
        Host = host;
        settings ??= new();
        authentication = new SshAuthentication(host, secret, settings, transport, login);
        client = new SftpClient(authentication.Connection)
        {
            OperationTimeout = TimeSpan.FromSeconds(settings.SftpTimeoutSeconds)
        };
        authentication.Configure(client, settings, key =>
        {
            if (!verifyHostKey(key)) return false;
            TrustEndpoint = KnownHostRegistry.Endpoint(host, key.HostKeyName);
            Fingerprint = "SHA256:" + key.FingerPrintSHA256;
            return true;
        });
        client.ErrorOccurred += (_, args) => End(args.Exception);
    }

    private void End(Exception error)
    {
        if (lifetime.IsCancellationRequested || Interlocked.CompareExchange(ref failure, authentication.FailureFor(error), null) is not null)
            return;
        Ended?.Invoke();
    }

    /// <summary>后台启动建连，让原生工作区线程仍可处理服务器身份确认。</summary>
    public async Task<FileListing> ConnectAsync()
    {
        await authentication.ConnectAsync(client, lifetime.Token).ConfigureAwait(false);
        return await ListAsync(".").ConfigureAwait(false);
    }

    private async Task<T> RunAsync<T>(Func<CancellationToken, Task<T>> operation, CancellationToken cancellation = default)
    {
        // 排队和执行阶段都同时响应任务取消与会话断开；所有客户端操作共用同一把锁。
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token, cancellation);
        await gate.WaitAsync(linked.Token).ConfigureAwait(false);
        try
        {
            linked.Token.ThrowIfCancellationRequested();
            if (!client.IsConnected) throw new SshConnectionException("SFTP 连接已断开，请重新连接。");
            return await Task.Run(() => operation(linked.Token), linked.Token).ConfigureAwait(false);
        }
        catch (SshConnectionException error) when (!linked.IsCancellationRequested && !client.IsConnected)
        {
            // SSH.NET 有时先在目录或文件操作中报告断线，稍后才发出 ErrorOccurred。
            End(error);
            throw;
        }
        finally { gate.Release(); }
    }

    public Task<FileListing> ListAsync(string path) => RunAsync(async token =>
    {
        await client.ChangeDirectoryAsync(path, token).ConfigureAwait(false);
        var current = client.WorkingDirectory;
        var entries = new List<FileEntry>();
        await foreach (var item in client.ListDirectoryAsync(current, token).ConfigureAwait(false))
        {
            if (item.Name is "." or "..") continue;
            if (entries.Count >= 10000) throw new InvalidDataException("目录超过 10,000 项，请输入更具体的路径。");
            if (item.Name.Length == 0 || item.Name.Contains('/') || item.Name.Contains('\0')) throw new InvalidDataException("服务器返回了无效的目录项目。");
            entries.Add(new(item.Name, current.TrimEnd('/') + "/" + item.Name, item.IsDirectory, item.IsSymbolicLink, item.Length, item.LastWriteTimeUtc));
        }
        var parent = current == "/" ? null : current[..Math.Max(1, current.LastIndexOf('/'))];
        return new FileListing(current, parent, entries.OrderByDescending(entry => entry.Directory).ThenBy(entry => entry.Name, StringComparer.Ordinal).ToArray());
    });

    // 从父目录枚举原始目录项，避免先解析符号链接后误操作其目标文件。
    private async Task<ISftpFile> GetEntryAsync(string path, CancellationToken token)
    {
        if (!path.StartsWith('/') || path.Split('/').Any(part => part is "." or "..")) throw new InvalidDataException("请使用完整远端路径。");
        var parent = path[..Math.Max(1, path.LastIndexOf('/'))];
        var name = path[(path.LastIndexOf('/') + 1)..];
        if (name.Length == 0 || name.Contains('\0')) throw new InvalidDataException("无效的远端路径。");
        var count = 0;
        await foreach (var entry in client.ListDirectoryAsync(parent, token).ConfigureAwait(false))
        {
            if (++count > 10002) throw new InvalidDataException("目录超过 10,000 项，暂不支持此操作。");
            if (entry.Name == name) return entry;
        }
        throw new SftpPathNotFoundException("远端项目已不存在，请刷新目录。");
    }

    public Task<bool> MutateAsync(string action, string path, string? name) => RunAsync(async token =>
    {
        token.ThrowIfCancellationRequested();
        if (action == "mkdir") client.CreateDirectory(Join(path, Name(name)));
        else
        {
            if (path == "/" || !path.StartsWith('/') || path.Split('/').Any(part => part is "." or ".."))
                throw new InvalidDataException("不允许修改此路径。");
            var file = await GetEntryAsync(path, token).ConfigureAwait(false);
            if (action == "rename")
            {
                var target = Join(path[..Math.Max(1, path.LastIndexOf('/'))], Name(name));
                if (client.Exists(target)) throw new IOException("目标已存在，请使用其他名称。");
                file.MoveTo(target);
            }
            else if (action == "delete")
            {
                if (file.IsSymbolicLink || file.IsDirectory || file.IsRegularFile) file.Delete();
                else throw new InvalidDataException("暂不支持此文件类型。");
            }
            else throw new InvalidDataException("未知文件操作。");
        }
        return true;
    });

    public static string Join(string directory, string name) => directory.TrimEnd('/') + "/" + Name(name);
    public static string Name(string? name)
    {
        if (string.IsNullOrWhiteSpace(name) || name is "." or ".." || name.Length > 240 || name.Contains('/') || name.Contains('\\') || name.Any(char.IsControl))
            throw new InvalidDataException("名称不能为空，不能包含路径分隔符或控制字符，长度不能超过 240。");
        return name;
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        lifetime.Cancel();
        // 先通知当前任务退出，再等待客户端空闲后销毁，避免与正在进行的操作并发释放。
        _ = Task.Run(async () =>
        {
            await gate.WaitAsync().ConfigureAwait(false);
            try { client.Dispose(); authentication.Dispose(); }
            finally { gate.Release(); }
        });
    }
}
