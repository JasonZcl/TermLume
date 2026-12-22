using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Threading;

namespace TermLume.Windows.Platform;

// Expiry is tied to one clipboard write. Even copying identical text elsewhere invalidates it.
internal sealed class ExpiringClipboard
{
    private const uint UnicodeText = 13; // CF_UNICODETEXT
    private readonly DispatcherTimer timer = new(DispatcherPriority.Input);
    private readonly Window owner;
    private uint sequence;
    private int attempts;

    internal ExpiringClipboard(Window owner)
    {
        this.owner = owner;
        timer.Tick += (_, _) => Clear();
        owner.Closed += (_, _) => Clear(exiting: true);
    }

    internal void Set(string text, int delay)
    {
        if (delay == 0)
        {
            Clipboard.SetText(text);
            timer.Stop();
            sequence = 0;
            return;
        }

        // 先准备好全部格式和内存。剪贴板被占用或准备失败时，保留原内容和原定时器。
        var hwnd = new WindowInteropHelper(owner).Handle;
        var history = RegisterClipboardFormatW("CanIncludeInClipboardHistory");
        var cloud = RegisterClipboardFormatW("CanUploadToCloudClipboard");
        if (hwnd == 0 || history == 0 || cloud == 0 || delay is < 1 or > 120 || text.Contains('\0')) throw new ExternalException();
        using var noHistory = new ClipboardData();
        using var noCloud = new ClipboardData();
        using var content = new ClipboardData(text);
        if (!OpenClipboard(hwnd)) throw new ExternalException();
        try
        {
            if (!EmptyClipboard()) throw new ExternalException();
            timer.Stop();
            sequence = 0;
            // 先写两个值为零的 DWORD，再提交文本。在同一次独占期间记录序列号，
            // 避免写入成功后还要重新打开、读取或反序列化剪贴板才能启动清理。
            noHistory.Publish(history);
            noCloud.Publish(cloud);
            content.Publish(UnicodeText);
            sequence = GetClipboardSequenceNumber();
            if (sequence == 0)
            {
                EmptyClipboard();
                throw new ExternalException();
            }
            attempts = 0;
            timer.Interval = TimeSpan.FromSeconds(delay);
            timer.Start();
        }
        finally { CloseClipboard(); }
    }

    private void Clear(bool exiting = false)
    {
        timer.Stop();
        if (sequence == 0) return;
        // Recheck while holding the clipboard, so another application cannot write in between.
        if (OpenClipboard(0))
        {
            try
            {
                if (GetClipboardSequenceNumber() != sequence || EmptyClipboard()) sequence = 0;
            }
            finally { CloseClipboard(); }
        }
        if (sequence == 0 || exiting) return;
        // 剪贴板管理器可能长时间占用。继续低频重试，直至清理成功或内容被替换。
        timer.Interval = TimeSpan.FromMilliseconds(attempts < 10 ? 200 : 2000);
        if (attempts < 10) attempts++;
        timer.Start();
    }

    // Win32 takes ownership of each GMEM_MOVEABLE block only after SetClipboardData succeeds.
    private sealed class ClipboardData : IDisposable
    {
        private nint handle;

        internal ClipboardData(string? text = null)
        {
            const uint movableZeroed = 0x0002 | 0x0040;
            var bytes = text is null ? sizeof(uint) : checked((text.Length + 1) * sizeof(char));
            handle = GlobalAlloc(movableZeroed, (nuint)bytes);
            if (handle == 0) throw new ExternalException();
            if (text is null) return;
            try
            {
                var destination = GlobalLock(handle);
                if (destination == 0) throw new ExternalException();
                try
                {
                    var chars = text.ToCharArray();
                    try { Marshal.Copy(chars, 0, destination, chars.Length); }
                    finally { Array.Clear(chars); }
                }
                finally { GlobalUnlock(handle); }
            }
            catch { Dispose(); throw; }
        }

        internal void Publish(uint format)
        {
            if (SetClipboardData(format, handle) == 0) throw new ExternalException();
            handle = 0;
        }

        public void Dispose()
        {
            if (handle != 0) GlobalFree(handle);
            handle = 0;
        }
    }

    [DllImport("kernel32.dll")] private static extern nint GlobalAlloc(uint flags, nuint bytes);
    [DllImport("kernel32.dll")] private static extern nint GlobalLock(nint handle);
    [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(nint handle);
    [DllImport("kernel32.dll")] private static extern nint GlobalFree(nint handle);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint RegisterClipboardFormatW(string format);
    [DllImport("user32.dll")] private static extern nint SetClipboardData(uint format, nint handle);
    [DllImport("user32.dll")] private static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] private static extern bool OpenClipboard(nint window);
    [DllImport("user32.dll")] private static extern bool EmptyClipboard();
    [DllImport("user32.dll")] private static extern bool CloseClipboard();
}
