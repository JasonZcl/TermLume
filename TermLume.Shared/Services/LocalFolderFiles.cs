using System.Runtime.InteropServices;

namespace TermLume.Shared.Services;

// Unix 的 FileInfo 也可能表示 FIFO、设备或套接字。打开 FIFO 会阻塞到另一端接入，
// 所以目录上传在预检和读取前只查询类型，不用试读来判断。
internal static class LocalFolderFiles
{
    // Darwin attrlist，指定 ATTR_CMN_OBJTYPE 后返回总长度和 fsobj_type_t。
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct MacQuery
    {
        [FieldOffset(0)] public ushort BitmapCount;
        [FieldOffset(4)] public uint Common;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MacInfo
    {
        public uint Length;
        public uint Type;
    }

    [DllImport("/usr/lib/libSystem.B.dylib", EntryPoint = "getattrlist")]
    private static extern int MacAttributes([MarshalAs(UnmanagedType.LPUTF8Str)] string path, in MacQuery query,
        out MacInfo result, nuint length, nuint options);

    // Linux UAPI struct statx，固定大小，仅读取 stx_mask 和 stx_mode。
    [StructLayout(LayoutKind.Explicit, Size = 256)]
    private struct LinuxInfo
    {
        [FieldOffset(0)] public uint Mask;
        [FieldOffset(28)] public ushort Mode;
    }

    [DllImport("libc", EntryPoint = "statx")]
    private static extern int LinuxAttributes(int directory, [MarshalAs(UnmanagedType.LPUTF8Str)] string path,
        int flags, uint mask, out LinuxInfo result);

    internal static bool IsRegular(string path)
    {
        if (OperatingSystem.IsMacOS())
        {
            const uint objectType = 8, regular = 1;
            const nuint noFollow = 1;
            var query = new MacQuery { BitmapCount = 5, Common = objectType };
            return MacAttributes(path, query, out var info, 8, noFollow) == 0 && info.Length == 8 && info.Type == regular;
        }
        if (OperatingSystem.IsLinux())
        {
            const int workingDirectory = -100, noFollow = 0x100;
            const uint type = 1;
            return LinuxAttributes(workingDirectory, path, noFollow, type, out var info) == 0 &&
                (info.Mask & type) != 0 && (info.Mode & 0xf000) == 0x8000;
        }
        // Windows 的设备和重解析点由本地浏览器及目录预检拦截。
        return OperatingSystem.IsWindows();
    }
}
