using System.Threading;
using System.Windows;
using TermLume.Shared.Services;
using TermLume.Windows.Platform;
using TermLume.Windows.Views;
using Localization = TermLume.Shared.Services.Localization;

namespace TermLume.Windows;

public partial class App : Application
{
    private Mutex? instanceMutex;
    private bool ownsMutex;
    internal WindowsUpdate? InstallOnExit { get; set; }

    protected override void OnStartup(StartupEventArgs args)
    {
        // 工作区尚未加载时，启动失败和重复启动也应使用本机选择的语言。
        Localization.Language = Localization.LoadLanguage(WorkspaceStore.DataDirectory);
        var restarting = args.Args.Contains("/TERMLUMERESTART", StringComparer.OrdinalIgnoreCase);
        if (WindowsUpdate.SetupRunning(restarting))
        {
            MessageBox.Show(Localization.Text("TermLume 正在安装，请在安装完成后重新打开。"), "TermLume",
                MessageBoxButton.OK, MessageBoxImage.Information);
            Shutdown();
            return;
        }
        // 此名称须与安装器 AppMutex 保持一致，让安装 / 卸载流程识别正在运行的实例。
        instanceMutex = new Mutex(true, "Local\\TermLume.Workspace", out ownsMutex);
        if (!ownsMutex)
        {
            new NoticeDialog(null, "TermLume", Localization.Text("TermLume 已在运行，请切换到现有窗口。")).ShowDialog();
            Shutdown();
            return;
        }
        if (WindowsUpdate.Interrupted())
            MessageBox.Show(Localization.Text(WindowsUpdate.Failure), "TermLume", MessageBoxButton.OK, MessageBoxImage.Warning);
        base.OnStartup(args);
    }

    protected override void OnExit(ExitEventArgs args)
    {
        // 未取得所有权的第二个实例只能释放句柄，不能释放其他实例持有的互斥量。
        if (ownsMutex) instanceMutex?.ReleaseMutex();
        instanceMutex?.Dispose();
        if (InstallOnExit is { } update)
        {
            try { update.Start(); }
            catch (Exception)
            {
                MessageBox.Show(Localization.Text(WindowsUpdate.Failure), "TermLume", MessageBoxButton.OK, MessageBoxImage.Warning);
            }
            finally { update.Dispose(); }
        }
        base.OnExit(args);
    }
}
