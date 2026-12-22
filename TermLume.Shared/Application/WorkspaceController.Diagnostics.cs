using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private sealed record DiagnosticPreview(long Generation, string Id, string Json);
    private DiagnosticPreview? diagnosticPreview;

    // 只组装固定字段。不要在此处序列化工作区、日志、异常、系统描述或完整更新对象。
    private string BuildDiagnosticReport()
    {
        var update = desktopUpdates?.Snapshot();
        var report = new
        {
            schema = 1,
            application = "TermLume",
            version = UpdateVersion.ParseTag(update?.CurrentVersion)?.ToString() ??
                typeof(WorkspaceController).Assembly.GetName().Version!.ToString(3),
            platform = OperatingSystem.IsWindows() ? "Windows" : OperatingSystem.IsMacOS() ? "macOS" : "other",
            systemVersion = Environment.OSVersion.Version.ToString(),
            architecture = RuntimeInformation.ProcessArchitecture.ToString(),
            dotnetVersion = Environment.Version.ToString(),
            sshNetVersion = typeof(Renci.SshNet.SshClient).Assembly.GetName().Version?.ToString(),
            language = Localization.Language == "en" ? "en" : "zh-CN",
            sync = !synchronization.Enabled ? "disabled" : synchronizationAvailable ? "connected" : "offline",
            updates = new
            {
                channel = update?.Channel is "stable" or "preview" ? update.Channel : "unknown",
                status = update?.Status is "idle" or "available" or "current" or "missing" or "failed" ? update.Status : "unknown",
                delivery = update?.Delivery is "browser" or "unsigned" or "checksum" or "download" or "ready" or
                    "failed" or "invalid" or "cancelled" or "busy" ? update.Delivery : "unknown"
            }
        };
        return JsonSerializer.Serialize(report, WorkspaceStore.JsonOptions);
    }

    private async Task<object> HandleDiagnosticsAsync(JsonElement payload, long generation)
    {
        RequireAuthenticationGeneration(generation);
        var action = payload.GetProperty("action").GetString();
        if (payload.EnumerateObject().Any(p => p.Name != "action" && !(action == "export" && p.Name == "previewId")))
            throw new InvalidDataException("数据格式无效，请检查后重试。");
        switch (action)
        {
            case "preview":
                var preview = new DiagnosticPreview(generation, Guid.NewGuid().ToString("N"), BuildDiagnosticReport());
                diagnosticPreview = preview;
                return new { previewId = preview.Id, json = preview.Json };
            case "export":
                // 页面只传回预览标识。保存路径由系统对话框提供，内容必须与预览时完全一致。
                if (diagnosticPreview is not { } current || current.Generation != generation ||
                    !payload.TryGetProperty("previewId", out var id) || id.GetString() != current.Id)
                    throw new InvalidOperationException("诊断报告已过期，请重新预览。");
                var selected = await host.RequestAsync<string>("exportDiagnostics", new
                {
                    title = Localization.Text("保存诊断报告"),
                    name = $"TermLume-diagnostics-{DateTime.Now:yyyyMMdd-HHmmss}.json"
                });
                RequireAuthenticationGeneration(generation);
                if (selected is null) return false;
                if (current != diagnosticPreview) throw new InvalidOperationException("诊断报告已过期，请重新预览。");
                SaveDiagnosticReport(selected, current.Json);
                return true;
            case "feedback":
                // 原生端只打开固定的 GitHub Issues 地址，不发送报告或填充 URL 参数。
                if (!await host.RequestAsync<bool>("openFeedback"))
                    throw new IOException("无法打开反馈页面，请检查默认浏览器设置。");
                return true;
            default:
                throw new InvalidOperationException("未知操作。");
        }
    }

    private void SaveDiagnosticReport(string selected, string json)
    {
        if (!Path.IsPathFullyQualified(selected) || !string.Equals(Path.GetExtension(selected), ".json", StringComparison.OrdinalIgnoreCase) ||
            (OperatingSystem.IsWindows() && selected.AsSpan(2).Contains(':')))
            throw new InvalidDataException("请选择新的本地 JSON 文件。");
        var target = Path.GetFullPath(selected);
        var dataRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(dataDirectory)) + Path.DirectorySeparatorChar;
        if (target.StartsWith(dataRoot, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("请勿覆盖应用配置或活动日志文件，请选择其他导出位置。");
        LocalFileBrowser.ForComputer().Validate(Path.GetDirectoryName(target)!);
        if (Path.Exists(target)) throw new IOException("目标已存在，请使用其他名称。");
        var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
        if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        using var output = new FileStream(target, options);
        output.Write(Encoding.UTF8.GetBytes(json));
    }
}
