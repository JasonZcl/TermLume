using System.Text.Json;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private DesktopUpdates? desktopUpdates;
    private int activeRequests;
    private bool confirmingUpdate;
    private bool installingUpdate;

    // 此检查运行在控制器调度线程上。包含尚在凭据窗口中、还没加入会话集合的连接。
    public bool CanInstallUpdate(long generation) => HasOpenWorkspace && CurrentGeneration == generation &&
        !installingUpdate && !deletingAccount && activeRequests == 0 && workspaceGate.CurrentCount > 0 &&
        sessionActivity.Count == 0 && sessions.Count == 0 && sftpSessions.Count == 0 && transferJobs.Count == 0 &&
        outbox is not { Pending.Count: > 0 } && outbox is not { Conflict: true };

    public bool BeginInstallUpdate(long generation)
    {
        if (!confirmingUpdate || !CanInstallUpdate(generation)) return false;
        installingUpdate = true;
        return true;
    }

    public void CancelInstallUpdate() => installingUpdate = false;

    private async Task<UpdateStatus> HandleUpdatesAsync(JsonElement payload, long generation)
    {
        RequireAuthenticationGeneration(generation);
        var updates = desktopUpdates ??= new DesktopUpdates(dataDirectory);
        if (confirmingUpdate || installingUpdate) throw new InvalidOperationException("请重新检查更新。");
        switch (payload.GetProperty("action").GetString())
        {
            case "automatic":
                // 本机 IAM 联调和测试夹具不会因登录成功而访问外部服务。
                if (!Uri.TryCreate(authentication.State.Issuer, UriKind.Absolute, out var issuer) || issuer.IsLoopback)
                    return updates.Snapshot();
                return await updates.CheckAsync(manual: false, accountCancellation.Token);
            case "check":
                return await updates.CheckAsync(manual: true, accountCancellation.Token);
            case "channel":
                updates.SetChannel(payload.GetProperty("channel").GetString() ?? "");
                return await updates.CheckAsync(manual: true, accountCancellation.Token);
            case "download":
                var selected = updates.RequireRelease(payload.GetProperty("version").GetString());
                return await updates.DownloadAsync(selected.Version, new Progress<long>(received =>
                {
                    if (generation == CurrentGeneration && HasOpenWorkspace)
                        Post(new { type = "updateProgress", version = selected.Version, received, total = selected.Size });
                }), accountCancellation.Token);
            case "cancel":
                updates.CancelDownload();
                return updates.Snapshot();
            case "install":
                const string busy = "请先关闭 SSH 和 SFTP 连接，完成文件传输和工作区同步，再安装更新。";
                if (!CanInstallUpdate(generation)) throw new InvalidOperationException(busy);
                confirmingUpdate = true;
                try
                {
                    return await updates.InstallAsync(payload.GetProperty("version").GetString(), async package =>
                    {
                        if (!CanInstallUpdate(generation)) throw new InvalidOperationException(busy);
                        await host.RequestAsync<bool>("installUpdate", new
                        {
                            path = package.Path, version = package.Version, sha256 = package.Sha256, generation
                        });
                    }, accountCancellation.Token);
                }
                finally { confirmingUpdate = false; }
            case "configure":
                return updates.SetAutomatic(payload.GetProperty("enabled").GetBoolean());
            case "skip":
                return updates.Skip(payload.GetProperty("version").GetString());
            case "open":
                var release = updates.RequireRelease(payload.GetProperty("version").GetString());
                if (!await host.RequestAsync<bool>("openRelease", new { tag = release.Tag }))
                    throw new IOException("无法打开发布页面。");
                return updates.Snapshot();
            default:
                throw new InvalidOperationException("未知更新操作。");
        }
    }
}
