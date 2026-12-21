using System.Threading;
using System.Windows;
using TermLume.Shared.Services;
using TermLume.Windows.Views;
using Localization = TermLume.Shared.Services.Localization;

namespace TermLume.Windows;

public partial class App : Application
{
    private Mutex? instanceMutex;
    private bool ownsMutex;

    protected override void OnStartup(StartupEventArgs args)
    {
        // 工作区尚未加载时，启动失败和重复启动也应使用本机选择的语言。
        Localization.Language = Localization.LoadLanguage(WorkspaceStore.DataDirectory);
        // 此名称须与安装器 AppMutex 保持一致，让安装 / 卸载流程识别正在运行的实例。
        instanceMutex = new Mutex(true, "Local\\TermLume.Workspace", out ownsMutex);
        if (!ownsMutex)
        {
            new NoticeDialog(null, "TermLume", Localization.Text("TermLume 已在运行，请切换到现有窗口。")).ShowDialog();
            Shutdown();
            return;
        }
        base.OnStartup(args);
    }

    protected override void OnExit(ExitEventArgs args)
    {
        // 未取得所有权的第二个实例只能释放句柄，不能释放其他实例持有的互斥量。
        if (ownsMutex) instanceMutex?.ReleaseMutex();
        instanceMutex?.Dispose();
        base.OnExit(args);
    }
}
