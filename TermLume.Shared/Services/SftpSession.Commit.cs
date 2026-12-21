using System.Security.Cryptography;

namespace TermLume.Shared.Services;

public sealed partial class SftpSession
{
    private const string ChecksumMismatch = "文件 SHA-256 校验失败，未提交目标文件。请核对源文件和临时文件。";
    private const string DestinationChanged = "目标文件在传输期间发生变化，已停止覆盖。请核对文件后重试。";
    private const string OverwriteUnsafe = "只能覆盖可读写的普通文件。无法保留原有权限时会停止覆盖。";
    private const string TransferRecovery = "无法确认覆盖结果。请核对目标文件和同目录的 .termlume-*.bak 备份，切勿直接重试。";
    private const string NoFreeName = "无法分配可用的文件名，请手动更名后重试。";
    private sealed record DestinationVersion(long Length, DateTime Modified, EditorStamp? Remote,
        FileAttributes Attributes, UnixFileMode? Permissions, string Digest);

    // 只在队列开始处理该任务时分配目标名。同一目录中排队的任务也会看见之前的提交。
    private async Task<DestinationVersion?> PrepareDestinationAsync(SftpTransfer state, CancellationToken token)
    {
        var path = state.Upload ? state.Remote : state.Local;
        if (!(state.Upload ? client.Exists(path) : Path.Exists(path))) return null;
        switch (state.Conflict)
        {
            case "skip":
                // 断点重新连接时出现重名，保留断点供用户显式放弃和清理。
                if (state.CanResume) throw new IOException(DestinationChanged);
                state.Skipped = true;
                return null;
            case "rename":
                await AllocateNameAsync(state, token).ConfigureAwait(false);
                return null;
            case "overwrite" when !state.IsFolder:
                return await InspectDestinationAsync(path, state.Upload, true, token).ConfigureAwait(false);
            default:
                if (state.IsFolder) throw new IOException(FolderConflict);
                throw new IOException(state.Upload ? "远端已存在同名文件，请重命名后重试；未覆盖任何文件。" :
                    "本地已存在同名文件，请更换文件夹或重命名；未覆盖任何文件。");
        }
    }

    private async Task AllocateNameAsync(SftpTransfer state, CancellationToken token)
    {
        var upload = state.Upload;
        var parent = upload ? state.Remote[..Math.Max(1, state.Remote.LastIndexOf('/'))] : Path.GetDirectoryName(state.Local)!;
        var original = upload ? state.Remote[(state.Remote.LastIndexOf('/') + 1)..] : Path.GetFileName(state.Local);
        var dot = state.IsFolder ? -1 : original.LastIndexOf('.');
        var extension = dot > 0 ? original[dot..] : "";
        var stem = dot > 0 ? original[..dot] : original;
        var existing = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (upload)
        {
            var entries = 0;
            await foreach (var entry in client.ListDirectoryAsync(parent, token).ConfigureAwait(false))
            {
                if (++entries > MaxFolderEntries + 2) throw new IOException(NoFreeName);
                existing.Add(entry.Name);
            }
        }
        for (var i = 1; i <= MaxFolderEntries + 1; i++)
        {
            token.ThrowIfCancellationRequested();
            var suffix = FormattableString.Invariant($" ({i}){extension}");
            var length = Math.Min(240 - suffix.Length, stem.Length);
            if (length > 0 && char.IsHighSurrogate(stem[length - 1])) length--;
            if (length <= 0) throw new IOException(NoFreeName);
            var candidate = stem[..length] + suffix;
            if (upload)
            {
                if (existing.Contains(candidate)) continue;
                var remote = Join(parent, candidate);
                if (client.Exists(remote)) continue;
                await ValidateRemoteParentAsync(remote, token).ConfigureAwait(false);
                state.Remote = remote;
            }
            else
            {
                var local = Path.Combine(parent, LocalFileBrowser.ValidateDestinationName(candidate));
                if (Path.Exists(local)) continue;
                state.Local = local;
            }
            return;
        }
        throw new IOException(NoFreeName);
    }

    private static FileStream OpenLocalTemporary(string path, FileMode mode, FileAccess access)
    {
        var options = new FileStreamOptions { Mode = mode, Access = access, Share = FileShare.None };
        if (!OperatingSystem.IsWindows() && mode == FileMode.CreateNew)
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        return new FileStream(path, options);
    }

