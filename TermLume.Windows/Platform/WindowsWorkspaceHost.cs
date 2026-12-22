using System.Text.Json;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Windows;
using Microsoft.Win32;
using TermLume.Shared.Abstractions;
using TermLume.Shared.Services;
using TermLume.Windows.Views;
using Localization = TermLume.Shared.Services.Localization;

namespace TermLume.Windows.Platform;

internal sealed class WindowsWorkspaceHost(Window owner, Action<object> send) : IWorkspaceHost
{
    private readonly List<CredentialDialog> credentials = [];

    public void Send(object message)
    {
        // ShowDialog 期间仍会处理定时验证和工作区同步。只关闭失效的凭据窗口，
        // 保留登录重试中的正常连接、服务器身份提示和应用退出确认。
        if (credentials.Count > 0 && InvalidatesCredentials(message))
        {
            foreach (var dialog in Enumerable.Reverse(credentials))
                if (dialog.IsVisible && dialog.DialogResult is null) dialog.Close();
        }
        send(message);
    }

    private static bool InvalidatesCredentials(object message)
    {
        // 事件由 WorkspaceController 以匿名对象发送，不为每一段终端输出重复序列化。
        var type = message.GetType();
        return type.GetProperty("type")?.GetValue(message) switch
        {
            "workspaceAccessLost" => true,
            "authenticationChanged" => type.GetProperty("authentication")?.GetValue(message) is AccountState { IsAuthenticated: false },
            _ => false
        };
    }

    public Task<T?> RequestAsync<T>(string operation, object? payload = null)
    {
        owner.Dispatcher.VerifyAccess();
        if (owner is MainWindow { WindowLocked: true }) throw new OperationCanceledException("请先解锁工作空间。");
        var request = JsonSerializer.SerializeToElement(payload, WorkspaceStore.JsonOptions);
        if (operation == "installUpdate" && typeof(T) == typeof(bool) && owner is MainWindow window)
            return InstallUpdateAsync<T>(window, request);
        try
        {
            object? result = operation switch
            {
                "credential" => RequestSecret(request, typeof(T) == typeof(string)),
                "trustHost" => ShowNotice(request, confirmTrust: true),
                "securityNotice" => ShowNotice(request),
                "pickFolder" => PickFolder(request),
                "exportLogs" or "exportWorkspace" or "exportDiagnostics" => PickLogExport(request),
                "importWorkspace" => PickWorkspaceImport(request),
                "openBrowser" => OpenBrowser(request),
                "openRelease" => OpenRelease(request),
                "openFeedback" => OpenFeedback(),
                "copy" => Copy(request.GetProperty("text").GetString()!, request.GetProperty("clearAfter").GetInt32()),
                "paste" => Clipboard.ContainsText() ? Clipboard.GetText() : "",
                "pickKey" => PickKey(),
                _ => throw new InvalidOperationException("未知原生操作。")
            };
            return Task.FromResult(result is null ? default : (T?)result);
        }
        catch (Exception error) when (error is ExternalException or IOException or UnauthorizedAccessException or ArgumentException or UriFormatException)
        {
            // 系统错误可能包含完整路径、登录 URL 或与应用语言不同的系统提示。
            throw new IOException(operation switch
            {
                "copy" or "paste" => "无法访问剪贴板，请稍后重试。",
                "openBrowser" => "无法打开系统浏览器，请检查默认浏览器设置。",
                "openRelease" => "无法打开发布页面。",
                "openFeedback" => "无法打开反馈页面，请检查默认浏览器设置。",
                "pickFolder" or "pickKey" or "exportLogs" or "exportWorkspace" or "exportDiagnostics" or "importWorkspace" => "无法打开文件选择窗口，请检查路径和访问权限。",
                _ => "原生操作失败或已取消。"
            }, error);
        }
    }

    private ExpiringClipboard? clipboard;
    private bool Copy(string text, int delay)
    {
        (clipboard ??= new ExpiringClipboard(owner)).Set(text, delay);
        return true;
    }

    private string? PickKey()
    {
        var dialog = new OpenFileDialog { Title = Localization.Text("选择 SSH 私钥"), Filter = Localization.Text("所有文件|*.*"), CheckFileExists = true };
        return dialog.ShowDialog(owner) == true ? dialog.FileName : null;
    }

