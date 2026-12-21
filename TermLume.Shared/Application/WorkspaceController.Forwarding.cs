using System.Text.Json;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private async Task<object> HandleForwardingAsync(JsonElement payload, long generation)
    {
        RequireAuthenticationGeneration(generation);
        var request = ForwardingRequest.Parse(payload);
        var id = request.SessionId;
        if (!sessions.TryGetValue(id, out var session) || sessionActivity.GetValueOrDefault(id)?.ConnectedAt is null)
            throw new InvalidOperationException(SshSession.SessionClosed);
        var accountToken = accountCancellation.Token;

        void ReportError() => Dispatcher.BeginInvoke(() =>
        {
            if (shuttingDown || signingOut || accountToken.IsCancellationRequested || generation != CurrentGeneration ||
                sessions.GetValueOrDefault(id) != session || !session.HasForward(request)) return;
            Post(new
            {
                type = "forwardingError", sessionId = id, localPort = request.LocalPort,
                error = "端口转发连接失败，请检查 SSH 服务器的转发权限和目标服务。"
            });
        });

        var forwards = await session.ManageForwardingAsync(request, ReportError, accountToken);
        try
        {
            RequireAuthenticationGeneration(generation);
            if (accountToken.IsCancellationRequested || sessions.GetValueOrDefault(id) != session)
                throw new InvalidOperationException(SshSession.SessionClosed);
            return new { forwards };
        }
        catch
        {
            // 在等待监听时可能退出、换号、切换工作区或进入 IAM 验证重试。
            if (request.Action == "start") await session.RollbackForwardAsync(request);
            throw;
        }
    }
}