    // 始终按已核对的长度读取，避免持续增长的远端文件令校验无法结束。
    private async Task<byte[]> ReadDigestAsync(string path, bool remote, long length, bool writable, SftpTransfer? transfer, CancellationToken token)
    {
        var access = writable ? FileAccess.ReadWrite : FileAccess.Read;
        await using Stream stream = remote ? client.Open(path, FileMode.Open, access)
            : new FileStream(path, FileMode.Open, access, FileShare.Read);
        using var digest = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new byte[65536];
        while (length > 0)
        {
            transfer?.CheckPause();
            var count = await stream.ReadAsync(buffer.AsMemory(0, (int)Math.Min(length, buffer.Length)), token).ConfigureAwait(false);
            if (count == 0) throw new InvalidDataException(ChecksumMismatch);
            digest.AppendData(buffer, 0, count);
            length -= count;
        }
        if (await stream.ReadAsync(buffer.AsMemory(0, 1), token).ConfigureAwait(false) != 0)
            throw new InvalidDataException(ChecksumMismatch);
        return digest.GetCurrentHash();
    }

    private async Task<bool> HashMatchesAsync(string path, bool remote, long length, byte[] expected, SftpTransfer? transfer, CancellationToken token) =>
        (await ReadDigestAsync(path, remote, length, false, transfer, token).ConfigureAwait(false)).AsSpan().SequenceEqual(expected);

    // 校验传输流、重新打开的源文件和临时目标。SFTP v3 没有可移植的服务端哈希命令。
    private async Task VerifyTransferAsync(SftpTransfer state, (long Length, DateTime Modified) stamp, byte[] digest,
        Action? validateLocal, CancellationToken token)
    {
        async Task ValidateAsync()
        {
            await ValidateRemoteParentAsync(state.Remote, token).ConfigureAwait(false);
            validateLocal?.Invoke();
            if (await SourceStampAsync(state, token).ConfigureAwait(false) != stamp ||
                await CheckTemporaryAsync(state, token).ConfigureAwait(false) != stamp.Length)
                throw new InvalidDataException(ChecksumMismatch);
        }

        await ValidateAsync().ConfigureAwait(false);
        var source = state.Upload ? state.Local : state.Remote;
        if (!await HashMatchesAsync(source, !state.Upload, stamp.Length, digest, state, token).ConfigureAwait(false))
            throw new InvalidDataException(ChecksumMismatch);
        await ValidateAsync().ConfigureAwait(false);
        if (!await HashMatchesAsync(state.Temporary, state.Upload, stamp.Length, digest, state, token).ConfigureAwait(false))
            throw new InvalidDataException(ChecksumMismatch);
        await ValidateAsync().ConfigureAwait(false);
    }

