namespace TermLume.Shared.Services;

internal static partial class NativeCredentialStore
{
    internal static byte[]? Read(string target) => OperatingSystem.IsWindows() ? WindowsRead(target) :
        OperatingSystem.IsMacOS() ? MacRead(target) : throw new PlatformNotSupportedException("当前系统不支持安全保存登录会话。");
    internal static void Write(string target, byte[] bytes)
    {
        if (OperatingSystem.IsWindows()) WindowsWrite(target, bytes);
        else if (OperatingSystem.IsMacOS()) MacWrite(target, bytes);
        else throw new PlatformNotSupportedException("当前系统不支持安全保存登录会话。");
    }
    internal static void Delete(string target)
    {
        if (OperatingSystem.IsWindows()) WindowsDelete(target);
        else if (OperatingSystem.IsMacOS()) MacDelete(target);
        else throw new PlatformNotSupportedException("当前系统不支持安全保存登录会话。");
    }
}
