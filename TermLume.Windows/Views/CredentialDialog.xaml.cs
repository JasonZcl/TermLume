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

    /// <summary>向本次连接交付凭据并清空保存引用；托管字符串不保证即时安全擦除。</summary>
    public string TakeSecret()
    {
        var value = Secret;
        Secret = "";
        return value;
    }

    public CredentialDialog(Window owner, string title, string endpoint, bool privateKey = false, bool retry = false)
    {
        InitializeComponent();
        Owner = owner;
        Title = title;
        Icon = owner.Icon;
        Heading.Text = title;
        Endpoint.Text = endpoint;
        SecretLabel.Text = Localization.Text(privateKey ? "私钥解锁口令" : "SSH 登录密码");
        if (retry && !privateKey)
        {
            InputHint.Text = Localization.Text("服务器拒绝了密码，请重新输入。");
            InputHint.Foreground = Brushes.LightSalmon;
        }
        else InputHint.Text = Localization.Text(privateKey ? "请输入私钥口令；未加密的私钥可留空。" : "请输入 SSH 登录密码。");
        AutomationProperties.SetHelpText(SecretInput, InputHint.Text);
        ConnectButton.Click += (_, _) => { Secret = SecretInput.Password; DialogResult = true; };
        Loaded += (_, _) => { SecretInput.Focus(); UpdateCapsLock(); };
        Activated += (_, _) => UpdateCapsLock();
        PreviewKeyDown += (_, _) => UpdateCapsLock();
        PreviewKeyUp += (_, _) => UpdateCapsLock();
        // 无论确认还是取消，都清空输入控件；取消时不向调用方保留任何凭据。
        Closed += (_, _) => { SecretInput.Clear(); if (DialogResult != true) Secret = ""; };
    }

    private void UpdateCapsLock() => CapsLockHint.Visibility = Keyboard.IsKeyToggled(Key.CapsLock) ? Visibility.Visible : Visibility.Collapsed;
}
