using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Threading;
using Microsoft.Win32;
using TermLume.Shared.Services;
using Localization = TermLume.Shared.Services.Localization;
using TermLume.Windows.Views;

namespace TermLume.Windows;

public partial class MainWindow
{
    private readonly WorkspaceLockStore lockStore = new(WorkspaceStore.DataDirectory);
    private readonly DispatcherTimer idleTimer = new(DispatcherPriority.Input) { Interval = TimeSpan.FromSeconds(1) };
    private WorkspaceLockPolicy? lockPolicy;
    private WindowLockView? lockView;
    private long lastInput, retryAfter;
    private uint lastObserved;
    private int failedUnlocks;
    internal bool WindowLocked => lockView is not null;

    private void StartWindowLock(object sender, RoutedEventArgs args)
    {
        Loaded -= StartWindowLock;
        // 在创建控制器、尝试恢复上次 IAM 身份和读取工作区之前检查本机锁。
        try { lockPolicy = lockStore.Load(); }
        catch (Exception e) when (e is IOException or InvalidDataException)
        {
            ShowStartupFailure(Localization.Text("无法读取本机锁定设置，请检查 Windows 凭据管理器后重试。"));
            return;
        }
        idleTimer.Tick += (_, _) => CheckIdle();
        Activated += (_, _) => CheckIdle();
        SystemEvents.SessionSwitch += SessionSwitched;
        SystemEvents.PowerModeChanged += PowerChanged;
        Closed += (_, _) =>
        {
            idleTimer.Stop();
            SystemEvents.SessionSwitch -= SessionSwitched;
            SystemEvents.PowerModeChanged -= PowerChanged;
            lockView?.Retire();
        };
        if (lockPolicy is null) InitializeAsync();
        else ShowLock(false);
    }

    private object ControlLock(JsonElement payload)
    {
        if (payload.ValueKind != JsonValueKind.Object || payload.EnumerateObject().Count() != 1 ||
            !payload.TryGetProperty("action", out var action)) throw new InvalidDataException("操作参数无效。");
        switch (action.GetString())
        {
            case "status": break;
            case "configure" when controller?.HasOpenWorkspace == true: ShowLock(true); break;
            case "lock" when lockPolicy is not null: ShowLock(false); break;
            default: throw new InvalidOperationException("操作参数无效。");
        }
        return new { minutes = lockPolicy?.Minutes ?? 0, hello = lockPolicy?.Hello == true };
    }

    private void SessionSwitched(object sender, SessionSwitchEventArgs args)
    {
        if (args.Reason is SessionSwitchReason.SessionLock or SessionSwitchReason.RemoteDisconnect or SessionSwitchReason.ConsoleDisconnect)
            Dispatcher.InvokeAsync(() => ShowLock(false), DispatcherPriority.Send);
    }

    private void PowerChanged(object sender, PowerModeChangedEventArgs args)
    {
        if (args.Mode is PowerModes.Suspend or PowerModes.Resume)
            Dispatcher.InvokeAsync(() => ShowLock(false), DispatcherPriority.Send);
    }

    private void CheckIdle()
    {
        if (shuttingDown || !idleTimer.IsEnabled || lockView is { Configuring: false }) return;
        var now = Environment.TickCount64;
        // WebView2 是独立 HWND。只记录 TermLume 前台时的系统输入，SSH 输出和 Web 消息不能续期。
        if (now - lastInput >= (lockPolicy?.Minutes ?? 5) * 60_000L)
        {
            ShowLock(false);
            return;
        }
        var input = new LastInputInfo { Size = (uint)Marshal.SizeOf<LastInputInfo>() };
        if (!GetLastInputInfo(ref input) || input.Timestamp == lastObserved) return;
        lastObserved = input.Timestamp;
        var active = GetForegroundWindow();
        const uint GaRootOwner = 3;
        if (active != 0 && GetAncestor(active, GaRootOwner) == new WindowInteropHelper(this).Handle)
            lastInput = now;
    }

    private void ShowLock(bool configure)
    {
        // 系统锁屏、会话断开及休眠会开始新的验证。即使已显示应用锁，也要清掉
        // 之前输入的密码并让旧视图的 Windows Hello 回调失效。
        if (shuttingDown || (configure && lockView is not null)) return;
        if (!configure && lockPolicy is null)
        {
            if (lockView is not null) DismissLock(lockView, null);
            return;
        }
        if (lockView is not null)
        {
            lockView.Retire();
            WindowContent.Children.Remove(lockView);
        }
        lockView = new WindowLockView(this, lockStore, lockPolicy, configure);
        if (!configure) idleTimer.Stop();
        else
        {
            lastInput = Environment.TickCount64;
            idleTimer.Start();
        }
        Browser.IsEnabled = false;
        Browser.Visibility = Visibility.Hidden;
        WindowContent.Children.Add(lockView);
        foreach (Window dialog in OwnedWindows.Cast<Window>().ToArray())
            if (dialog.IsVisible && dialog is CredentialDialog or NoticeDialog or ExitDialog) dialog.Close();

        // 取消挂在本窗口下的原生文件选择器。只允许当前进程自己的对话框。
        nint hwnd = new WindowInteropHelper(this).Handle;
        nint popup = GetLastActivePopup(hwnd);
        if (popup != 0 && popup != hwnd && GetWindowThreadProcessId(popup, out var process) != 0 && process == Environment.ProcessId)
            PostMessageW(popup, 0x0010 /* WM_CLOSE */, 0, 0);
    }

    internal bool VerifyUnlockPassword(string input)
    {
        if (lockPolicy is null || Environment.TickCount64 < retryAfter) return false;
        if (lockPolicy.Verify(input)) { failedUnlocks = 0; return true; }
        if (++failedUnlocks >= 5)
        {
            retryAfter = Environment.TickCount64 + 30_000;
            failedUnlocks = 0;
        }
        return false;
    }

    internal bool CanChangeLock(WindowLockView view)
    {
        if (shuttingDown || !view.Configuring || !ReferenceEquals(view, lockView)) return false;
        // 配置期间，IAM 可能撤销授权。写入或移除本机锁时再次确认工作区仍可用。
        if (controller?.HasOpenWorkspace == true) return true;
        ShowLock(false);
        return false;
    }

    internal void DismissLock(WindowLockView view, WorkspaceLockPolicy? policy)
    {
        if (shuttingDown || !ReferenceEquals(view, lockView)) return;
        view.Retire();
        WindowContent.Children.Remove(view);
        lockView = null;
        lockPolicy = policy;
        lastInput = Environment.TickCount64;
        if (policy is null) idleTimer.Stop();
        else idleTimer.Start();
        Browser.Visibility = Visibility.Visible;
        Browser.IsEnabled = true;
        if (controller is null) InitializeAsync();
        else
        {
            Post(new { type = "windowLockChanged", minutes = policy?.Minutes ?? 0, hello = policy?.Hello == true });
            Browser.Focus();
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct LastInputInfo { internal uint Size, Timestamp; }
    [DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref LastInputInfo input);
    [DllImport("user32.dll")] private static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] private static extern nint GetAncestor(nint hwnd, uint flags);
    [DllImport("user32.dll")] private static extern nint GetLastActivePopup(nint hwnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(nint hwnd, out uint processId);
    [DllImport("user32.dll", ExactSpelling = true)] private static extern bool PostMessageW(nint hwnd, uint msg, nint wParam, nint lParam);
}
