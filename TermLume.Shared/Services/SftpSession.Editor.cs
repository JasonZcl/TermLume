using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Renci.SshNet.Sftp;

namespace TermLume.Shared.Services;

public sealed partial class SftpSession
{
    private const int EditorLimit = 256 * 1024;
    private const string EditorChanged = "远端内容或属性已变化，请复制草稿后关闭并重新打开。";
    private const string EditorSize = "仅支持编辑不超过 256 KiB 的 UTF-8 文本。";
    private const string EditorBinary = "此文件包含二进制内容、控制字符或无效的 UTF-8。";
    private const string EditorType = "仅支持普通文件和目录，不跟随符号链接。";
    private const string EditorUnsafe = "无法确认临时目录的私有权限或保留原文件的所有者、组和权限，已停止写入。";
    private const string EditorSpecial = "含特殊权限位的项目仅支持查看。";
    private const string EditorMode = "请输入三位八进制权限，每位只能为 0 到 7。";
    private const string EditorRecovery = "无法确认远端保存结果。请核对原路径和临时目录中的 original.bak，切勿直接重试。";
    private static readonly UTF8Encoding EditorUtf8 = new(false, true);

    private sealed record EditorStamp(bool Directory, long Size, DateTime Modified, long Owner, long Group, string Mode);
    // 每条连接只保留最后一次打开的快照摘要。目录、权限、摘要及临时路径均不接受页面提供的值。
    private sealed record EditorSnapshot(string Ticket, string Path, EditorStamp Stamp, string? Hash, bool Bom, string Eol);
    private EditorSnapshot? editorSnapshot;

    internal Task<object> EditorAsync(string path, JsonElement payload) => RunAsync<object>(async token =>
    {
        var action = payload.GetProperty("action").GetString();
        if (path.Any(c => char.IsControl(c) || char.GetUnicodeCategory(c) == UnicodeCategory.Format))
            throw new InvalidDataException("无效的远端路径。");
        if (action is "read" or "permissions")
        {
            editorSnapshot = null;
            var stamp = EditorMetadata(await EditorEntryAsync(path, token).ConfigureAwait(false));
            var ticket = Guid.NewGuid().ToString("N");
            if (action == "permissions")
            {
                editorSnapshot = new(ticket, path, stamp, null, false, "");
                return new { ticket, stamp };
            }
            var bytes = await ReadEditorBytesAsync(path, stamp, token).ConfigureAwait(false);
            var bom = bytes.AsSpan().StartsWith(Encoding.UTF8.Preamble);
            string content;
            try { content = EditorUtf8.GetString(bytes.AsSpan(bom ? 3 : 0)); }
            catch (DecoderFallbackException) { throw new InvalidDataException(EditorBinary); }
            CheckEditorText(content);
            var rest = content.Replace("\r\n", "");
            var crlf = content.Length != rest.Length;
            var cr = rest.Contains('\r');
            var lf = rest.Contains('\n');
            var eol = crlf && (cr || lf) || cr && lf ? "mixed" : crlf ? "CRLF" : cr ? "CR" : "LF";
            editorSnapshot = new(ticket, path, stamp, EditorDigest(bytes), bom, eol);
            return new { ticket, stamp, bom, eol, text = content.Replace("\r\n", "\n").Replace('\r', '\n') };
        }
        var snapshot = editorSnapshot;
        if (snapshot is null || action is not ("save" or "chmod") || snapshot.Path != path ||
            (action == "save") != (snapshot.Hash is not null) ||
            !payload.TryGetProperty("ticket", out var id) || id.GetString() != snapshot.Ticket ||
            !payload.TryGetProperty("confirmed", out var confirmed) || confirmed.ValueKind != JsonValueKind.True)
            throw new InvalidOperationException(EditorChanged);
        if (snapshot.Stamp.Mode.Length != 3) throw new InvalidDataException(EditorSpecial);
        if (action == "chmod")
        {
            var mode = payload.GetProperty("mode").GetString();
            if (mode is not { Length: 3 } || mode.Any(c => c is < '0' or > '7')) throw new InvalidDataException(EditorMode);
            var entry = await EditorEntryAsync(path, token).ConfigureAwait(false);
            if (EditorMetadata(entry) != snapshot.Stamp) throw new InvalidOperationException(EditorChanged);
            token.ThrowIfCancellationRequested();
            editorSnapshot = null;
            SetEditorMode(entry, mode);
            if (EditorMetadata(await EditorEntryAsync(path, token).ConfigureAwait(false)) != (snapshot.Stamp with { Mode = mode }))
                throw new IOException("无法确认权限更改结果，请刷新后核对。");
            return true;
        }

        if (snapshot.Eol == "mixed") throw new InvalidDataException("文件含混合换行符，仅支持查看。");
        var text = payload.GetProperty("text").GetString() ?? throw new InvalidDataException(EditorBinary);
        if (text.Length > EditorLimit) throw new InvalidDataException(EditorSize);
        CheckEditorText(text);
        if (text.Contains('\r')) throw new InvalidDataException(EditorBinary);
        var separator = snapshot.Eol switch { "CRLF" => "\r\n", "CR" => "\r", _ => "\n" };
        var data = EditorUtf8.GetBytes((snapshot.Bom ? "\uFEFF" : "") + text.Replace("\n", separator));
        if (data.Length > EditorLimit) throw new InvalidDataException(EditorSize);
        editorSnapshot = null;
        return await SaveEditorAsync(snapshot, data, token).ConfigureAwait(false);
    });

