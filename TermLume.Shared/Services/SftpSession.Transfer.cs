using System.Security.Cryptography;
using Renci.SshNet.Common;

namespace TermLume.Shared.Services;

// 断点只在当前工作区的控制器内存中存在。路径、已确认长度和摘要均不从页面读取。
internal sealed class SftpTransfer(bool upload, string local, string remote, bool resumable, bool folder = false)
{
    internal const string Changed = "源文件或临时文件已更改，无法安全续传。请检查文件后重新传输。";
    internal readonly bool Upload = upload;
    internal readonly bool IsFolder = folder;
    internal readonly bool SupportsResume = resumable && !folder;
    internal readonly string Local = local;
    internal readonly string Remote = remote;
    internal readonly string Temporary = upload
        ? SftpSession.Join(remote[..Math.Max(1, remote.LastIndexOf('/'))], NewName())
        : Path.Combine(Path.GetDirectoryName(local)!, NewName());
    internal (long Length, DateTime Modified)? Source;
    internal long Offset;
    internal byte[]? Digest;
    internal bool CanResume => Digest is not null && Offset > 0 && Offset < Source?.Length;

    private static string NewName() => ".termlume-" + Guid.NewGuid().ToString("N") + ".part";

    internal async Task<bool> MatchesAsync(Stream stream, CancellationToken token) =>
        Digest is not null && stream.Length == Offset &&
        (await SHA256.HashDataAsync(stream, token).ConfigureAwait(false)).AsSpan().SequenceEqual(Digest);

    internal async Task<bool> DiscardLocalAsync(LocalFileBrowser browser, CancellationToken token)
    {
        if (Upload) return false;
        browser.Validate(Path.GetDirectoryName(Local)!);
        if (!File.Exists(Temporary)) return true;
        browser.Validate(Temporary);
        await using (var stream = new FileStream(Temporary, FileMode.Open, FileAccess.Read, FileShare.None))
            if (!await MatchesAsync(stream, token).ConfigureAwait(false)) return false;
        token.ThrowIfCancellationRequested();
        browser.Validate(Temporary);
        File.Delete(Temporary);
        return true;
    }
}

public sealed partial class SftpSession
{
    public Task<bool> TransferAsync(bool upload, string localPath, string remotePath, Action<long, long> progress,
        CancellationToken cancellation, Action? validateLocal = null) =>
        TransferAsync(new SftpTransfer(upload, localPath, remotePath, false), progress, cancellation, validateLocal);

    internal Task<bool> TransferAsync(SftpTransfer state, Action<long, long> progress, CancellationToken cancellation,
        Action? validateLocal = null) => RunAsync(token => TransferFileAsync(state, progress, cancellation, validateLocal, token), cancellation);

