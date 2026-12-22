using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace TermLume.Shared.Services;

// 发布者指纹仅来自构建时写入的程序集元数据，不能由设置、网页或 GitHub 响应指定。
public static class UpdatePackageTrust
{
    internal static string? Metadata(string name) => typeof(UpdatePackageTrust).Assembly
        .GetCustomAttributes<AssemblyMetadataAttribute>().FirstOrDefault(a => a.Key == name)?.Value;
    private static readonly string? Signer = Metadata("TermLumeUpdateSignerSha256");
    public static bool Enabled => OperatingSystem.IsWindows() && Signer is { Length: 64 } && Signer.All(Uri.IsHexDigit);

    public static string InstallerPath(string dataDirectory, string version)
    {
        if (UpdateVersion.ParseTag(version)?.ToString() != version || string.IsNullOrEmpty(version))
            throw new InvalidDataException();
        return Path.Combine(dataDirectory, "updates", $"TermLume-{version}-win-x64-Setup.exe");
    }

    public static bool Verify(string path)
    {
        if (!Enabled) return false;
        try
        {
            if (!VerifyPublisher(path, Signer!)) return false;
            // 即使旧安装器有同一发布者的有效签名，也不能用它替换新版。
            var info = FileVersionInfo.GetVersionInfo(path);
            return info.ProductName?.TrimEnd(' ') == "TermLume" && info.ProductVersion?.TrimEnd(' ') is { } version &&
                Path.GetFileName(path) == Path.GetFileName(InstallerPath(".", version));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException
            or System.ComponentModel.Win32Exception or CryptographicException or EntryPointNotFoundException or DllNotFoundException)
        { return false; }
    }

    // 直接从 WinVerifyTrust 校验成功的签名链读取叶证书，不能从另一个未校验的签名取指纹。
    internal static bool VerifyPublisher(string path, string pin)
    {
        if (!OperatingSystem.IsWindows()) return false;
        var action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
        var file = new TrustFile { Size = (uint)Marshal.SizeOf<TrustFile>(), Path = Marshal.StringToHGlobalUni(path) };
        var data = new TrustData
        {
            Size = (uint)Marshal.SizeOf<TrustData>(), Ui = 2, Revocation = 1, Choice = 1, Action = 1,
            Flags = 0x80, // WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT
            File = Marshal.AllocHGlobal(Marshal.SizeOf<TrustFile>())
        };
        try
        {
            Marshal.StructureToPtr(file, data.File, false);
            if (WinVerifyTrust(-1, ref action, ref data) != 0 || data.State == 0) return false;
            var provider = WTHelperProvDataFromStateData(data.State);
            var signer = provider == 0 ? 0 : WTHelperGetProvSignerFromChain(provider, 0, false, 0);
            var leaf = signer == 0 ? 0 : WTHelperGetProvCertFromChain(signer, 0);
            if (leaf == 0) return false;
            var context = Marshal.PtrToStructure<ProviderCertificate>(leaf).Context;
            if (context == 0) return false;
            var certificate = Marshal.PtrToStructure<CertContext>(context);
            if (certificate.Encoded == 0 || certificate.Length is <= 0 or > 1048576) return false;
            var bytes = new byte[certificate.Length];
            Marshal.Copy(certificate.Encoded, bytes, 0, bytes.Length);
            return Convert.ToHexString(SHA256.HashData(bytes)).Equals(pin, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            if (data.State != 0)
            {
                data.Action = 2; // WTD_STATEACTION_CLOSE
                WinVerifyTrust(-1, ref action, ref data);
            }
            Marshal.FreeHGlobal(data.File);
            Marshal.FreeHGlobal(file.Path);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TrustFile { public uint Size; public nint Path, Handle, Subject; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TrustData
    {
        public uint Size;
        public nint Policy, Sip;
        public uint Ui, Revocation, Choice;
        public nint File;
        public uint Action;
        public nint State, Url;
        public uint Flags, UiContext;
        public nint SignatureSettings;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProviderCertificate { public uint Size; public nint Context; }
    [StructLayout(LayoutKind.Sequential)]
    private struct CertContext { public uint Encoding; public nint Encoded; public int Length; }

    [DllImport("wintrust.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int WinVerifyTrust(nint window, ref Guid action, ref TrustData data);
    [DllImport("wintrust.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern nint WTHelperProvDataFromStateData(nint state);
    [DllImport("wintrust.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern nint WTHelperGetProvSignerFromChain(nint provider, uint index, bool counter, uint counterIndex);
    [DllImport("wintrust.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern nint WTHelperGetProvCertFromChain(nint signer, uint index);
}
