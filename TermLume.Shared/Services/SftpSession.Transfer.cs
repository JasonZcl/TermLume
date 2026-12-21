using System.Security.Cryptography;
using Renci.SshNet.Common;

namespace TermLume.Shared.Services;

// 断点由控制器持有。临时文件、已确认长度和摘要均不从页面读取。
internal sealed class SftpTransfer(bool upload, string local, string remote, bool resumable, bool folder = false,
    string conflict = "fail", string? temporary = null)
{
    internal const string Changed = "源文件或临时文件已更改，无法安全续传。请检查文件后重新传输。";
    internal readonly bool Upload = upload;
    internal readonly bool IsFolder = folder;
    internal readonly bool SupportsResume = resumable && !folder;
    internal string Local = local;
    internal string Remote = remote;
    internal readonly string Temporary = TemporaryPath(upload, local, remote, temporary);
    internal readonly string Conflict = conflict is "fail" or "skip" or "rename" or "overwrite"
        ? conflict : throw new InvalidDataException("操作参数无效。");
    internal volatile bool PauseRequested;
    internal volatile bool Verifying;
    internal bool Skipped;
    internal string? VerifiedHash;
    internal (long Length, DateTime Modified)? Source;
    internal long Offset;
    internal byte[]? Digest;
    internal bool CanResume => Digest is { Length: 32 } && Offset > 0 && Offset <= Source?.Length;

    private static string TemporaryPath(bool upload, string local, string remote, string? saved)
    {
        var name = saved is null ? ".termlume-" + Guid.NewGuid().ToString("N") + ".part"
            : upload ? saved[(saved.LastIndexOf('/') + 1)..] : Path.GetFileName(saved);
        if (name.Length != 47 || !name.StartsWith(".termlume-", StringComparison.Ordinal) ||
            !name.EndsWith(".part", StringComparison.Ordinal) || !Guid.TryParseExact(name.AsSpan(10, 32), "N", out _))
            throw new InvalidDataException(Changed);
        var path = upload ? SftpSession.Join(remote[..Math.Max(1, remote.LastIndexOf('/'))], name)
            : Path.Combine(Path.GetDirectoryName(local)!, name);
        if ((saved is not null && saved != name && saved != path) ||
            string.Equals(path, upload ? remote : local, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException(Changed);
        return path;
    }

    internal void CheckPause()
    {
        if (SupportsResume && PauseRequested && Source?.Length > 0) throw new OperationCanceledException();
    }

    internal async Task<bool> MatchesAsync(Stream stream, CancellationToken token) =>
        Digest is not null && stream.Length == Offset &&
        (await SHA256.HashDataAsync(stream, token).ConfigureAwait(false)).AsSpan().SequenceEqual(Digest);

    internal async Task<bool> DiscardLocalAsync(LocalFileBrowser browser, CancellationToken token)
    {
        if (Upload) return false;
        browser.Validate(Path.GetDirectoryName(Local)!);
        if (!File.Exists(Temporary)) return true;
        browser.Validate(Temporary);
        if (!LocalFolderFiles.IsRegular(Temporary)) return false;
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

    // 文件夹任务已经持有会话锁，直接复用单文件传输的创建、核验和提交路径。
    private async Task<bool> TransferFileAsync(SftpTransfer state, Action<long, long> progress, CancellationToken cancellation,
        Action? validateLocal, CancellationToken token, (long Length, DateTime Modified)? planned = null)
    {
        validateLocal?.Invoke();
        var upload = state.Upload;
        var resume = state.CanResume;
        var owned = false;
        var keep = false;
        var publishing = false;
        var confirmed = 0L;
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        try
        {
            await ValidateRemoteParentAsync(state.Remote, token).ConfigureAwait(false);
            var original = await PrepareDestinationAsync(state, token).ConfigureAwait(false);
            if (state.Skipped) return false;

            var stamp = await SourceStampAsync(state, token).ConfigureAwait(false);
            if (planned.HasValue && stamp != planned.Value)
                throw new InvalidDataException("文件夹中的源文件已更改，请检查后重新传输。");
            if (resume && state.Source != stamp) throw new InvalidDataException(SftpTransfer.Changed);
            state.Source = stamp;
            if (resume) await CheckTemporaryAsync(state, token).ConfigureAwait(false);
            await using (Stream source = upload
                ? new FileStream(state.Local, FileMode.Open, FileAccess.Read, FileShare.Read)
                : client.OpenRead(state.Remote))
            {
                var mode = resume ? FileMode.Open : FileMode.CreateNew;
                var access = resume ? FileAccess.ReadWrite : FileAccess.Write;
                await using Stream target = upload
                    ? client.Open(state.Temporary, mode, access)
                    : OpenLocalTemporary(state.Temporary, mode, access);
                owned = !resume;
                if (upload && !resume && original?.Remote is not null)
                    await MatchRemotePermissionsAsync(state.Temporary, original.Remote, token).ConfigureAwait(false);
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
                        state.CheckPause();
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
                    if (upload && original?.Remote is not null)
                        await MatchRemotePermissionsAsync(state.Temporary, original.Remote, token).ConfigureAwait(false);
                }
                progress(confirmed, stamp.Length);
                while (confirmed < stamp.Length)
                {
                    if (confirmed > 0) state.CheckPause();
                    var count = (int)Math.Min(buffer.Length, stamp.Length - confirmed);
                    await source.ReadExactlyAsync(buffer.AsMemory(0, count), token).ConfigureAwait(false);
                    token.ThrowIfCancellationRequested();
                    // 已开始写入的块先取回完成确认，避免用户暂停或取消导致半个块无法核对。
                    await target.WriteAsync(buffer.AsMemory(0, count), CancellationToken.None).ConfigureAwait(false);
                    if (upload) await target.FlushAsync(CancellationToken.None).ConfigureAwait(false);
                    hash.AppendData(buffer, 0, count);
                    confirmed += count;
                    progress(confirmed, stamp.Length);
                }
                await target.FlushAsync(token).ConfigureAwait(false);
            }
            state.CheckPause();
            state.Verifying = true;
            progress(confirmed, stamp.Length);
            var digest = hash.GetCurrentHash();
            if (original is not null)
            {
                validateLocal?.Invoke();
                var target = upload ? state.Remote : state.Local;
                if (await InspectDestinationAsync(target, upload, true, token, state).ConfigureAwait(false) != original)
                    throw new IOException(DestinationChanged);
            }
            await VerifyTransferAsync(state, stamp, digest, validateLocal, token).ConfigureAwait(false);
            token.ThrowIfCancellationRequested();
            state.CheckPause();
            publishing = true;
            await PublishTransferAsync(state, original, validateLocal, token).ConfigureAwait(false);
            owned = false;
            state.Digest = null;
            state.VerifiedHash = Convert.ToHexString(digest);
            return true;
        }
        catch (Exception error)
        {
            var interrupted = !cancellation.IsCancellationRequested &&
                (state.PauseRequested && error is OperationCanceledException ||
                 lifetime.IsCancellationRequested || Failure is not null || !client.IsConnected ||
                 error is SshConnectionException or SshOperationTimeoutException);
            if (owned && !publishing && state.SupportsResume && interrupted && confirmed > 0 && confirmed <= state.Source?.Length)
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
            state.Verifying = false;
            // 父目录或文件发生变化时不要删除可能已被替换的临时文件。
            if (owned && !keep)
            {
                try
                {
                    if (!upload) validateLocal?.Invoke();
                    if (upload && client.IsConnected)
                    {
                        await ValidateRemoteParentAsync(state.Remote, CancellationToken.None).ConfigureAwait(false);
                    }
                    if ((!upload || client.IsConnected) &&
                        await CheckTemporaryAsync(state, CancellationToken.None).ConfigureAwait(false) == confirmed &&
                        await HashMatchesAsync(state.Temporary, upload, confirmed, hash.GetCurrentHash(), null, CancellationToken.None).ConfigureAwait(false))
                    {
                        if (upload) await ValidateRemoteParentAsync(state.Remote, CancellationToken.None).ConfigureAwait(false);
                        else validateLocal?.Invoke();
                        if (await CheckTemporaryAsync(state, CancellationToken.None).ConfigureAwait(false) == confirmed)
                        {
                            if (upload) client.DeleteFile(state.Temporary);
                            else File.Delete(state.Temporary);
                        }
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
            if ((file.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory | FileAttributes.Device)) != 0 ||
                !LocalFolderFiles.IsRegular(state.Local))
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
            if (file.Exists && (file.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory | FileAttributes.Device)) == 0 &&
                LocalFolderFiles.IsRegular(state.Temporary)) return file.Length;
        }
        throw new InvalidDataException(SftpTransfer.Changed);
    }
}
