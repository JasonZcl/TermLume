using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using Microsoft.Win32;
using TermLume.Shared.Services;

namespace TermLume.Windows.Platform;

// 只接收控制器传来的目标版本和摘要。文件名、安装位置、重启程序和启动参数不能由网页或发布说明指定。
internal sealed class WindowsUpdate : IDisposable
{
    internal const string Failure = "更新未完成。请在「设置 → 关于」中重试，或从 GitHub 下载安装包。";
    private const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\{C85D02AE-4D4E-4EAB-89D3-4FCF1E1BC2B3}_is1";
    private const string SetupMutex = @"Local\TermLume.Setup";
    private readonly FileStream installer;
    private static string Marker => Path.Combine(WorkspaceStore.DataDirectory, "updates", "installation.pending");

    private WindowsUpdate(FileStream stream) => installer = stream;

    private static void RequireOrdinaryPath(string path)
    {
        for (string? current = path; current is not null; current = Path.GetDirectoryName(current))
            if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException();
    }

    private static void RequireInstalledCopy()
    {
        using var registration = Registry.CurrentUser.OpenSubKey(UninstallKey);
        if (registration?.GetValue("InstallLocation") is not string location ||
            !Path.IsPathFullyQualified(location) ||
            !string.Equals(Path.GetFullPath(Path.Combine(location, "TermLume.exe")), Environment.ProcessPath,
                StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException();
        RequireOrdinaryPath(Environment.ProcessPath!);
    }

    internal static WindowsUpdate Prepare(string path, string version, string sha256)
    {
        RequireInstalledCopy();
        if (!DesktopUpdates.IsUpdateTag(version) || version.StartsWith('v') ||
            !string.Equals(path, UpdatePackageTrust.InstallerPath(WorkspaceStore.DataDirectory, version), StringComparison.Ordinal) ||
            sha256.Length != 64 || !sha256.All(char.IsAsciiHexDigit))
            throw new InvalidDataException();

        RequireOrdinaryPath(path);
        var stream = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        try
        {
            // 同一只读共享句柄持有到 CreateProcess 返回。不能在确认窗口与启动之间替换已验签文件。
            if (!Convert.ToHexString(SHA256.HashData(stream)).Equals(sha256, StringComparison.OrdinalIgnoreCase) ||
                !UpdatePackageTrust.Verify(path))
                throw new InvalidDataException();
            return new WindowsUpdate(stream);
        }
        catch { stream.Dispose(); throw; }
    }

    // 仅在关闭工作区成功、释放本进程互斥锁后调用。安装器会在成功时移除标记并重开应用。
    internal void Start()
    {
        RequireInstalledCopy();
        RequireOrdinaryPath(installer.Name);
        var start = new ProcessStartInfo(installer.Name)
        {
            UseShellExecute = false,
            WorkingDirectory = Environment.SystemDirectory
        };
        start.ArgumentList.Add("/TERMLUMEUPDATE=1");
        start.ArgumentList.Add("/SILENT");
        start.ArgumentList.Add("/SUPPRESSMSGBOXES");
        start.ArgumentList.Add("/NORESTART");
        start.ArgumentList.Add("/SP-");
        start.ArgumentList.Add(Localization.Language == "en" ? "/LANG=english" : "/LANG=chinesesimplified");
        start.ArgumentList.Add("/DIR=" + Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory));
        using (File.Open(Marker, FileMode.CreateNew, FileAccess.Write, FileShare.None)) { }
        try
        {
            using var process = Process.Start(start) ?? throw new IOException();
        }
        catch
        {
            File.Delete(Marker);
            throw;
        }
    }

    // 安装器在最后一步启动客户端，此后可能还要清理大量临时文件。普通启动不需要等待这么久。
    internal static bool SetupRunning(bool restarting)
    {
        var timeout = TimeSpan.FromSeconds(restarting ? 30 : 2);
        var elapsed = Stopwatch.StartNew();
        while (Mutex.TryOpenExisting(SetupMutex, out var setup))
        {
            setup.Dispose();
            if (elapsed.Elapsed >= timeout) return true;
            Thread.Sleep(100);
        }
        return false;
    }

    internal static bool Interrupted()
    {
        // 安装中断只提示重试，绝不从标记读取路径、参数或重放安装命令。
        if (!File.Exists(Marker)) return false;
        try
        {
            RequireOrdinaryPath(Marker);
            File.Delete(Marker);
            return true;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidDataException) { return true; }
    }

    public void Dispose() => installer.Dispose();
}