    // 文件夹任务已经持有会话锁，直接复用单文件传输的创建、核验和无覆盖提交路径。
    private async Task<bool> TransferFileAsync(SftpTransfer state, Action<long, long> progress, CancellationToken cancellation,
        Action? validateLocal, CancellationToken token, (long Length, DateTime Modified)? planned = null)
    {
        validateLocal?.Invoke();
        var upload = state.Upload;
        var resume = state.CanResume;
        var owned = false;
        var keep = false;
        var confirmed = 0L;
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        try
        {
            await ValidateRemoteParentAsync(state.Remote, token).ConfigureAwait(false);
            if (upload && client.Exists(state.Remote)) throw new IOException("远端已存在同名文件，请重命名后重试；未覆盖任何文件。");
            if (!upload && (File.Exists(state.Local) || Directory.Exists(state.Local)))
                throw new IOException("本地已存在同名文件，请更换文件夹或重命名；未覆盖任何文件。");

            var stamp = await SourceStampAsync(state, token).ConfigureAwait(false);
            if (planned.HasValue && stamp != planned.Value)
                throw new InvalidDataException("文件夹中的源文件已更改，请检查后重新传输。");
            if (resume && state.Source != stamp) throw new InvalidDataException(SftpTransfer.Changed);
            state.Source = stamp;
            if (resume) await CheckTemporaryAsync(state, token).ConfigureAwait(false);
            if (upload && planned.HasValue && !LocalFolderFiles.IsRegular(state.Local)) throw new InvalidDataException(FolderLink);
            await using (Stream source = upload
                ? new FileStream(state.Local, FileMode.Open, FileAccess.Read, FileShare.Read)
                : client.OpenRead(state.Remote))
            {
                var mode = resume ? FileMode.Open : FileMode.CreateNew;
                var access = resume ? FileAccess.ReadWrite : FileAccess.Write;
                await using Stream target = upload
                    ? client.Open(state.Temporary, mode, access)
                    : new FileStream(state.Temporary, mode, access, FileShare.None);
                owned = !resume;
                var buffer = new byte[65536];
                if (resume)
                {
                    // SFTP v3 没有通用的服务端摘要接口。逐字节核对两端前缀和中断前的摘要，
                    // 再从同一对文件句柄继续，不因大小或时间恰好相同而信任替换过的文件。
                    var saved = new byte[buffer.Length];
                    var length = target.Length;
                    // 上传中断时服务端可能已收到下一块的部分内容，但尚未返回写入确认。
                    if (length < state.Offset || length - state.Offset > (upload ? buffer.Length : 0) || length > stamp.Length)
                        throw new InvalidDataException(SftpTransfer.Changed);
                    while (confirmed < length)
                    {
                        var boundary = confirmed < state.Offset ? state.Offset : length;
                        var count = (int)Math.Min(buffer.Length, boundary - confirmed);
                        await source.ReadExactlyAsync(buffer.AsMemory(0, count), token).ConfigureAwait(false);
                        await target.ReadExactlyAsync(saved.AsMemory(0, count), token).ConfigureAwait(false);
                        if (!buffer.AsSpan(0, count).SequenceEqual(saved.AsSpan(0, count))) throw new InvalidDataException(SftpTransfer.Changed);
                        hash.AppendData(buffer, 0, count);
                        confirmed += count;
                        if (confirmed == state.Offset && !hash.GetCurrentHash().AsSpan().SequenceEqual(state.Digest))
                            throw new InvalidDataException(SftpTransfer.Changed);
                    }
                    owned = true;
                    target.Seek(confirmed, SeekOrigin.Begin);
                }
                progress(confirmed, stamp.Length);
                while (confirmed < stamp.Length)
                {
                    var count = (int)Math.Min(buffer.Length, stamp.Length - confirmed);
                    await source.ReadExactlyAsync(buffer.AsMemory(0, count), token).ConfigureAwait(false);
                    await target.WriteAsync(buffer.AsMemory(0, count), token).ConfigureAwait(false);
                    if (upload) await target.FlushAsync(token).ConfigureAwait(false);
                    hash.AppendData(buffer, 0, count);
                    confirmed += count;
                    progress(confirmed, stamp.Length);
                }
                await target.FlushAsync(token).ConfigureAwait(false);
            }
            await ValidateRemoteParentAsync(state.Remote, token).ConfigureAwait(false);
            validateLocal?.Invoke();
            if (await SourceStampAsync(state, token).ConfigureAwait(false) != stamp ||
                await CheckTemporaryAsync(state, token).ConfigureAwait(false) != stamp.Length)
                throw new InvalidDataException(SftpTransfer.Changed);
            token.ThrowIfCancellationRequested();
            if (upload)
            {
                if (client.Exists(state.Remote)) throw new IOException("目标文件在传输期间被创建，已停止提交。");
                // 使用标准 SFTP rename，禁止启用可覆盖原文件的 POSIX rename 扩展。
                token.ThrowIfCancellationRequested();
                client.RenameFile(state.Temporary, state.Remote);
            }
            else File.Move(state.Temporary, state.Local, false);
            owned = false;
            state.Digest = null;
            return true;
        }
        catch (Exception error)
        {
            var interrupted = !cancellation.IsCancellationRequested &&
                (lifetime.IsCancellationRequested || Failure is not null || !client.IsConnected ||
                 error is SshConnectionException or SshOperationTimeoutException);
            if (owned && state.SupportsResume && interrupted && confirmed > 0 && confirmed < state.Source?.Length)
            {
                state.Offset = confirmed;
                state.Digest = hash.GetCurrentHash();
                keep = true;
            }
            else if (owned) state.Digest = null;
            throw;
        }
        finally
        {
            // 用户取消、校验失败或提交失败时只清理本次创建或已完成核验的临时文件。
            if (owned && !keep)
            {
                try
                {
                    if (upload && client.IsConnected)
                    {
                        await ValidateRemoteParentAsync(state.Remote, CancellationToken.None).ConfigureAwait(false);
                        var entry = await GetEntryAsync(state.Temporary, CancellationToken.None).ConfigureAwait(false);
                        if (entry.IsRegularFile && !entry.IsSymbolicLink) entry.Delete();
                    }
                    else if (!upload)
                    {
                        validateLocal?.Invoke();
                        File.Delete(state.Temporary);
                    }
                }
                catch (Exception error) when (error is IOException or SshException or UnauthorizedAccessException or ObjectDisposedException or InvalidDataException) { }
            }
        }
    }

