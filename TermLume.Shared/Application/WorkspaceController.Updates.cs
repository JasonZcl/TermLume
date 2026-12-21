using System.Text.Json;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private DesktopUpdates? desktopUpdates;

    private async Task<UpdateStatus> HandleUpdatesAsync(JsonElement payload, long generation)
    {
        RequireAuthenticationGeneration(generation);
        var updates = desktopUpdates ??= new DesktopUpdates(dataDirectory);
        switch (payload.GetProperty("action").GetString())
        {
            case "automatic":
                // 本机 IAM 联调和测试夹具不会因登录成功而访问外部服务。
                if (!Uri.TryCreate(authentication.State.Issuer, UriKind.Absolute, out var issuer) || issuer.IsLoopback)
                    return updates.Snapshot();
                return await updates.CheckAsync(manual: false, accountCancellation.Token);
            case "check":
                return await updates.CheckAsync(manual: true, accountCancellation.Token);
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
