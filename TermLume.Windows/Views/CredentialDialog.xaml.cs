using System.Windows;
using System.Windows.Automation;
using System.Windows.Input;
using System.Windows.Media;
using TermLume.Shared.Services;
using Localization = TermLume.Shared.Services.Localization;

namespace TermLume.Windows.Views;

public sealed partial class CredentialDialog : Window
{
    public string Secret { get; private set; } = "";
    public bool UseSaved { get; private set; }
    public bool Remember { get; private set; }

    /// <summary>向本次连接交付凭据并清空保存引用；托管字符串不保证即时安全擦除。</summary>
    public string TakeSecret()
    {
        var value = Secret;
        Secret = "";
        return value;
    }

    public CredentialDialog(Window owner, string title, string endpoint, bool privateKey = false, bool retry = false,
        string authMode = "manual", bool canRemember = false, bool hasSaved = false, string detail = "")
    {
        InitializeComponent();
        Owner = owner;
        MaxHeight = Math.Max(320, SystemParameters.WorkArea.Height - 24);
        Title = title;
        Icon = owner.Icon;
        Heading.Text = title;
        Endpoint.Text = endpoint;
        var manual = authMode == "manual";
        var challenge = authMode == "challenge";
        if (challenge || authMode == "agent")
        {
            DetailSection.Visibility = Visibility.Visible;
            DetailLabel.Text = Localization.Text(challenge ? "服务器提问" : "SSH Agent 公钥指纹");
            Detail.Text = detail;
        }
        if (challenge || authMode == "interactive") ShortcutHint.Visibility = Visibility.Collapsed;
        SecretLabel.Text = Localization.Text(challenge ? "验证应答" : privateKey ? "私钥解锁口令" : "SSH 登录密码");
        if (challenge) InputHint.Visibility = Visibility.Collapsed;
        else if (retry)
        {
            InputHint.Text = Localization.Text(privateKey ? "私钥口令不正确，请重新输入。" : "服务器拒绝了密码，请重新输入。");
            InputHint.Foreground = Brushes.LightSalmon;
        }
        else InputHint.Text = Localization.Text(privateKey ? "请输入私钥口令；未加密的私钥可留空。" : "请输入 SSH 登录密码。");
        AutomationProperties.SetHelpText(SecretInput, challenge ? detail : InputHint.Text);
        if (manual && hasSaved)
        {
            SavedCheck.Visibility = Visibility.Visible;
            SavedCheck.IsChecked = true;
            SavedCheck.Checked += (_, _) => UpdateFields();
            SavedCheck.Unchecked += (_, _) => { UpdateFields(); SecretInput.Focus(); };
        }
        bool UsingSaved() => manual && hasSaved && SavedCheck.IsChecked == true;
        void UpdateFields()
        {
            var saved = UsingSaved();
            SecretSection.Visibility = challenge || manual && !saved ? Visibility.Visible : Visibility.Collapsed;
            SecretSection.Margin = new Thickness(0, manual && hasSaved ? 16 : 0, 0, 0);
            RememberCheck.Visibility = manual && canRemember && !saved ? Visibility.Visible : Visibility.Collapsed;
            if (saved) { SecretInput.Clear(); RememberCheck.IsChecked = false; }
            PrivacyHint.Text = Localization.Text(authMode switch
            {
                "agent" => "请核对公钥指纹。连接时由 SSH Agent 签名，私钥留在代理中。",
                "interactive" => "服务器将通过键盘交互请求验证。请核对连接目标，后续应答不会保存。",
                "challenge" => "请核对账号和连接目标。应答只发送给此服务器，不会保存。",
                _ when saved => "取消勾选即可手动输入其他凭据。",
                _ when canRemember => "勾选后，凭据会在连接成功时保存在本机，不随工作区同步。",
                _ => "输入的凭据仅用于本次连接。"
            });
            ConnectButton.Content = Localization.Text(challenge ? "提交应答" : authMode == "interactive" ? "继续验证" : saved ? "使用并连接" : "连接 →");
        }
        UpdateFields();
        ConnectButton.Click += (_, _) =>
        {
            UseSaved = UsingSaved();
            Secret = challenge || manual && !UseSaved ? SecretInput.Password : "";
            Remember = manual && canRemember && !UseSaved && Secret.Length > 0 && RememberCheck.IsChecked == true;
            DialogResult = true;
        };
        Loaded += (_, _) =>
        {
            if (UsingSaved()) SavedCheck.Focus();
            else if (manual || challenge) SecretInput.Focus();
            else ConnectButton.Focus();
            UpdateCapsLock();
        };
        Activated += (_, _) => UpdateCapsLock();
        PreviewKeyDown += (_, _) => UpdateCapsLock();
        PreviewKeyUp += (_, _) => UpdateCapsLock();
        // 无论确认还是取消，都清空输入控件；取消时不向调用方保留任何凭据。
        Closed += (_, _) => { SecretInput.Clear(); if (DialogResult != true) Secret = ""; };
    }

    private void UpdateCapsLock() => CapsLockHint.Visibility = Keyboard.IsKeyToggled(Key.CapsLock) ? Visibility.Visible : Visibility.Collapsed;
}