    private static bool OpenBrowser(JsonElement request)
    {
        var raw = request.GetProperty("url").GetString() ?? "";
        var issuer = new Uri(AegisOptions.Load().Issuer);
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var uri) || uri.GetLeftPart(UriPartial.Authority) != issuer.GetLeftPart(UriPartial.Authority) ||
            uri.AbsolutePath != "/oauth/authorize" || uri.UserInfo.Length != 0 || uri.Fragment.Length != 0)
            throw new InvalidDataException("登录地址无效。");
        Process.Start(new ProcessStartInfo(raw) { UseShellExecute = true });
        return true;
    }

    private static bool OpenRelease(JsonElement request)
    {
        var tag = request.GetProperty("tag").GetString();
        if (!DesktopUpdates.IsUpdateTag(tag)) throw new InvalidDataException("无效的发布版本。");
        Process.Start(new ProcessStartInfo("https://github.com/JasonZcl/TermLume/releases/tag/" + tag) { UseShellExecute = true });
        return true;
    }

    private static bool OpenFeedback()
    {
        Process.Start(new ProcessStartInfo("https://github.com/JasonZcl/TermLume/issues/new") { UseShellExecute = true });
        return true;
    }

    private static async Task<T?> InstallUpdateAsync<T>(MainWindow window, JsonElement request) =>
        (T)(object)await window.InstallUpdateAsync(request);

    private object? RequestSecret(JsonElement request, bool legacy)
    {
        bool Flag(string name) => request.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.True;
        string Field(string name) => request.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString()! : "";
        var mode = request.TryGetProperty("authMode", out _) ? Field("authMode") : "manual";
        var endpoint = Field("endpoint");
        var detail = mode switch
        {
            "challenge" => Regex.Replace(Field("prompt"), @"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+", " ").Trim(),
            "agent" => Field("fingerprint"),
            _ => ""
        };
        if (string.IsNullOrWhiteSpace(endpoint) || mode is not ("manual" or "agent" or "interactive" or "challenge") ||
            mode == "agent" && !Regex.IsMatch(detail, @"\ASHA256:[A-Za-z0-9+/]{1,100}={0,2}\z") ||
            mode == "challenge" && detail.Length is 0 or > 2048)
            throw new InvalidDataException("凭据请求无效。");

        var dialog = new CredentialDialog(owner, Field("title"), endpoint, Flag("key"), Flag("retry"),
            mode, !legacy && Flag("canRemember"), !legacy && Flag("hasSaved"), detail);
        credentials.Add(dialog);
        try { if (dialog.ShowDialog() != true) return null; }
        finally { credentials.Remove(dialog); }
        var secret = dialog.TakeSecret();
        if (legacy) return secret;
        // 只交给当前后端调用，绝不通过面向 WebView 的 Send 通道返回。
        return JsonSerializer.SerializeToElement(new { secret, remember = dialog.Remember, useSaved = dialog.UseSaved });
    }

    private bool ShowNotice(JsonElement request, bool confirmTrust = false)
    {
        var dialog = new NoticeDialog(owner, request.GetProperty("title").GetString()!,
            request.GetProperty("message").GetString()!, confirmTrust);
        return dialog.ShowDialog() == true || !confirmTrust;
    }

    private string? PickFolder(JsonElement request)
    {
        var dialog = new OpenFolderDialog { Title = request.GetProperty("title").GetString()!, Multiselect = false };
        return dialog.ShowDialog(owner) == true ? dialog.FolderName : null;
    }

    private string? PickWorkspaceImport(JsonElement request)
    {
        var dialog = new OpenFileDialog { Title = request.GetProperty("title").GetString()!, Filter = "TermLume JSON|*.json", CheckFileExists = true, Multiselect = false };
        return dialog.ShowDialog(owner) == true ? dialog.FileName : null;
    }

    private string? PickLogExport(JsonElement request)
    {
        var dialog = new SaveFileDialog
        {
            Title = request.GetProperty("title").GetString()!, Filter = "JSON|*.json",
            DefaultExt = ".json", AddExtension = true, FileName = request.GetProperty("name").GetString()!, OverwritePrompt = true
        };
        return dialog.ShowDialog(owner) == true ? dialog.FileName : null;
    }
}
