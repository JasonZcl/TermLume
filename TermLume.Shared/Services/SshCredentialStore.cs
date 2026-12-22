using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace TermLume.Shared.Services;

/// <summary>工作区只保存索引。系统凭据包含绑定摘要，修改本地索引不能改变密码的使用目标。</summary>
internal sealed class SshCredentialStore(string directory)
{
    internal sealed record Entry(string Name, bool Key, string Fingerprint, string Binding, Guid Revision = default);
    internal static bool Supported => OperatingSystem.IsWindows() || OperatingSystem.IsMacOS();
    private readonly string file = Path.Combine(directory, "ssh-credentials.json");
    private readonly string scope = OperatingSystem.IsWindows() ? Path.GetFullPath(directory).ToUpperInvariant() : Path.GetFullPath(directory);
    private static string Hash(object value) => Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(value)));
    private string Target(string id) => "TermLume/SSH/" + Hash(new[] { scope, id });
    internal string Binding(string id, object context) => Hash(new { target = Target(id), context });

    internal Dictionary<string, Entry> Entries()
    {
        try
        {
            using var input = LocalDataProtection.OpenRead(file);
            if (input.Length > 8 * 1024 * 1024) throw new InvalidDataException();
            var entries = JsonSerializer.Deserialize<Dictionary<string, Entry>>(input, WorkspaceStore.JsonOptions);
            if (entries is null || entries.Values.Any(v => v is not { Binding.Length: 64, Name: not null, Fingerprint: not null }))
                throw new InvalidDataException();
            return entries;
        }
        catch (FileNotFoundException) { return []; }
        catch (Exception ex) when (ex is IOException or JsonException or InvalidDataException or UnauthorizedAccessException)
        {
            throw new IOException("无法读取本机 SSH 凭据索引。", ex);
        }
    }

    private void Update(Dictionary<string, Entry> entries)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(entries, WorkspaceStore.JsonOptions);
        if (bytes.Length > 8 * 1024 * 1024) throw new IOException();
        LocalDataProtection.Write(file, bytes);
    }

    internal void ForgetAll()
    {
        var entries = Entries();
        if (entries.Count == 0) return;
        // Keep the index retryable if the credential vault becomes unavailable during deletion.
        foreach (var id in entries.Keys) NativeCredentialStore.Delete(Target(id));
        Update([]);
    }

    internal void Forget(string id, Entry? expected = null)
    {
        var entries = Entries();
        if (!entries.TryGetValue(id, out var current) || expected is not null && expected != current) return;
        NativeCredentialStore.Delete(Target(id));
        entries.Remove(id);
        Update(entries);
    }

    internal void Save(string id, Entry entry, string secret)
    {
        var length = Encoding.UTF8.GetByteCount(secret);
        if (length is 0 or > 2528) throw new IOException("凭据无法保存，请检查长度或系统凭据库。");
        var entries = Entries();
        var bytes = new byte[32 + length];
        try
        {
            Convert.FromHexString(entry.Binding).CopyTo(bytes, 0);
            Encoding.UTF8.GetBytes(secret, bytes.AsSpan(32));
            // 先落索引，避免写入无从管理的系统凭据。写入失败时尽力恢复原索引。
            // 两个标签可并行连接，较早请求迟到的拒绝结果不能移除较新凭据。
            var next = new Dictionary<string, Entry>(entries) { [id] = entry with { Revision = Guid.NewGuid() } };
            Update(next);
            try { NativeCredentialStore.Write(Target(id), bytes); }
            catch { Update(entries); throw; }
        }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    internal string Read(string id, Entry expected)
    {
        const string unavailable = "保存的凭据不可用，请重新输入。";
        if (Entries().GetValueOrDefault(id) != expected) throw new IOException(unavailable);
        var bytes = NativeCredentialStore.Read(Target(id)) ?? throw new IOException(unavailable);
        try
        {
            if (bytes.Length <= 32 || !CryptographicOperations.FixedTimeEquals(bytes.AsSpan(0, 32), Convert.FromHexString(expected.Binding)))
                throw new IOException(unavailable);
            return Encoding.UTF8.GetString(bytes.AsSpan(32));
        }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }
}