    private static void CheckEditorText(string value)
    {
        if (value.Any(c => char.IsControl(c) && c is not ('\r' or '\n' or '\t')))
            throw new InvalidDataException(EditorBinary);
    }

    private static string EditorDigest(byte[] value) => Convert.ToHexString(SHA256.HashData(value));

    private static EditorStamp EditorMetadata(ISftpFile file)
    {
        static int Digit(bool r, bool w, bool x) => (r ? 4 : 0) + (w ? 2 : 0) + (x ? 1 : 0);
        var a = file.Attributes;
        var special = Digit(a.IsUIDBitSet, a.IsGroupIDBitSet, a.IsStickyBitSet);
        var mode = (special == 0 ? "" : special.ToString(CultureInfo.InvariantCulture))
            + Digit(file.OwnerCanRead, file.OwnerCanWrite, file.OwnerCanExecute)
            + Digit(file.GroupCanRead, file.GroupCanWrite, file.GroupCanExecute)
            + Digit(file.OthersCanRead, file.OthersCanWrite, file.OthersCanExecute);
        return new(file.IsDirectory, file.Length, file.LastWriteTimeUtc, file.UserId, file.GroupId, mode);
    }

    private static void SetEditorMode(ISftpFile entry, string mode)
    {
        // SSH.NET 使用八进制数字的十进制写法，例如 644。只对这一项提交权限更新。
        if (EditorMetadata(entry).Mode != mode)
            entry.SetPermissions(short.Parse(mode, CultureInfo.InvariantCulture));
    }

    private async Task<ISftpFile> EditorEntryAsync(string path, CancellationToken token)
    {
        await ValidateRemoteParentAsync(path, token).ConfigureAwait(false);
        var entry = await GetEntryAsync(path, token).ConfigureAwait(false);
        if (entry.IsSymbolicLink || !(entry.IsRegularFile || entry.IsDirectory))
            throw new InvalidDataException(EditorType);
        return entry;
    }

    private async Task<byte[]> ReadEditorBytesAsync(string path, EditorStamp stamp, CancellationToken token, bool verifyWritable = false)
    {
        if (stamp.Directory) throw new InvalidDataException(EditorType);
        if (stamp.Size is < 0 or > EditorLimit) throw new InvalidDataException(EditorSize);
        // 保存时以不截断的读写方式打开，避免仅凭父目录写权限替换不可写文件。
        await using var stream = client.Open(path, FileMode.Open, verifyWritable ? FileAccess.ReadWrite : FileAccess.Read);
        var bytes = new byte[(int)stamp.Size];
        await stream.ReadExactlyAsync(bytes, token).ConfigureAwait(false);
        if (await stream.ReadAsync(new byte[1], token).ConfigureAwait(false) != 0 ||
            EditorMetadata(await EditorEntryAsync(path, token).ConfigureAwait(false)) != stamp)
            throw new InvalidOperationException(EditorChanged);
        return bytes;
    }

    private async Task VerifyOriginalAsync(EditorSnapshot original, string path, CancellationToken token, bool writable = false)
    {
        if (EditorMetadata(await EditorEntryAsync(path, token).ConfigureAwait(false)) != original.Stamp ||
            EditorDigest(await ReadEditorBytesAsync(path, original.Stamp, token, writable).ConfigureAwait(false)) != original.Hash)
            throw new InvalidOperationException(EditorChanged);
    }

