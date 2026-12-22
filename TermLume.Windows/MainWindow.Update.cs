using System.Text.Json;
using System.Windows;
using TermLume.Windows.Platform;
using TermLume.Windows.Views;
using Localization = TermLume.Shared.Services.Localization;

namespace TermLume.Windows;

public partial class MainWindow
{
    private WindowsUpdate? pendingInstall;
    private bool confirmingInstall;

    internal async Task<bool> InstallUpdateAsync(JsonElement request)
    {
        var generation = request.GetProperty("generation").GetInt64();
        var version = request.GetProperty("version").GetString()!;
        var path = request.GetProperty("path").GetString()!;
        var sha256 = request.GetProperty("sha256").GetString()!;
        bool Ready() => !shuttingDown && !exitPromptOpen && !WindowLocked && IsEnabled &&
            pendingInstall is null && controller?.CanInstallUpdate(generation) == true;
        if (confirmingInstall || !Ready()) throw new InvalidOperationException(WindowsUpdate.Failure);
        confirmingInstall = true;
        WindowsUpdate? verified = null;
        try
        {
            verified = await Task.Run(() => WindowsUpdate.Prepare(path, version, sha256));
            CheckIdle();
            if (!Ready()) throw new InvalidOperationException();
            var confirmation = new NoticeDialog(this, Localization.Text("安装更新"),
                Localization.Text("将安装 TermLume {0}。请先保存工作，安装完成后会自动重启。", version),
                confirmText: Localization.Text("退出并安装"));
            if (confirmation.ShowDialog() != true) return false;

            // 模态窗口会处理计时器、锁屏和工作区切换。确认后必须重新检查原账号授权和活动任务。
            CheckIdle();
            if (!Ready() || !controller!.BeginInstallUpdate(generation)) throw new InvalidOperationException();
            pendingInstall = verified;
            verified = null;
            // 先让控制器结束当前请求，关闭时再释放工作区和 WebView。
            _ = Dispatcher.BeginInvoke(Close);
            return true;
        }
        catch (Exception error) { throw new InvalidOperationException(WindowsUpdate.Failure, error); }
        finally { verified?.Dispose(); confirmingInstall = false; }
    }

    private void CancelUpdate()
    {
        if (pendingInstall is null) return;
        controller?.CancelInstallUpdate();
        pendingInstall.Dispose();
        pendingInstall = null;
    }
}
