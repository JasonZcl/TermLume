using System.Text.Json;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private readonly Dictionary<SshSession, (Guid Id, CancellationTokenSource Stop)> monitoring = [];

    // 只接受当前 SSH 会话、单次请求标识与固定操作。页面不能提供脚本、目标路径或采样间隔。
    private async Task<object> MonitorAsync(JsonElement payload, long generation)
    {
        RequireAuthenticationGeneration(generation);
        if (payload.ValueKind != JsonValueKind.Object || payload.EnumerateObject().Count() != 3 ||
            !payload.TryGetProperty("action", out var op) || op.ValueKind != JsonValueKind.String ||
            op.GetString() is not ("sample" or "cancel") ||
            !payload.TryGetProperty("sessionId", out var sessionId) || sessionId.ValueKind != JsonValueKind.String ||
            sessionId.GetString() is not { Length: 32 or 36 } id || !Guid.TryParse(id, out _) ||
            !payload.TryGetProperty("sampleId", out var sampleId) || sampleId.ValueKind != JsonValueKind.String ||
            !sampleId.TryGetGuid(out var ticket) || ticket == Guid.Empty)
            throw new InvalidDataException("服务器监控请求无效。");
        if (!sessions.TryGetValue(id, out var session) || sessionActivity.GetValueOrDefault(id)?.ConnectedAt is null)
            throw new InvalidOperationException(SshSession.MonitorDisconnected);
        if (op.GetString() == "cancel")
        {
            // 关闭旧面板的晚到消息不能取消重新打开后的采样。
            if (!monitoring.TryGetValue(session, out var probe) || probe.Id != ticket) return false;
            probe.Stop.Cancel();
            return true;
        }

        using var stop = CancellationTokenSource.CreateLinkedTokenSource(accountCancellation.Token);
        if (!monitoring.TryAdd(session, (ticket, stop))) throw new InvalidOperationException(SshSession.MonitorBusy);
        try
        {
            var sample = await session.ReadMonitorAsync(stop.Token);
            RequireAuthenticationGeneration(generation);
            stop.Token.ThrowIfCancellationRequested();
            if (sessions.GetValueOrDefault(id) != session) throw new InvalidOperationException(SshSession.MonitorDisconnected);
            return sample;
        }
        finally { monitoring.Remove(session); }
    }
}
