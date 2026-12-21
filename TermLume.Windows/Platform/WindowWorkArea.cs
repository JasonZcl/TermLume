using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;

namespace TermLume.Windows.Platform;

internal static class WindowWorkArea
{
    // WindowChrome 最大化时，系统可能将缩放边框放到工作区以外。WebView2 仍按整个
    // 客户区布局，因此要扣除每一边实际被裁掉的部分，包括非主屏和任务栏占用的空间。
    internal static void Attach(Window window, FrameworkElement content)
    {
        var normal = content.Margin;
        bool pending = false;
        window.StateChanged += (_, _) => ScheduleUpdate();
        window.SizeChanged += (_, _) => ScheduleUpdate();
        window.LocationChanged += (_, _) => ScheduleUpdate();
        window.DpiChanged += (_, _) => ScheduleUpdate();
        window.SourceInitialized += (_, _) =>
        {
            if (PresentationSource.FromVisual(window) is HwndSource source)
                source.AddHook(OnMessage);
            ScheduleUpdate();
        };

        nint OnMessage(nint hwnd, int message, nint wParam, nint lParam, ref bool handled)
        {
            // 移动任务栏或改变显示设置时，窗口大小可能不变。
            const int WmSettingChange = 0x001A, WmDisplayChange = 0x007E;
            if (message is WmSettingChange or WmDisplayChange) ScheduleUpdate();
            return 0;
        }

        void ScheduleUpdate()
        {
            if (pending || (window.WindowState != WindowState.Maximized && content.Margin == normal)) return;
            pending = true;
            // 等待本次状态、DPI 和布局变化全部生效，再一次性更新 WebView2 的视口。
            window.Dispatcher.InvokeAsync(() =>
            {
                pending = false;
                if (PresentationSource.FromVisual(window) is not HwndSource source) return;
                var margin = window.WindowState == WindowState.Maximized ? GetInsets(window, source.Handle) : normal;
                if (content.Margin != margin) content.Margin = margin;
            }, DispatcherPriority.Loaded);
        }
    }

    private static Thickness GetInsets(Window window, nint hwnd)
    {
        const uint MonitorDefaultToNearest = 2;
        var info = new MonitorInfo { Size = Marshal.SizeOf<MonitorInfo>() };
        if (!GetMonitorInfoW(MonitorFromWindow(hwnd, MonitorDefaultToNearest), ref info)) return default;
        var origin = window.PointToScreen(new Point());
        var end = window.PointToScreen(new Point(window.ActualWidth, window.ActualHeight));
        var dpi = VisualTreeHelper.GetDpi(window);
        return new Thickness(
            Math.Max(0, info.Work.Left - origin.X) / dpi.DpiScaleX,
            Math.Max(0, info.Work.Top - origin.Y) / dpi.DpiScaleY,
            Math.Max(0, end.X - info.Work.Right) / dpi.DpiScaleX,
            Math.Max(0, end.Y - info.Work.Bottom) / dpi.DpiScaleY);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        internal int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo
    {
        internal int Size;
        internal Rect Monitor, Work;
        internal uint Flags;
    }

    [DllImport("user32.dll")]
    private static extern nint MonitorFromWindow(nint hwnd, uint flags);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool GetMonitorInfoW(nint monitor, ref MonitorInfo info);
}
