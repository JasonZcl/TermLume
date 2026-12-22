using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;
using Microsoft.Win32;
using TermLume.Shared.Services;
using TermLume.Windows.Platform;

// Exercise real WPF controls without starting WebView2, IAM, SSH or an OS verification prompt.
namespace TermLume.Windows.Platform
{
    internal static class WindowsHello
    {
        internal static Task<bool> Availability = Task.FromResult(true);
        internal static TaskCompletionSource<bool> Result = new();
        internal static Task<bool> AvailableAsync() => Availability;
        internal static Task<bool> VerifyAsync(Window owner) => Result.Task;
    }
}

namespace TermLume.Windows.Views
{
    internal class CredentialDialog : Window { }
    internal class NoticeDialog : Window { }
    internal class ExitDialog : Window { }
}

namespace TermLume.Windows
{
    public partial class MainWindow : Window
    {
        private const string Password = "isolated test passphrase";
        private sealed class Controller { public bool HasOpenWorkspace { get; set; } = true; }
        private Controller? controller;
        private bool shuttingDown = false;
        private readonly Grid WindowContent = new();
        private readonly Border Browser = new();
        private int starts;
        private void InitializeAsync() { controller = new(); starts++; }
        private void Post(object value) { }
        private void ShowStartupFailure(string message) => throw new InvalidOperationException(message);

        private MainWindow()
        {
            // Always use a unique test-only vault target, including for cleanup.
            lockStore = new WorkspaceLockStore(Path.Combine(Path.GetTempPath(), "TermLume-window-" + Guid.NewGuid().ToString("N")));
            Opacity = 0;
            ShowInTaskbar = ShowActivated = false;
            WindowContent.Children.Add(Browser);
            Content = WindowContent;
            Loaded += StartWindowLock;
        }

        [STAThread]
        public static int Main()
        {
            var app = new System.Windows.Application();
            var window = new MainWindow();
            try
            {
                window.lockStore.Save(Password, WorkspaceLockPolicy.GenerateRecoveryCode(), 1, true);
                window.Loaded += async (_, _) =>
                {
                    try { await window.RunChecksAsync(); app.Shutdown(0); }
                    catch (Exception error) { Console.Error.WriteLine(error); app.Shutdown(1); }
                };
                return app.Run(window);
            }
            finally { window.lockStore.Remove(); }
        }

        private T Field<T>(string name) where T : FrameworkElement => (T)lockView!.FindName(name);
        private void Click(string name) => Field<Button>(name).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        private void VerifyPassword()
        {
            Field<PasswordBox>("Password").Password = Password;
            Click("VerifyButton");
        }
        private static void Check(bool result, string description)
        {
            if (!result) throw new InvalidOperationException(description);
            Console.WriteLine("PASS: " + description);
        }

        private async Task RunChecksAsync()
        {
            Check(WindowLocked && starts == 0 && !Browser.IsEnabled, "Lock precedes workspace initialization");
            var oldPassword = Field<PasswordBox>("Password");
            oldPassword.Password = "partially entered";
            Click("HelloButton");
            SessionSwitched(this, new SessionSwitchEventArgs(SessionSwitchReason.SessionLock));
            await Dispatcher.InvokeAsync(() => { }, DispatcherPriority.Background);
            Check(oldPassword.Password.Length == 0 && !ReferenceEquals(oldPassword, Field<PasswordBox>("Password")),
                "Session lock retires the old password box");
            WindowsHello.Result.SetResult(true);
            await Dispatcher.InvokeAsync(() => { }, DispatcherPriority.Background);
            Check(WindowLocked && starts == 0, "Late Hello result cannot open the new session");
            VerifyPassword();
            Check(!WindowLocked && starts == 1, "Current password starts the workspace once");

            var availability = new TaskCompletionSource<bool>();
            WindowsHello.Availability = availability.Task;
            ShowLock(true);
            VerifyPassword();
            Check(Field<CheckBox>("UseHello").IsChecked == true, "Hello opt-in survives pending detection");
            availability.SetResult(false);
            await Dispatcher.InvokeAsync(() => { }, DispatcherPriority.Background);
            Check(Field<CheckBox>("UseHello").IsChecked == true, "Temporary Hello unavailability preserves the chosen policy");
            controller!.HasOpenWorkspace = false;
            Click("DisableButton");
            Check(WindowLocked && lockView?.Configuring == false && lockStore.Load()?.Hello == true,
                "Losing workspace authorization cancels lock changes");
            controller.HasOpenWorkspace = true;
            VerifyPassword();
            WindowsHello.Availability = Task.FromResult(true);
            WindowsHello.Result = new();
            ShowLock(true);
            VerifyPassword();
            Field<PasswordBox>("NewPassword").Password = Field<PasswordBox>("ConfirmPassword").Password = "new test passphrase";
            Field<CheckBox>("SavedCode").IsChecked = true;
            Click("SaveButton");
            PowerChanged(this, new PowerModeChangedEventArgs(PowerModes.Suspend));
            await Dispatcher.InvokeAsync(() => { }, DispatcherPriority.Background);
            WindowsHello.Result.SetResult(true);
            await Dispatcher.InvokeAsync(() => { }, DispatcherPriority.Background);
            Check(WindowLocked && lockStore.Load()!.Verify(Password), "Suspending during Hello cancels a pending password change");
            VerifyPassword();
            lastInput = Environment.TickCount64 - 61_000;
            CheckIdle();
            Check(WindowLocked && starts == 1, "Idle lock preserves the running workspace");
        }
    }
}
