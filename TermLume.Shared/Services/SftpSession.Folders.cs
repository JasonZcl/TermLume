namespace TermLume.Shared.Services;

public sealed partial class SftpSession
{
    private const int MaxFolderEntries = 10_000;
    private const int MaxFolderDepth = 32;
    private const string FolderLimit = "文件夹传输最多包含 10,000 个项目和 32 层目录，请分批传输。";
    private const string FolderLink = "文件夹中有链接或特殊文件，已停止传输。请只选择普通文件和文件夹。";
    private const string FolderConflict = "目标已有同名项目，无法合并或覆盖文件夹。请更换位置或重命名后重试。";

    // 只保存逐级校验后的单个名称。远端返回的完整路径不能直接用于本地写入。
    private sealed record FolderItem(string Name, (long Length, DateTime Modified)? File = null)
    {
        internal List<FolderItem> Children { get; } = [];
    }

    internal Task<bool> TransferFolderAsync(SftpTransfer root, LocalFileBrowser browser, Action<long, long, int, int> progress,
        CancellationToken cancellation) => RunAsync(async token =>
    {
        var upload = root.Upload;
        var entries = 1;
        int files = 0, done = 0;
        long total = 0, bytes = 0;
        progress(0, 0, 0, 0);
        await ValidateRemoteParentAsync(root.Remote, token).ConfigureAwait(false);
        if (!upload) browser.Validate(Path.GetDirectoryName(root.Local)!);
        await PrepareDestinationAsync(root, token).ConfigureAwait(false);
        if (root.Skipped) return false;
        var tree = new FolderItem(Path.GetFileName(root.Local));

        // 先扫描整个源，再创建目标。遇到非法名称、链接、数量或深度超限时没有任何写入。
        await ScanAsync(tree, root.Local, root.Remote, 1).ConfigureAwait(false);
        progress(0, total, 0, files);
        await CopyAsync(tree, root.Local, root.Remote).ConfigureAwait(false);
        return true;

        async Task ScanAsync(FolderItem parent, string local, string remote, int depth)
        {
            token.ThrowIfCancellationRequested();
            var names = new HashSet<string>(!upload && (OperatingSystem.IsWindows() || OperatingSystem.IsMacOS())
                ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
            void Add(string name, bool directory, long length, DateTime modified)
            {
                if (++entries > MaxFolderEntries || directory && depth >= MaxFolderDepth)
                    throw new InvalidDataException(FolderLimit);
                Name(name);
                if (!upload) LocalFileBrowser.ValidateDestinationName(name);
                if (!names.Add(!upload && OperatingSystem.IsMacOS() ? name.Normalize() : name))
                    throw new InvalidDataException("文件夹中存在目标系统无法区分的同名项目，请先重命名。");
                if (remote.Length + name.Length + 1 > 4096) throw new InvalidDataException("文件夹中的远端路径过长，请缩短路径。");
                if (directory) parent.Children.Add(new(name));
                else
                {
                    if (length < 0 || length > long.MaxValue - total) throw new InvalidDataException("文件夹中的文件大小无效。");
                    parent.Children.Add(new(name, (length, modified)));
                    files++;
                    total += length;
                }
            }

            if (upload)
            {
                var directory = new DirectoryInfo(browser.Validate(local));
                foreach (var entry in directory.EnumerateFileSystemInfos())
                {
                    token.ThrowIfCancellationRequested();
                    if ((entry.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Device)) != 0 ||
                        entry is FileInfo && !LocalFolderFiles.IsRegular(entry.FullName))
                        throw new InvalidDataException(FolderLink);
                    Add(entry.Name, entry is DirectoryInfo, entry is FileInfo file ? file.Length : 0, entry.LastWriteTimeUtc);
                }
            }
            else
            {
                await RequireRemoteFolderAsync(remote, token).ConfigureAwait(false);
                var count = 0;
                await foreach (var entry in client.ListDirectoryAsync(remote, token).ConfigureAwait(false))
                {
                    if (++count > MaxFolderEntries + 2) throw new InvalidDataException(FolderLimit);
                    if (entry.Name is "." or "..") continue;
                    if (entry.IsSymbolicLink || (!entry.IsRegularFile && !entry.IsDirectory)) throw new InvalidDataException(FolderLink);
                    Add(entry.Name, entry.IsDirectory, entry.Length, entry.LastWriteTimeUtc);
                }
            }
            // 关闭当前枚举器后再走下一层，避免深层目录同时占用大量 SFTP 句柄。
            foreach (var child in parent.Children)
                if (!child.File.HasValue)
                    await ScanAsync(child, Path.Combine(local, child.Name), Join(remote, child.Name), depth + 1).ConfigureAwait(false);
        }

        async Task CopyAsync(FolderItem parent, string local, string remote)
        {
            token.ThrowIfCancellationRequested();
            if (upload)
            {
                browser.Validate(local);
                if (!Directory.Exists(local)) throw new DirectoryNotFoundException();
                await ValidateRemoteParentAsync(remote, token).ConfigureAwait(false);
                if (client.Exists(remote)) throw new IOException(FolderConflict);
                token.ThrowIfCancellationRequested();
                client.CreateDirectory(remote);
            }
            else
            {
                await RequireRemoteFolderAsync(remote, token).ConfigureAwait(false);
                token.ThrowIfCancellationRequested();
                CreateLocalFolder(browser, local);
            }
            foreach (var child in parent.Children)
            {
                token.ThrowIfCancellationRequested();
                var childLocal = upload ? Path.Combine(local, child.Name) : browser.Destination(local, child.Name);
                var childRemote = Join(remote, child.Name);
                if (child.File is not { } stamp)
                {
                    await CopyAsync(child, childLocal, childRemote).ConfigureAwait(false);
                    continue;
                }
                // 文件夹不保留断点。只提交已完成验证的文件，失败时不能递归删除用户可能刚刚写入的内容。
                var state = new SftpTransfer(upload, childLocal, childRemote, false);
                try
                {
                    await TransferFileAsync(state, (current, _) =>
                    {
                        root.Verifying = state.Verifying;
                        progress(bytes + current, total, done, files);
                    }, cancellation, () => browser.Validate(upload ? childLocal : local), token, stamp).ConfigureAwait(false);
                }
                finally { root.Verifying = false; }
                bytes += stamp.Length;
                progress(bytes, total, ++done, files);
            }
        }
    }, cancellation);

    private async Task RequireRemoteFolderAsync(string remote, CancellationToken token)
    {
        await ValidateRemoteParentAsync(remote, token).ConfigureAwait(false);
        var entry = await GetEntryAsync(remote, token).ConfigureAwait(false);
        if (entry.IsSymbolicLink || !entry.IsDirectory) throw new InvalidDataException(FolderLink);
    }

    private static void CreateLocalFolder(LocalFileBrowser browser, string local)
    {
        var parent = browser.Validate(Path.GetDirectoryName(local)!);
        if (Path.Exists(local)) throw new IOException(FolderConflict);
        // CreateDirectory 会接受并发出现的同名目录。先在同级创建空目录，再移动，禁止合并。
        var temporary = Path.Combine(parent, ".termlume-" + Guid.NewGuid().ToString("N") + ".part");
        Directory.CreateDirectory(temporary);
        try
        {
            browser.Validate(temporary);
            Directory.Move(temporary, local);
        }
        catch
        {
            try { Directory.Delete(browser.Validate(temporary), false); }
            catch (Exception error) when (error is IOException or InvalidDataException or UnauthorizedAccessException) { }
            throw;
        }
        browser.Validate(local);
    }
}
