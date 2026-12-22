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
        var minimum = new Size(window.MinWidth, window.MinHeight);
        (Int32Rect Work, DpiScale Dpi)? lastDisplay = null;
        bool pending = false, moving = false;
        window.StateChanged += (_, _) => ScheduleUpdate();
        window.SizeChanged += (_, _) => ScheduleUpdate();
        window.LocationChanged += (_, _) => ScheduleUpdate();
        window.DpiChanged += (_, _) => ScheduleUpdate();
        window.SourceInitialized += (_, _) =>
        {
            if (HwndSource.FromHwnd(new WindowInteropHelper(window).Handle) is { } source)
            {
                source.AddHook(OnMessage);
                if (window.WindowState == WindowState.Normal) FitNormalWindow(source.Handle);
            }
            ScheduleUpdate();
        };

        nint OnMessage(nint hwnd, int message, nint wParam, nint lParam, ref bool handled)
        {
            // 移动任务栏或改变显示设置时，窗口大小可能不变。
            const int WmSettingChange = 0x001A, WmDisplayChange = 0x007E;
            const int WmEnterSizeMove = 0x0231, WmExitSizeMove = 0x0232;
            if (message == WmEnterSizeMove) moving = true;
            if (message == WmExitSizeMove) moving = false;
            if (message is WmSettingChange or WmDisplayChange or WmExitSizeMove) ScheduleUpdate();
            return 0;
        }

        void FitNormalWindow(nint hwnd)
        {
            // 仅启动或显示器工作区、缩放变化后适配一次。同屏内拖动或手动缩放由用户决定。
            if (moving || !TryGetWorkArea(hwnd, out var area)) return;
            var work = area.Bounds;
            var dpi = VisualTreeHelper.GetDpi(window);
            if (lastDisplay is { } previous && previous.Work == work && previous.Dpi.Equals(dpi)) return;
            if (!GetWindowRect(hwnd, out var rect)) return;
            lastDisplay = (work, dpi);

            // WPF 最小尺寸使用 DIP。保留原始约束，移回大屏时可以恢复，不限制最大化。
            var (min, bounds) = FitBounds(minimum, dpi, work, rect.Bounds);
            window.MinWidth = min.Width;
            window.MinHeight = min.Height;
            if (bounds == rect.Bounds) return;
            // 位置和尺寸都用显示器的屏幕坐标，避免混合缩放或负坐标副屏的二次换算。
            const uint NoZOrder = 0x0004, NoActivate = 0x0010;
            SetWindowPos(hwnd, 0, bounds.X, bounds.Y, bounds.Width, bounds.Height, NoZOrder | NoActivate);
        }

        void ScheduleUpdate()
        {
            if (pending || (moving && window.WindowState == WindowState.Normal && content.Margin == normal)) return;
            pending = true;
            // 等待本次状态、DPI 和布局变化全部生效，再一次性更新 WebView2 的视口。
            window.Dispatcher.InvokeAsync(() =>
            {
                pending = false;
                if (PresentationSource.FromVisual(window) is not HwndSource source) return;
                var margin = window.WindowState == WindowState.Maximized ? GetInsets(window, source.Handle) : normal;
                if (content.Margin != margin) content.Margin = margin;
                if (window.WindowState == WindowState.Normal) FitNormalWindow(source.Handle);
            }, DispatcherPriority.Loaded);
        }
    }

    internal static (Size Minimum, Int32Rect Bounds) FitBounds(Size minimum, DpiScale dpi, Int32Rect work, Int32Rect current)
    {
        var min = new Size(Math.Min(minimum.Width, Math.Floor(work.Width / dpi.DpiScaleX)),
            Math.Min(minimum.Height, Math.Floor(work.Height / dpi.DpiScaleY)));
        var width = Math.Min(work.Width, Math.Max(current.Width, (int)Math.Ceiling(min.Width * dpi.DpiScaleX)));
        var height = Math.Min(work.Height, Math.Max(current.Height, (int)Math.Ceiling(min.Height * dpi.DpiScaleY)));
        var x = Math.Clamp(current.X, work.X, work.X + work.Width - width);
        var y = Math.Clamp(current.Y, work.Y, work.Y + work.Height - height);
        return (min, new Int32Rect(x, y, width, height));
    }

    private static bool TryGetWorkArea(nint hwnd, out Rect work)
    {
        const uint MonitorDefaultToNearest = 2;
        var info = new MonitorInfo { Size = Marshal.SizeOf<MonitorInfo>() };
        var found = GetMonitorInfoW(MonitorFromWindow(hwnd, MonitorDefaultToNearest), ref info);
        work = info.Work;
        return found && work.Right > work.Left && work.Bottom > work.Top;
    }

    private static Thickness GetInsets(Window window, nint hwnd)
    {
        if (!TryGetWorkArea(hwnd, out var work)) return default;
        var origin = window.PointToScreen(new Point());
        var end = window.PointToScreen(new Point(window.ActualWidth, window.ActualHeight));
        var dpi = VisualTreeHelper.GetDpi(window);
        return new Thickness(
            Math.Max(0, work.Left - origin.X) / dpi.DpiScaleX,
            Math.Max(0, work.Top - origin.Y) / dpi.DpiScaleY,
            Math.Max(0, end.X - work.Right) / dpi.DpiScaleX,
            Math.Max(0, end.Y - work.Bottom) / dpi.DpiScaleY);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        internal int Left, Top, Right, Bottom;
        internal readonly Int32Rect Bounds => new(Left, Top, Right - Left, Bottom - Top);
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

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(nint hwnd, out Rect rect);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool GetMonitorInfoW(nint monitor, ref MonitorInfo info);
}
