using System.Windows;
using Localization = TermLume.Shared.Services.Localization;

namespace TermLume.Windows.Views;

/// <summary>应用管理的提示按钮跟随当前语言。信任服务器必须显式确认，关闭或取消均拒绝。</summary>
public sealed partial class NoticeDialog : Window
{
    public NoticeDialog(Window? owner, string title, string message, bool confirmTrust = false)
    {
        InitializeComponent();
        if (owner is null) WindowStartupLocation = WindowStartupLocation.CenterScreen;
        else
        {
            Owner = owner;
            Icon = owner.Icon;
        }
        Title = title;
        Message.Text = message;
        if (confirmTrust)
        {
            Dismiss.Content = Localization.Text("取消");
            Trust.Visibility = Visibility.Visible;
            Trust.Click += (_, _) => DialogResult = true;
        }
        Loaded += (_, _) => Dismiss.Focus();
    }
}