    private static (long Length, DateTime Modified, FileAttributes Attributes, UnixFileMode? Permissions) LocalMetadata(string path)
    {
        var file = new FileInfo(path);
        if (!file.Exists || (file.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device | FileAttributes.ReadOnly)) != 0 ||
            !LocalFolderFiles.IsRegular(path)) throw new InvalidDataException(OverwriteUnsafe);
        UnixFileMode? mode = OperatingSystem.IsWindows() ? null : file.UnixFileMode;
        if (mode.HasValue && (mode.Value & (UnixFileMode.SetUser | UnixFileMode.SetGroup | UnixFileMode.StickyBit)) != 0)
            throw new InvalidDataException(OverwriteUnsafe);
        return (file.Length, file.LastWriteTimeUtc, file.Attributes, mode);
    }

    private async Task<DestinationVersion> InspectDestinationAsync(string path, bool remote, bool writable, CancellationToken token,
        SftpTransfer? transfer = null)
    {
        if (remote)
        {
            var original = EditorMetadata(await EditorEntryAsync(path, token).ConfigureAwait(false));
            if (original.Directory || original.Size < 0 || original.Mode.Length != 3)
                throw new InvalidDataException(OverwriteUnsafe);
            var hash = await ReadDigestAsync(path, true, original.Size, writable, transfer, token).ConfigureAwait(false);
            if (EditorMetadata(await EditorEntryAsync(path, token).ConfigureAwait(false)) != original)
                throw new IOException(DestinationChanged);
            return new(original.Size, original.Modified, original, 0, null, Convert.ToHexString(hash));
        }
        var local = LocalMetadata(path);
        var digest = await ReadDigestAsync(path, false, local.Length, writable, transfer, token).ConfigureAwait(false);
        if (LocalMetadata(path) != local) throw new IOException(DestinationChanged);
        // 不比较 Archive 等会因文件替换而改变的非权限标志。
        return new(local.Length, local.Modified, null, local.Attributes & FileAttributes.Encrypted, local.Permissions, Convert.ToHexString(digest));
    }

    private async Task MatchRemotePermissionsAsync(string temporary, EditorStamp original, CancellationToken token)
    {
        var file = await EditorEntryAsync(temporary, token).ConfigureAwait(false);
        if (!file.IsRegularFile || file.UserId != original.Owner || file.GroupId != original.Group)
            throw new IOException(OverwriteUnsafe);
        SetEditorMode(file, original.Mode);
        var stamp = EditorMetadata(await EditorEntryAsync(temporary, token).ConfigureAwait(false));
        if (stamp.Directory || stamp.Owner != original.Owner || stamp.Group != original.Group || stamp.Mode != original.Mode)
            throw new IOException(OverwriteUnsafe);
    }

    private async Task PublishTransferAsync(SftpTransfer state, DestinationVersion? original, Action? validateLocal, CancellationToken token)
    {
        if (original is null)
        {
            if (state.Upload)
            {
                if (client.Exists(state.Remote)) throw new IOException("目标文件在传输期间被创建，已停止提交。");
                token.ThrowIfCancellationRequested();
                client.RenameFile(state.Temporary, state.Remote);
            }
            else File.Move(state.Temporary, state.Local, false);
            return;
        }

        validateLocal?.Invoke();
        // 备份名与 .part 无关，避免外部进程根据可见的临时文件提前占用备份路径。
        var backupName = ".termlume-" + Guid.NewGuid().ToString("N") + ".bak";
        var backup = state.Upload ? Join(state.Remote[..Math.Max(1, state.Remote.LastIndexOf('/'))], backupName)
            : Path.Combine(Path.GetDirectoryName(state.Local)!, backupName);
        if (state.Upload)
        {
            var staged = EditorMetadata(await EditorEntryAsync(state.Temporary, token).ConfigureAwait(false));
            if (staged.Directory || staged.Mode != original.Remote!.Mode || staged.Owner != original.Remote.Owner ||
                staged.Group != original.Remote.Group || staged.Size != state.Source!.Value.Length)
                throw new IOException(OverwriteUnsafe);
            if (EditorMetadata(await EditorEntryAsync(state.Remote, token).ConfigureAwait(false)) != original.Remote)
                throw new IOException(DestinationChanged);
            await ReplaceRemoteAsync(state, original, backup, token).ConfigureAwait(false);
        }
        else
        {
            var current = LocalMetadata(state.Local);
            if (current.Modified != original.Modified || current.Length != original.Length ||
                current.Permissions != original.Permissions || Path.Exists(backup))
                throw new IOException(DestinationChanged);
            if (!OperatingSystem.IsWindows() && original.Permissions is { } mode) File.SetUnixFileMode(state.Temporary, mode);
            token.ThrowIfCancellationRequested();
            File.Replace(state.Temporary, state.Local, backup);
        }

        // 一旦新文件已提交，取消操作也不能撤销其他进程的修改。仅删除核对无误的原文件。
        try
        {
            validateLocal?.Invoke();
            if (await InspectDestinationAsync(backup, state.Upload, false, CancellationToken.None).ConfigureAwait(false) != original)
                throw new IOException(TransferRecovery);
            if (state.Upload) client.DeleteFile(backup);
            else File.Delete(backup);
        }
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            throw new IOException(TransferRecovery, error);
        }
    }

    // SFTP v3 不支持按条件替换。仅使用不会覆盖已存在目标的标准 rename，在提交失败时尝试原路恢复。
    private async Task ReplaceRemoteAsync(SftpTransfer state, DestinationVersion original, string backup, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (client.Exists(backup)) throw new IOException(DestinationChanged);
        try { client.RenameFile(state.Remote, backup); }
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            if (!client.IsConnected || client.Exists(backup)) throw new IOException(TransferRecovery, error);
            throw;
        }
        try
        {
            if (EditorMetadata(await EditorEntryAsync(backup, token).ConfigureAwait(false)) != original.Remote)
                throw new IOException(DestinationChanged);
            token.ThrowIfCancellationRequested();
            client.RenameFile(state.Temporary, state.Remote);
        }
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            try
            {
                if (!client.IsConnected || client.Exists(state.Remote) ||
                    !(await EditorEntryAsync(backup, CancellationToken.None).ConfigureAwait(false)).IsRegularFile)
                    throw new IOException(TransferRecovery);
                client.RenameFile(backup, state.Remote);
            }
            catch (Exception recovery) when (recovery is not OutOfMemoryException)
            {
                throw new IOException(TransferRecovery, recovery);
            }
            throw;
        }
    }
}
