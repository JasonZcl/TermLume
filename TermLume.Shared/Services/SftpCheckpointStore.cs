using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace TermLume.Shared.Services;

// The key is scoped to this OS user, account and workspace. The renderer never receives the
// temporary file name, file permissions, digest or authority to change a persisted source path.
internal sealed class SftpCheckpointStore
{
    internal sealed record Entry(string Id, string HostId, string Identity, string Root, bool Upload,
        string Local, string Remote, string Part, string Conflict, long Length, DateTime Modified,
        long Offset, byte[] Digest);
    internal const string ReadFailure = "无法读取本机断点，请检查系统凭据库和当前工作区的 sftp-checkpoints.bin。";
    internal const string WriteFailure = "断点未能安全写入本机。请在关闭软件前继续传输。";
    private const int Limit = 4 * 1024 * 1024;
    private const int NonceSize = 12, TagSize = 16, Header = NonceSize + TagSize;
    private readonly string file;
    private readonly string target;
    private readonly byte[] scope;

    internal SftpCheckpointStore(string directory)
    {
        var full = Path.GetFullPath(directory);
        file = Path.Combine(full, "sftp-checkpoints.bin");
        scope = SHA256.HashData(Encoding.UTF8.GetBytes("TermLume/SFTP/v1/" +
            (OperatingSystem.IsWindows() ? full.ToUpperInvariant() : full)));
        target = "TermLume/SFTP/" + Convert.ToHexString(scope);
    }

    internal Entry[] Load()
    {
        var info = new FileInfo(file);
        if (!info.Exists) return [];
        if ((info.Attributes & FileAttributes.ReparsePoint) != 0 || info.Length is <= Header or > Limit)
            throw new InvalidDataException(ReadFailure);
        var bytes = new byte[(int)info.Length];
        using (var stream = File.OpenRead(file))
        {
            stream.ReadExactly(bytes);
            if (stream.ReadByte() != -1) throw new InvalidDataException(ReadFailure);
        }
        var key = NativeCredentialStore.Read(target) ?? throw new InvalidDataException(ReadFailure);
        var clear = new byte[bytes.Length - Header];
        try
        {
            using var cipher = new AesGcm(key, TagSize);
            cipher.Decrypt(bytes.AsSpan(0, NonceSize), bytes.AsSpan(Header), bytes.AsSpan(NonceSize, TagSize), clear, scope);
            return JsonSerializer.Deserialize<Entry[]>(clear) ?? throw new InvalidDataException(ReadFailure);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(clear);
            CryptographicOperations.ZeroMemory(key);
        }
    }

    internal void Save(Entry[] entries)
    {
        if (entries.Length == 0)
        {
            // Keep the key usable if a locked file prevents removing the last checkpoint.
            // Logout separately clears the key even if the file cannot be deleted.
            if (File.Exists(file))
            {
                File.Delete(file);
                NativeCredentialStore.Delete(target);
            }
            return;
        }
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        var previous = NativeCredentialStore.Read(target);
        if (previous is null && File.Exists(file)) throw new InvalidDataException(ReadFailure);
        var key = previous ?? RandomNumberGenerator.GetBytes(32);
        var clear = JsonSerializer.SerializeToUtf8Bytes(entries);
        try
        {
            if (clear.Length > Limit - Header) throw new InvalidDataException(WriteFailure);
            using var cipher = new AesGcm(key, TagSize);
            var bytes = new byte[clear.Length + Header];
            RandomNumberGenerator.Fill(bytes.AsSpan(0, NonceSize));
            cipher.Encrypt(bytes.AsSpan(0, NonceSize), clear, bytes.AsSpan(Header), bytes.AsSpan(NonceSize, TagSize), scope);
            if (previous is null) NativeCredentialStore.Write(target, key);
            var temporary = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                using (var output = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    output.Write(bytes);
                    output.Flush(true);
                }
                File.Move(temporary, file, true);
            }
            finally { File.Delete(temporary); }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(clear);
            CryptographicOperations.ZeroMemory(key);
        }
    }

    internal void Delete()
    {
        try { File.Delete(file); }
        finally { NativeCredentialStore.Delete(target); }
    }
}
