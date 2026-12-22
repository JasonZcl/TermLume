using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using Windows.Security.Credentials.UI;
using TermLume.Shared.Services;
using Localization = TermLume.Shared.Services.Localization;

namespace TermLume.Windows.Views;

// Passwords, recovery codes and Hello results never pass through a browser message.
internal partial class WindowLockView : UserControl
{
    private static readonly int[] Intervals = [1, 5, 10, 15, 30, 60];
    private readonly MainWindow owner;
    private readonly WorkspaceLockStore store;
    private readonly WorkspaceLockPolicy? policy;
    public bool Configuring { get; }
    private bool retired;
    private bool busy;

    public WindowLockView(MainWindow owner, WorkspaceLockStore store, WorkspaceLockPolicy? policy, bool configure)
    {
        InitializeComponent();
        this.owner = owner;
        this.store = store;
        this.policy = policy;
        Configuring = configure;
        Heading.Text = Localization.Text(configure ? "验证后修改本机锁定设置" : "工作空间已锁定");
        Help.Text = Localization.Text("使用本机应用密码解锁。忘记密码时可输入恢复码，解锁后请重设密码。");
        if (configure) VerifyButton.Content = Localization.Text("继续验证");
        HelloButton.Visibility = policy?.Hello == true ? Visibility.Visible : Visibility.Collapsed;
        BackButton.Content = Localization.Text(configure ? "取消" : "退出 TermLume");
        BackButton.Click += (_, _) =>
        {
            if (!configure) owner.Close();
            else owner.DismissLock(this, policy);
        };
        Loaded += (_, _) =>
        {
            if (policy is null) ShowSetup();
            else Password.Focus();
        };
        VerifyButton.Click += (_, _) =>
        {
            if (retired || busy || policy is null) return;
            var value = Password.Password;
            Password.Clear();
            if (!owner.VerifyUnlockPassword(value))
            {
                Error.Text = Localization.Text("应用密码或恢复码无效。连续输错后请等待 30 秒再试。");
                Password.Focus();
                return;
            }
            Verified();
        };
        HelloButton.Click += async (_, _) =>
        {
            if (retired || busy || policy?.Hello != true) return;
            if (await ConfirmHelloAsync() && !retired) Verified();
        };
        SaveButton.Click += async (_, _) => await SaveAsync();
        DisableButton.Click += (_, _) =>
        {
            if (retired || busy || SetupPanel.Visibility != Visibility.Visible || policy is null) return;
            try
            {
                store.Remove();
                owner.DismissLock(this, null);
            }
            catch (IOException) { StoreFailed(); }
        };
    }

    public void Retire()
    {
        retired = true;
        Password.Clear();
        NewPassword.Clear();
        ConfirmPassword.Clear();
        Recovery.Text = "";
    }

    private void Verified()
    {
        if (Configuring) ShowSetup();
        else owner.DismissLock(this, policy);
    }

    private async void ShowSetup()
    {
        if (!Configuring || retired || SetupPanel.Visibility == Visibility.Visible) return;
        Error.Text = "";
        VerifyPanel.Visibility = Visibility.Collapsed;
        VerifyButton.IsDefault = false;
        SetupPanel.Visibility = Visibility.Visible;
        DisableButton.Visibility = policy is null ? Visibility.Collapsed : Visibility.Visible;
        Heading.Text = Localization.Text("本机工作区锁定");
        Help.Text = Localization.Text("下次启动或长时间未操作时需要解锁。保存后，旧密码和旧恢复码将失效。");
        foreach (int minutes in Intervals) TimeoutBox.Items.Add(Localization.Text("空闲 {0} 分钟", minutes));
        TimeoutBox.SelectedIndex = Array.IndexOf(Intervals, policy?.Minutes ?? 10);
        Recovery.Text = WorkspaceLockPolicy.GenerateRecoveryCode();
        NewPassword.Focus();
        bool supported = await HelloAvailableAsync();
        if (retired) return;
        UseHello.IsEnabled = supported;
        UseHello.IsChecked = supported && policy?.Hello == true;
        HelloInfo.Text = Localization.Text(supported
            ? "启用时需要通过一次 Windows Hello 验证。"
            : "Windows Hello 不可用。请在 Windows 11 中配置登录选项。");
    }

    private async Task SaveAsync()
    {
        if (retired || busy || !Configuring || SetupPanel.Visibility != Visibility.Visible) return;
        if (NewPassword.Password.Length < 8 || string.IsNullOrWhiteSpace(NewPassword.Password))
        {
            Error.Text = Localization.Text("请设置 8 至 128 个字符的应用密码。");
            return;
        }
        if (NewPassword.Password != ConfirmPassword.Password)
        {
            Error.Text = Localization.Text("两次输入的应用密码不一致。");
            return;
        }
        if (SavedCode.IsChecked != true)
        {
            Error.Text = Localization.Text("请先保存恢复码并勾选确认。");
            return;
        }
        bool useHello = UseHello.IsEnabled && UseHello.IsChecked == true;
        if (useHello && (!await ConfirmHelloAsync() || retired)) return;
        try
        {
            var updated = store.Save(NewPassword.Password, Recovery.Text, Intervals[TimeoutBox.SelectedIndex], useHello);
            owner.DismissLock(this, updated);
        }
        catch (Exception error) when (error is IOException or InvalidDataException) { StoreFailed(); }
    }

    private void StoreFailed() =>
        Error.Text = Localization.Text("无法保存锁定设置，请检查 Windows 凭据管理器。");

    private static async Task<bool> HelloAvailableAsync()
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000)) return false;
        try { return await UserConsentVerifier.CheckAvailabilityAsync() == UserConsentVerifierAvailability.Available; }
        catch (Exception) { return false; }
    }

    private async Task<bool> ConfirmHelloAsync()
    {
        busy = true;
        SetupPanel.IsEnabled = VerifyPanel.IsEnabled = false;
        try
        {
            if (OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000) && await HelloAvailableAsync() && !retired)
            {
                var result = await UserConsentVerifierInterop.RequestVerificationForWindowAsync(
                    new WindowInteropHelper(owner).Handle, Localization.Text("验证身份以继续使用 TermLume"));
                if (result == UserConsentVerificationResult.Verified) return true;
            }
        }
        catch (Exception) { /* Hello 服务或设备不可用时不能跳过验证。 */ }
        finally
        {
            SetupPanel.IsEnabled = VerifyPanel.IsEnabled = true;
            busy = false;
        }
        Error.Text = Localization.Text("Windows Hello 验证未完成。可重试或使用应用密码。");
        return false;
    }
}
