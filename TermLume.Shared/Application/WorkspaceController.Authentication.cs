using TermLume.Shared.Abstractions;
using TermLume.Shared.Models;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private long observedAuthenticationGeneration = long.MinValue;
    private long contextGeneration;
    private long authenticationContextGeneration;
    private bool pendingNotified;
    private long CurrentGeneration
    {
        get { if (observedAuthenticationGeneration != authentication.Generation) { observedAuthenticationGeneration = authentication.Generation; contextGeneration++; authenticationContextGeneration = contextGeneration; } return contextGeneration; }
    }
    private sealed class WorkspaceContextChangedException() : InvalidOperationException("工作区已切换，请重试。");
    private sealed class AccountRequiredException() : InvalidOperationException("请先登录 Aegis-IAM。");

    private AccountState AuthenticationState => signingOut
        ? authentication.State with { IsAuthenticated = false, IsLoggingIn = false, ValidationPending = false, User = null, ExpiresAt = null }
        : authentication.State;

    private void RequireCurrentAccount(long generation)
    {
        if (shuttingDown || signingOut || !authentication.State.IsAuthenticated)
            throw new AccountRequiredException();
        if (generation != CurrentGeneration)
        {
            if (generation >= authenticationContextGeneration) throw new WorkspaceContextChangedException();
            throw new AccountRequiredException();
        }
    }

    private void RequireAuthenticationGeneration(long generation, bool sessionOperation = false)
    {
        RequireCurrentAccount(generation);
        if (authentication.State.ValidationPending && !(sessionOperation && authentication.CanContinueSession))
            throw new IOException("正在重新验证登录，请稍后再试。");
    }

    private async Task<long> RequireAuthenticationAsync(bool sessionOperation)
    {
        var generation = CurrentGeneration;
        if (signingOut || !authentication.State.IsAuthenticated) throw new AccountRequiredException();
        // 终端逐键输入和输出确认不必等待正在执行的网络校验。
        if (!sessionOperation || !authentication.CanContinueSession)
            await RefreshAuthenticationAsync();
        // 异步校验返回的快照可能早于退出或切换账号，执行操作前必须重新核验当前状态。
        RequireAuthenticationGeneration(generation, sessionOperation);
        return generation;
    }

    private async Task<AccountState> RefreshAuthenticationAsync()
    {
        var authenticated = authentication.State.IsAuthenticated;
        await authentication.ValidateAsync();
        if (authenticated && !authentication.State.IsAuthenticated) await LockAccountAsync();
        else NotifyValidationChange();
        return AuthenticationState;
    }

    private async Task LockAccountAsync()
    {
        if (shuttingDown || signingOut || authentication.State.IsAuthenticated || authentication.State.IsLoggingIn) return;
        accountCancellation.Cancel();
        loadedAccount = null;
        NotifyAuthentication();
        await CloseAccountSessionsAsync();
    }

    private async Task HandleAccessFailureAsync(long? generation)
    {
        if (shuttingDown || signingOut || authentication.State.IsLoggingIn) return;
        // API 取令牌时也会校验 IAM。若此时已清除身份，保留可重试的系统凭据。
        if (!authentication.State.IsAuthenticated) await LockAccountAsync();
        else if (generation == CurrentGeneration)
        {
            try { await LogoutAsync(); } catch (IOException) { }
        }
    }

    private async void CheckAuthentication()
    {
        if (shuttingDown || signingOut || deletingAccount || checkingAuthentication || !authentication.State.IsAuthenticated) return;
        checkingAuthentication = true;
        var generation = CurrentGeneration;
        try
        {
            await RefreshAuthenticationAsync();
            if (authentication.State is { IsAuthenticated: true, ValidationPending: false } && loadedAccount is not null && synchronization.Enabled)
            {
                await RefreshWorkspaceAsync(generation);
                await SynchronizeActivityAsync(generation);
            }
        }
        catch (WorkspaceAccessException) { await HandleAccessFailureAsync(generation); }
        catch (Exception error) when (error is IOException or InvalidDataException or AccountRequiredException or WorkspaceContextChangedException or System.Text.Json.JsonException or UnauthorizedAccessException) { }
        catch (OperationCanceledException) { }
        catch (ObjectDisposedException) when (shuttingDown) { }
        finally
        {
            checkingAuthentication = false;
            NotifyValidationChange();
            if (!shuttingDown && pendingNotified) ScheduleValidation();
        }
    }

    private async Task<AccountState> LoginAsync(bool useOtherAccount)
    {
        if (signingOut) throw new InvalidOperationException("正在退出登录，请稍后重试。");
        try
        {
            return await authentication.LoginAsync(async url =>
            {
                var opened = await host.RequestAsync<bool>("openBrowser", new { url });
                if (!opened) throw new IOException("无法打开系统浏览器，请检查默认浏览器设置。");
            }, useOtherAccount);
        }
        finally { NotifyAuthentication(); }
    }

    private bool CancelLogin() { authentication.CancelLogin(); return true; }

    private sealed record LogoutResult(AccountState Authentication, bool RevocationSucceeded);

    private async Task<LogoutResult> LogoutAsync()
    {
        if (signingOut) throw new InvalidOperationException("正在退出登录，请稍后重试。");
        signingOut = true;
        accountCancellation.Cancel();
        loadedAccount = null;
        try
        {
            NotifyAuthentication();
            authentication.CancelLogin();
            var logout = authentication.LogoutAsync();
            // 等待网络撤销时也立即阻止所有工作区操作。
            await CloseAccountSessionsAsync();
            var revocationSucceeded = await logout;
            NotifyAuthentication();
            return new(authentication.State, revocationSucceeded);
        }
        finally { signingOut = false; }
    }

    private async Task CloseAccountSessionsAsync()
    {
        foreach (var job in transferJobs.Values) job.Cancellation.Cancel();
        var ssh = sessions.Values.ToArray();
        var sftp = sftpSessions.Values.ToArray();
        foreach (var id in sessionActivity.Keys.ToArray()) EndSessionActivity(id, "connection.disconnected", "账号已退出或授权失效，SSH 连接已关闭。");
        sessions.Clear();
        sftpSessions.Clear();
        ClearSftpResumes();
        localFiles = null;
        await Task.Run(() =>
        {
            foreach (var session in ssh) session.Dispose();
            foreach (var session in sftp) session.Dispose();
        });
    }

    private void NotifyAuthentication()
    {
        if (shuttingDown) return;
        var account = AuthenticationState;
        if (pendingNotified != account.ValidationPending)
        {
            pendingNotified = account.ValidationPending;
            ScheduleValidation();
        }
        host.Send(new { type = "authenticationChanged", authentication = account });
    }

    private void NotifyValidationChange()
    {
        if (!shuttingDown && !signingOut && authentication.State.IsAuthenticated &&
            pendingNotified != authentication.State.ValidationPending) NotifyAuthentication();
    }

    private void ScheduleValidation()
    {
        var interval = TimeSpan.FromSeconds(30);
        var delay = pendingNotified ? authentication.NextValidationDelay ?? interval : interval;
        authenticationTimer.Change(delay > TimeSpan.Zero ? delay : TimeSpan.FromMilliseconds(50), interval);
    }
}