    private async Task VerifyDraftAsync(string path, EditorStamp original, byte[] data, CancellationToken token)
    {
        var stamp = EditorMetadata(await EditorEntryAsync(path, token).ConfigureAwait(false));
        if (stamp.Directory || stamp.Size != data.Length || stamp.Mode != original.Mode ||
            stamp.Owner != original.Owner || stamp.Group != original.Group)
            throw new IOException(EditorUnsafe);
        var saved = await ReadEditorBytesAsync(path, stamp, token).ConfigureAwait(false);
        if (!saved.AsSpan().SequenceEqual(data)) throw new IOException(EditorUnsafe);
    }

    private async Task<object> SaveEditorAsync(EditorSnapshot original, byte[] data, CancellationToken token)
    {
        var path = original.Path;
        var directory = Join(path[..Math.Max(1, path.LastIndexOf('/'))], ".termlume-edit-" + original.Ticket);
        var temporary = Join(directory, "pending.part");
        var backup = Join(directory, "original.bak");
        var stamp = original.Stamp;
        await VerifyOriginalAsync(original, path, token, true).ConfigureAwait(false);
        if (EditorDigest(data) == original.Hash) return new { cleanup = true };

        // SFTP v3 没有通用的条件替换。先在同级私有目录准备完整新文件，再使用普通 rename，
        // 不覆盖期间另建的同名文件。断线或恢复失败时保留可供核对的旧文件。
        token.ThrowIfCancellationRequested();
        client.CreateDirectory(directory);
        bool staged = false, moved = false, published = false;
        try
        {
            var folder = await EditorEntryAsync(directory, token).ConfigureAwait(false);
            if (!folder.IsDirectory || folder.UserId != stamp.Owner) throw new IOException(EditorUnsafe);
            SetEditorMode(folder, "700");
            var secured = EditorMetadata(await EditorEntryAsync(directory, token).ConfigureAwait(false));
            if (!secured.Directory || secured.Owner != stamp.Owner || secured.Mode != "700") throw new IOException(EditorUnsafe);
            await using (var stream = client.Open(temporary, FileMode.CreateNew, FileAccess.Write))
            {
                staged = true;
                await stream.WriteAsync(data, token).ConfigureAwait(false);
                await stream.FlushAsync(token).ConfigureAwait(false);
            }
            var draft = await EditorEntryAsync(temporary, token).ConfigureAwait(false);
            if (!draft.IsRegularFile || draft.UserId != stamp.Owner || draft.GroupId != stamp.Group)
                throw new IOException(EditorUnsafe);
            SetEditorMode(draft, stamp.Mode);
            await VerifyDraftAsync(temporary, stamp, data, token).ConfigureAwait(false);
            await VerifyOriginalAsync(original, path, token, true).ConfigureAwait(false);
            token.ThrowIfCancellationRequested();
            client.RenameFile(path, backup);
            moved = true;
            await VerifyOriginalAsync(original, backup, token).ConfigureAwait(false);
            token.ThrowIfCancellationRequested();
            client.RenameFile(temporary, path);
            published = true;
            staged = false;
            await VerifyDraftAsync(path, stamp, data, token).ConfigureAwait(false);
            await VerifyOriginalAsync(original, backup, token).ConfigureAwait(false);
            token.ThrowIfCancellationRequested();
            client.DeleteFile(backup);
            try { client.DeleteDirectory(directory); }
            catch (Exception error) when (error is not OutOfMemoryException) { return new { cleanup = false }; }
            return new { cleanup = true };
        }
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            try
            {
                if (published || !client.IsConnected) throw new IOException(EditorRecovery);
                if (moved)
                {
                    var old = await EditorEntryAsync(backup, CancellationToken.None).ConfigureAwait(false);
                    if (!old.IsRegularFile || client.Exists(path)) throw new IOException(EditorRecovery);
                    client.RenameFile(backup, path);
                }
                if (staged && (await EditorEntryAsync(temporary, CancellationToken.None).ConfigureAwait(false)).IsRegularFile)
                    client.DeleteFile(temporary);
                client.DeleteDirectory(directory);
            }
            catch (Exception recovery) when (recovery is not OutOfMemoryException)
            {
                throw new IOException(EditorRecovery, recovery);
            }
            throw;
        }
    }
}
