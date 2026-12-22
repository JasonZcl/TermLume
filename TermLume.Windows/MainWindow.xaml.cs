using System.ComponentModel;
using System.IO;
using System.Text.Json;
using System.Windows;
using Microsoft.Web.WebView2.Core;
using TermLume.Shared.Application;
using TermLume.Windows.Platform;
using TermLume.Shared.Services;
using TermLume.Windows.Views;
using Localization = TermLume.Shared.Services.Localization;

namespace TermLume.Windows;

public partial class MainWindow : Window
{
    private const string AppOrigin = "https://termlume.local";
    private WorkspaceController? controller;
    private bool shuttingDown;
    private bool exitPromptOpen;
    private bool closeApproved;
    private string windowLanguage = Localization.Language;
    private ResourceDictionary? lightTheme;

    public MainWindow()
    {
        InitializeComponent();
        WindowWorkArea.Attach(this, WindowContent);
        Loaded += StartWindowLock;
        Closing += OnClosing;
        StartupClose.Click += (_, _) => Close();
        StateChanged += (_, _) => Post(new { type = "windowState", maximized = WindowState == WindowState.Maximized });
    }

    private async void InitializeAsync()
    {
        var startupLanguage = Localization.Language;
        try
        {
            controller = new WorkspaceController(WorkspaceStore.DataDirectory,
                new WindowsWorkspaceHost(this, Post), new WindowsWorkspaceDispatcher(Dispatcher));
            RefreshLanguage();
            var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(WorkspaceStore.DataDirectory, "WebView2"));
            if (shuttingDown) return;
            await Browser.EnsureCoreWebView2Async(environment);
            if (shuttingDown) return;
            var core = Browser.CoreWebView2;
            // 虚拟域名仅映射安装目录内的界面资源；后续导航、弹窗、权限和浏览器下载均受限制。
            core.SetVirtualHostNameToFolderMapping("termlume.local", Path.Combine(AppContext.BaseDirectory, "Web"), CoreWebView2HostResourceAccessKind.DenyCors);
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsBuiltInErrorPageEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.IsNonClientRegionSupportEnabled = true;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.NavigationStarting += (_, navigation) => navigation.Cancel = navigation.Uri != AppOrigin + "/index.html";
            core.NewWindowRequested += (_, request) => request.Handled = true;
            core.PermissionRequested += (_, request) => request.State = CoreWebView2PermissionState.Deny;
            core.DownloadStarting += (_, download) => download.Cancel = true;
            core.WebMessageReceived += OnMessage;
            core.NavigationCompleted += (_, navigation) =>
            {
                if (shuttingDown || StartupMessage.Visibility == Visibility.Collapsed) return;
                if (navigation.IsSuccess && navigation.HttpStatusCode < 400)
                {
                    StartupMessage.Visibility = Visibility.Collapsed;
                    StartupClose.Visibility = Visibility.Collapsed;
                }
                else ShowStartupFailure(Localization.Text("无法加载工作区界面。请重启 TermLume，如果问题仍然存在，请重新安装。"));
            };
            Browser.Source = new Uri(AppOrigin + "/index.html");
        }
        catch (Exception exception)
        {
            if (shuttingDown) return;
            if (controller is null) Localization.Language = startupLanguage;
            ShowStartupFailure(controller is null
                ? Localization.Text("启动失败：") + Localization.Text(UserMessages.From(exception, "startup"))
                : Localization.Text("无法启动工作区界面。请检查 WebView2 Runtime 是否已安装，并确认本机数据目录可写。"));
        }
    }

    private void ShowStartupFailure(string message)
    {
        // WebView2 的原生窗口会遮挡 WPF 控件，包括系统错误页加载失败的情况。
        Browser.Visibility = Visibility.Collapsed;
        StartupMessage.Text = message;
        StartupMessage.Visibility = StartupClose.Visibility = Visibility.Visible;
    }

    private void RefreshLanguage()
    {
        if (windowLanguage == Localization.Language) return;
        windowLanguage = Localization.Language;
        Title = Localization.Text("TermLume · SSH 工作空间");
        StartupMessage.Text = Localization.Text("正在准备你的工作空间…");
        StartupClose.Content = Localization.Text("关闭");
    }

    private async void OnMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (args.Source != AppOrigin + "/index.html" || shuttingDown || pendingInstall is not null || controller is null) return;
        string? requestId = null;
        try
        {
            if (args.WebMessageAsJson.Length > 2 * 1024 * 1024) throw new InvalidDataException("请求数据过大。");
            using var document = JsonDocument.Parse(args.WebMessageAsJson, new JsonDocumentOptions { MaxDepth = 32 });
            var request = document.RootElement;
            requestId = request.GetProperty("id").GetString();
            if (string.IsNullOrEmpty(requestId) || requestId.Length > 100) throw new InvalidDataException("请求标识无效。");
            var operation = request.GetProperty("op").GetString();
            var payload = request.GetProperty("payload");
            CheckIdle();
            // 仅允许输出流确认，防止锁定中远端持续输出导致接收缓冲区堆积。
            if (WindowLocked && operation != "ack") throw new InvalidOperationException("请先解锁工作空间。");
            if (operation == "windowLock")
            {
                var result = ControlLock(payload);
                Post(new { type = "reply", id = requestId, ok = true, result });
                return;
            }
            if (operation == "window")
            {
                var result = ControlWindow(payload);
                Post(new { type = "reply", id = requestId, ok = true, result });
                return;
            }
            if (operation is "status" or "shutdown") throw new InvalidOperationException("未知操作。");
            var paths = operation == "sftpDropUpload" ? GetDroppedPaths(args.AdditionalObjects) : null;
            await controller.HandleAsync(request, paths);
            RefreshLanguage();
        }
        catch (Exception exception)
        {
            // 与工作区控制器保持一致，由网页按显示时的语言翻译安全的消息键。
            Post(new { type = "reply", id = requestId, ok = false, error = UserMessages.From(exception) });
        }
    }

    private static string[] GetDroppedPaths(IReadOnlyList<object> additionalObjects) => additionalObjects.Select(item =>
        item is CoreWebView2File file ? file.Path : throw new InvalidDataException("只能拖入资源管理器中的普通文件。")).ToArray();

    private object ControlWindow(JsonElement payload)
    {
        switch (payload.GetProperty("action").GetString())
        {
            case "theme":
                if (payload.EnumerateObject().Count() != 2 || !payload.TryGetProperty("light", out var light) ||
                    light.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw new InvalidDataException("操作参数无效。");
                ApplyNativeTheme(light.GetBoolean());
                break;
            case "minimize": SystemCommands.MinimizeWindow(this); break;
            case "maximize":
                if (WindowState == WindowState.Maximized) SystemCommands.RestoreWindow(this);
                else SystemCommands.MaximizeWindow(this);
                break;
            case "close": Dispatcher.BeginInvoke(Close); break;
            case "state": break;
            default: throw new InvalidOperationException("未知窗口操作。");
        }
        return new { maximized = WindowState == WindowState.Maximized };
    }

    // 网页负责解析本机主题和系统变化。这里只切换内置资源，不读取或保存第二份偏好。
    private void ApplyNativeTheme(bool light)
    {
        var dictionaries = Application.Current.Resources.MergedDictionaries;
        if (light && lightTheme is null)
        {
            lightTheme = new ResourceDictionary { Source = new Uri("Views/NativeLight.xaml", UriKind.Relative) };
            dictionaries.Add(lightTheme);
        }
        else if (!light && lightTheme is not null)
        {
            dictionaries.Remove(lightTheme);
            lightTheme = null;
        }
        else return;

        if (TryFindResource("Native.Window") is System.Windows.Media.SolidColorBrush brush)
            Browser.DefaultBackgroundColor = System.Drawing.Color.FromArgb(brush.Color.R, brush.Color.G, brush.Color.B);
    }

    private void Post(object message)
    {
        if (shuttingDown || Browser.CoreWebView2 is null) return;
        RefreshLanguage();
        Browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(message, WorkspaceStore.JsonOptions));
    }

    private async void OnClosing(object? sender, CancelEventArgs args)
    {
        if (closeApproved) return;
        args.Cancel = true;
        if (exitPromptOpen || shuttingDown) return;
        exitPromptOpen = true;
        try
        {
            var status = controller?.Status;
            if (pendingInstall is not null && (WindowLocked || controller?.HasOpenWorkspace != true ||
                status is not { Ssh: 0, Sftp: 0, Transfers: 0 }))
            {
                CancelUpdate();
                return;
            }
            if (status is not null && (status.Ssh > 0 || status.Sftp > 0 || status.Transfers > 0) &&
                new ExitDialog(this, status.Ssh, status.Sftp, status.Transfers).ShowDialog() != true) return;
            shuttingDown = true;
            try
            {
                try { if (controller is not null) await controller.ShutdownAsync(); }
                finally { Browser.Dispose(); }
                if (pendingInstall is not null) ((App)Application.Current).InstallOnExit = pendingInstall;
            }
            catch (Exception)
            {
                CancelUpdate();
                new NoticeDialog(this, "TermLume", Localization.Text("关闭工作区时发生错误。请检查远端任务和文件传输状态。")).ShowDialog();
            }
            finally
            {
                closeApproved = true;
                _ = Dispatcher.BeginInvoke(Close);
            }
        }
        finally { exitPromptOpen = false; }
    }
}
