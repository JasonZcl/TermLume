using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace TermLume.Shared.Services;

// Each account/workspace directory has its own OS-protected key. During a change, the
// old key remains available until all files have been atomically replaced and verified.
internal static class LocalDataProtection
{
    private const string Marker = "local-protection.json";
    private const string Failure = "本机配置无法解密或校验失败。请检查系统凭据库和原工作区目录。";
    private const int Limit = 64 * 1024 * 1024;
    private const int Header = 6 + 12 + 16;
    private static ReadOnlySpan<byte> Magic => "TL16!"u8;
    private static readonly object Gate = new();
    private static readonly string[] Files = ["workspace.json", "pending-changes.json", ConnectionSettings.FileName, "connection-routes.json",
        "forwarding-templates.json", "sftp-places.json", "terminal-layout.json", "workspace-display.json", "ssh-credentials.json", "activity-log.json"];
    private sealed record State([property: System.Text.Json.Serialization.JsonRequired] int Slot, int? Previous = null);

    private static string Scope(string directory)
    {
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        if (OperatingSystem.IsWindows()) full = full.ToUpperInvariant();
        return "TermLume/Local/" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(full)));
    }

    private static string Target(string directory, int slot) => Scope(directory) + "/" + slot;
    private static byte[] ReadKey(string directory, int slot) =>
        NativeCredentialStore.Read(Target(directory, slot)) is { Length: 32 } key ? key : throw new IOException(Failure);

    private static void RequireRegular(string path)
    {
        if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
            throw new IOException(Failure);
    }

    private static State ReadState(string directory)
    {
        var path = Path.Combine(directory, Marker);
        try
        {
            RequireRegular(path);
            if (new FileInfo(path).Length > 512) throw new IOException(Failure);
            var state = JsonSerializer.Deserialize<State>(File.ReadAllBytes(path));
            return state is { Slot: >= 0 and <= 2, Previous: null or >= 0 and <= 2 } && state.Previous != state.Slot
                ? state : throw new IOException(Failure);
        }
        catch (FileNotFoundException) { return new(0); }
        catch (DirectoryNotFoundException) { return new(0); }
        catch (JsonException ex) { throw new IOException(Failure, ex); }
    }

    private static byte[] Decode(string path, State state, out int slot)
    {
        RequireRegular(path);
        using var file = File.OpenRead(path);
        if (file.Length > Limit + Header) throw new IOException(Failure);
        var bytes = new byte[(int)file.Length];
        file.ReadExactly(bytes);
        var encrypted = bytes.AsSpan().StartsWith(Magic);
        if (encrypted && (bytes.Length < Header || bytes[5] is not (1 or 2))) throw new IOException(Failure);
        slot = encrypted ? bytes[5] : 0;
        if (slot != state.Slot && slot != state.Previous) throw new IOException(Failure);
        if (!encrypted && bytes.Length > Limit) throw new IOException(Failure);
        if (!encrypted) return bytes;
        var directory = Path.GetDirectoryName(path)!;
        var key = ReadKey(directory, slot);
        try
        {
            var clear = new byte[bytes.Length - Header];
            using var aes = new AesGcm(key, 16);
            aes.Decrypt(bytes.AsSpan(6, 12), bytes.AsSpan(Header), bytes.AsSpan(18, 16), clear,
                Encoding.UTF8.GetBytes(Target(directory, slot) + "/" + Path.GetFileName(path)));
            return clear;
        }
        catch (CryptographicException ex) { throw new IOException(Failure, ex); }
        finally { CryptographicOperations.ZeroMemory(key); }
    }

    internal static Stream OpenRead(string path)
    {
        lock (Gate)
        {
            var state = ReadState(Path.GetDirectoryName(path)!);
            return new MemoryStream(Decode(path, state, out _), writable: false);
        }
    }

    private static void RejectSealedFile(string path)
    {
        using var input = File.OpenRead(path);
        Span<byte> prefix = stackalloc byte[Magic.Length];
        if (input.ReadAtLeast(prefix, prefix.Length, throwOnEndOfStream: false) == prefix.Length &&
            prefix.SequenceEqual(Magic)) throw new IOException(Failure);
    }

    private static void CheckPlaintextDirectory(string directory)
    {
        foreach (var path in Existing(directory)) RejectSealedFile(path);
    }

    internal static void Write(string path, byte[] clear)
    {
        lock (Gate)
        {
            var directory = Path.GetDirectoryName(path)!;
            var state = ReadState(directory);
            if (state.Previous.HasValue) throw new IOException(Failure);
            if (state.Slot == 0)
            {
                // A missing marker must not let a new config file land in plaintext beside sealed files.
                if (File.Exists(path))
                {
                    RequireRegular(path);
                    RejectSealedFile(path);
                }
                else CheckPlaintextDirectory(directory);
            }
            WriteFile(path, clear, state.Slot);
        }
    }

    private static void WriteFile(string path, byte[] clear, int slot)
    {
        if (clear.Length > Limit) throw new IOException(Failure);
        if (slot == 0) { AtomicWrite(path, clear); return; }
        var directory = Path.GetDirectoryName(path)!;
        var key = ReadKey(directory, slot);
        try
        {
            using var aes = new AesGcm(key, 16);
            var bytes = new byte[Header + clear.Length];
            Magic.CopyTo(bytes);
            bytes[5] = (byte)slot;
            RandomNumberGenerator.Fill(bytes.AsSpan(6, 12));
            aes.Encrypt(bytes.AsSpan(6, 12), clear, bytes.AsSpan(Header), bytes.AsSpan(18, 16),
                Encoding.UTF8.GetBytes(Target(directory, slot) + "/" + Path.GetFileName(path)));
            AtomicWrite(path, bytes);
        }
        finally { CryptographicOperations.ZeroMemory(key); }
    }

    private static void AtomicWrite(string path, byte[] bytes)
    {
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                output.Write(bytes);
                output.Flush(true);
            }
            File.Move(temp, path, true);
        }
        finally { File.Delete(temp); }
    }

    // Ordinary startup must not depend on the availability of every optional settings file.
    internal static void Resume(string directory)
    {
        lock (Gate)
        {
            var state = ReadState(directory);
            if (state.Previous.HasValue) Finish(directory, state);
        }
    }

    internal static bool Configure(string directory, string action = "status")
    {
        lock (Gate)
        {
            var state = ReadState(directory);
            if (state.Previous is int previous)
            {
                var pending = state.Slot == 0 ? "disable" : previous == 0 ? "enable" : "rotate";
                state = Finish(directory, state);
                if (action == pending) return state.Slot != 0;
            }
            if (action == "status")
            {
                if (state.Slot == 0) CheckPlaintextDirectory(directory);
                else CryptographicOperations.ZeroMemory(ReadKey(directory, state.Slot));
                return state.Slot != 0;
            }
            var slot = action switch
            {
                "enable" when state.Slot == 0 => 1,
                "rotate" when state.Slot != 0 => 3 - state.Slot,
                "disable" when state.Slot != 0 => 0,
                _ => throw new InvalidDataException("操作参数无效。")
            };
            foreach (var path in Existing(directory))
                CryptographicOperations.ZeroMemory(Decode(path, state, out _));
            if (slot != 0)
            {
                var key = RandomNumberGenerator.GetBytes(32);
                try { NativeCredentialStore.Write(Target(directory, slot), key); }
                finally { CryptographicOperations.ZeroMemory(key); }
            }
            var change = new State(slot, state.Slot);
            AtomicWrite(Path.Combine(directory, Marker), JsonSerializer.SerializeToUtf8Bytes(change));
            return Finish(directory, change).Slot != 0;
        }
    }

    private static IEnumerable<string> Existing(string directory)
    {
        foreach (var name in Files)
        {
            var path = Path.Combine(directory, name);
            try { RequireRegular(path); }
            catch (FileNotFoundException) { continue; }
            yield return path;
        }
    }

    private static State Finish(string directory, State change)
    {
        var next = new State(change.Slot);
        foreach (var path in Existing(directory))
        {
            var clear = Decode(path, change, out var slot);
            try
            {
                // A restart may find files already verified and converted before the interruption.
                if (slot == next.Slot) continue;
                WriteFile(path, clear, next.Slot);
                var check = Decode(path, next, out _);
                try { if (!check.AsSpan().SequenceEqual(clear)) throw new IOException(Failure); }
                finally { CryptographicOperations.ZeroMemory(check); }
            }
            finally { CryptographicOperations.ZeroMemory(clear); }
        }
        if (change.Previous is 1 or 2) NativeCredentialStore.Delete(Target(directory, change.Previous.Value));
        AtomicWrite(Path.Combine(directory, Marker), JsonSerializer.SerializeToUtf8Bytes(next));
        return next;
    }

    internal static void RemoveKeys(string directory)
    {
        if (!SshCredentialStore.Supported) return;
        lock (Gate)
        {
            NativeCredentialStore.Delete(Target(directory, 1));
            NativeCredentialStore.Delete(Target(directory, 2));
        }
    }
}