    internal Task<bool> DiscardUploadAsync(SftpTransfer state, CancellationToken cancellation) => RunAsync(async token =>
    {
        if (!state.Upload) return false;
        await ValidateRemoteParentAsync(state.Remote, token).ConfigureAwait(false);
        if (!client.Exists(state.Temporary)) return true;
        if (await CheckTemporaryAsync(state, token).ConfigureAwait(false) != state.Offset) return false;
        await using (var stream = client.OpenRead(state.Temporary))
            if (!await state.MatchesAsync(stream, token).ConfigureAwait(false)) return false;
        await ValidateRemoteParentAsync(state.Remote, token).ConfigureAwait(false);
        if (await CheckTemporaryAsync(state, token).ConfigureAwait(false) != state.Offset) return false;
        token.ThrowIfCancellationRequested();
        client.DeleteFile(state.Temporary);
        return true;
    }, cancellation);

    private async Task ValidateRemoteParentAsync(string path, CancellationToken token)
    {
        if (!path.StartsWith('/') || path.Length > 4096 || path.Split('/').Skip(1).Any(p => p is "" or "." or ".."))
            throw new InvalidDataException("请使用完整远端路径。");
        for (var i = path.IndexOf('/', 1); i >= 0; i = path.IndexOf('/', i + 1))
        {
            var entry = await GetEntryAsync(path[..i], token).ConfigureAwait(false);
            if (entry.IsSymbolicLink || !entry.IsDirectory)
                throw new InvalidDataException("仅支持普通文件传输，不跟随符号链接。");
        }
    }

    private async Task<(long Length, DateTime Modified)> SourceStampAsync(SftpTransfer state, CancellationToken token)
    {
        if (state.Upload)
        {
            var file = new FileInfo(state.Local);
            if ((file.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
                throw new InvalidDataException("仅支持上传普通文件。");
            return (file.Length, file.LastWriteTimeUtc);
        }
        var entry = await GetEntryAsync(state.Remote, token).ConfigureAwait(false);
        if (!entry.IsRegularFile || entry.IsSymbolicLink || entry.Length < 0)
            throw new InvalidDataException("仅支持普通文件传输，不跟随符号链接。");
        return (entry.Length, entry.LastWriteTimeUtc);
    }

    private async Task<long> CheckTemporaryAsync(SftpTransfer state, CancellationToken token)
    {
        if (state.Upload)
        {
            var file = await GetEntryAsync(state.Temporary, token).ConfigureAwait(false);
            if (file.IsRegularFile && !file.IsSymbolicLink) return file.Length;
        }
        else
        {
            var file = new FileInfo(state.Temporary);
            if (file.Exists && (file.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) == 0) return file.Length;
        }
        throw new InvalidDataException(SftpTransfer.Changed);
    }
}
