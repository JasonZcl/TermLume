using System.Security.Cryptography;
using System.Text;

namespace TermLume.Shared.Services;

/// <summary>仅用于当前设备的原生窗口锁。校验材料不进入工作区、WebView 或同步数据。</summary>
public sealed class WorkspaceLockStore(string directory)
{
    private readonly string target = "TermLume/WindowLock/" + Convert.ToHexString(SHA256.HashData(
        Encoding.UTF8.GetBytes(Path.GetFullPath(directory).ToUpperInvariant())));

    public WorkspaceLockPolicy? Load()
    {
        var data = NativeCredentialStore.Read(target);
        if (data is null) return null;
        try { return new WorkspaceLockPolicy(data); }
        finally { CryptographicOperations.ZeroMemory(data); }
    }

    public WorkspaceLockPolicy Save(string password, string recovery, int minutes, bool hello)
    {
        var data = WorkspaceLockPolicy.Create(password, recovery, minutes, hello);
        try
        {
            var policy = new WorkspaceLockPolicy(data);
            NativeCredentialStore.Write(target, data);
            return policy;
        }
        finally { CryptographicOperations.ZeroMemory(data); }
    }

    public void Remove() => NativeCredentialStore.Delete(target);
}

public sealed class WorkspaceLockPolicy
{
    // v1: format, idle minutes, Hello opt-in, 16-byte salt, password verifier, recovery verifier.
    private const int Length = 3 + 16 + 32 + 32;
    private const int Iterations = 600_000;
    private readonly byte[] record;
    public int Minutes => record[1];
    public bool Hello => record[2] == 1;
    private static bool ValidMinutes(int minutes) => minutes is 1 or 5 or 10 or 15 or 30 or 60;

    internal WorkspaceLockPolicy(byte[] data)
    {
        if (data.Length != Length || data[0] != 1 || !ValidMinutes(data[1]) || data[2] > 1)
            throw new InvalidDataException("本机锁定设置无效。请检查 Windows 凭据管理器。");
        record = data.ToArray();
    }

    public static string GenerateRecoveryCode()
    {
        var hex = Convert.ToHexString(RandomNumberGenerator.GetBytes(16));
        return string.Join("-", hex[..8], hex[8..16], hex[16..24], hex[24..]);
    }

    internal static byte[] Create(string password, string recovery, int minutes, bool hello)
    {
        if (!ValidMinutes(minutes) || string.IsNullOrWhiteSpace(password) || password.Length is < 8 or > 128 ||
            recovery.Length != 35 || !Guid.TryParseExact(recovery.Replace("-", ""), "N", out _))
            throw new InvalidDataException("请设置 8 至 128 个字符的应用密码。");
        var data = new byte[Length];
        data[0] = 1;
        data[1] = (byte)minutes;
        data[2] = hello ? (byte)1 : (byte)0;
        RandomNumberGenerator.Fill(data.AsSpan(3, 16));
        Rfc2898DeriveBytes.Pbkdf2(password, data.AsSpan(3, 16), data.AsSpan(19, 32), Iterations, HashAlgorithmName.SHA256);
        RecoveryDigest(recovery, data.AsSpan(51, 32));
        return data;
    }

    private static void RecoveryDigest(string code, Span<byte> result)
    {
        var bytes = Encoding.UTF8.GetBytes(code.Replace("-", "").ToUpperInvariant());
        try { SHA256.HashData(bytes, result); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    public bool Verify(string input)
    {
        if (input.Length is < 8 or > 128) return false;
        Span<byte> candidate = stackalloc byte[32];
        try
        {
            Rfc2898DeriveBytes.Pbkdf2(input, record.AsSpan(3, 16), candidate, Iterations, HashAlgorithmName.SHA256);
            bool password = CryptographicOperations.FixedTimeEquals(candidate, record.AsSpan(19, 32));
            RecoveryDigest(input, candidate);
            return password | CryptographicOperations.FixedTimeEquals(candidate, record.AsSpan(51, 32));
        }
        finally { CryptographicOperations.ZeroMemory(candidate); }
    }
}
