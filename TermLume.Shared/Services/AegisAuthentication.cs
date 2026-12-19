using System.Security.Cryptography;
using Duende.IdentityModel.Client;
using Duende.IdentityModel.OidcClient;
using Duende.IdentityModel.OidcClient.Results;
using TermLume.Shared.Abstractions;

namespace TermLume.Shared.Services;

public sealed class AegisAuthentication : IWorkspaceAuthentication, IWorkspaceAccessTokenProvider, IAsyncDisposable
{
    private const string DiscoveryFailed = "无法读取 Aegis-IAM 发现文档或签名公钥，请检查 IAM 的 HTTPS 入口。";
    private const string SavedSessionUnavailable = "暂时无法验证已保存的 Aegis-IAM 登录，请稍后重试。";
    private const string CredentialUnavailable = "暂时无法读取系统登录凭据，请稍后重试。";
    private const string GrantExpired = "Aegis-IAM 登录已过期或授权已撤销，请重新登录。";
    private const string RefreshFailed = "登录续期未完成，请重新登录。";
    private const string IdentityFailed = "登录身份校验失败，请重新登录。";
    private const string SaveFailed = "无法保存新的登录凭据，请检查系统凭据存储后重新登录。";
    private readonly AegisOptions configuration;
    private readonly TimeProvider clock;
    private static readonly TimeSpan ValidationInterval = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan RetryInterval = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(15);
    private readonly IAegisSessionStore sessionStore;
    private readonly SemaphoreSlim mutex = new(1, 1);
    private readonly CancellationTokenSource lifetime = new();
    private readonly AegisIdentityTokenValidator validator = new();
    private readonly AegisRefreshHandler refreshHandler = new(new ServiceReadRetryHandler(
        new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false }));
    private readonly HttpClient http;
    private OidcClient? client;
    private CancellationTokenSource? loginCancellation;
    private string? accessToken;
    private string? refreshToken;
    private DateTimeOffset validatedAt;
    private DateTimeOffset retryAt;
    private DateTimeOffset pendingUntil;
    private AccountState state;
    private volatile bool disposed;
    private bool restoreAttempted;

    public AegisAuthentication(AegisOptions options, IAegisSessionStore? sessionStore = null, TimeProvider? timeProvider = null)
    {
        options.Validate();
        clock = timeProvider ?? TimeProvider.System;
        configuration = options;
        http = new HttpClient(refreshHandler) { Timeout = RequestTimeout };
        this.sessionStore = sessionStore ?? new SystemAegisSessionStore(options, WorkspaceStore.DataDirectory);
        state = new(false, false, options.Issuer, options.ClientId, options.RedirectUri);
    }

    public AccountState State => state;
    public long Generation { get; private set; }
    public TimeSpan? NextValidationDelay => state.ValidationPending
        ? (retryAt < pendingUntil ? retryAt : pendingUntil) - clock.GetUtcNow() : null;

    // SSH 的逐键输入和输出确认不应排在 IAM 网络请求之后。绝不延长令牌寿命。
    public bool CanContinueSession
    {
        get
        {
            var now = clock.GetUtcNow();
            return !disposed && state.IsAuthenticated && now >= validatedAt && now < state.ExpiresAt &&
                now < validatedAt + ValidationInterval * 2 && (!state.ValidationPending || now < pendingUntil);
        }
    }

    public async Task<string> GetAccessTokenAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var generation = Generation;
        var wasAuthenticated = state.IsAuthenticated;
        await ValidateAsync();
        await mutex.WaitAsync(cancellationToken);
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            // 等待校验时切换账号，旧请求不得取得新账号的令牌。
            if (wasAuthenticated && Generation != generation || !state.IsAuthenticated || string.IsNullOrEmpty(accessToken))
                throw new TermLume.Shared.Models.WorkspaceAccessException();
            if (state.ValidationPending) throw new IOException("正在重新验证登录，请稍后再试。");
            return accessToken;
        }
        finally { mutex.Release(); }
    }

    private OidcClient CreateClient() => new(new OidcClientOptions
    {
        Authority = configuration.Issuer, ClientId = configuration.ClientId,
        RedirectUri = configuration.RedirectUri, Scope = "openid profile email offline_access",
        IdentityTokenValidator = validator, FilterClaims = false,
        ClockSkew = TimeSpan.FromSeconds(30), StateLength = 32,
        // 每次浏览器登录或启动恢复都新建客户端。同一次流程共用发现文档，签名密钥变化时仍可重新获取。
        RefreshDiscoveryDocumentForLogin = false,
        RefreshDiscoveryOnSignatureFailure = true, HttpClientFactory = _ => http,
        Policy = new Policy
        {
            RequireIdentityTokenSignature = true, RequireAccessTokenHash = true,
            RequireIdentityTokenOnRefreshTokenResponse = true,
            ValidSignatureAlgorithms = new HashSet<string> { "RS256" },
            Discovery = new DiscoveryPolicy { RequireHttps = new Uri(configuration.Issuer).Scheme == "https" }
        }
    });

    private Task SaveSessionAsync(string subject, string token)
    {
        var saved = new SavedAegisSession(configuration.Issuer, configuration.ClientId, subject, token);
        return Task.Run(() => sessionStore.Write(saved));
    }

    private async Task<UserInfoResponse?> ReadUserInfoAsync(string token, CancellationToken cancellationToken)
    {
        try
        {
            return await http.GetUserInfoAsync(new UserInfoRequest
            {
                Address = client!.Options.ProviderInformation.UserInfoEndpoint,
                Token = token
            }, cancellationToken);
        }
        catch (Exception error) when (AegisRefreshHandler.IsTransient(error))
        { return null; }
    }

    private static bool IsUserInfoUnavailable(UserInfoResponse response) =>
        AegisRefreshHandler.IsUnavailable(response.HttpStatusCode) ||
        response.ErrorType == ResponseErrorType.Exception && AegisRefreshHandler.IsTransient(response.Exception);

    private AccountState DeferValidation()
    {
        // 冷启动不能使用宽限期。首次失败后最多保留一分钟，重试不得顺延期限。
        if (!CanContinueSession) return SuspendSession();
        var now = clock.GetUtcNow();
        if (!state.ValidationPending)
        {
            pendingUntil = now + ValidationInterval;
            if (pendingUntil > validatedAt + ValidationInterval * 2) pendingUntil = validatedAt + ValidationInterval * 2;
            if (state.ExpiresAt is { } expiry && pendingUntil > expiry) pendingUntil = expiry;
        }
        retryAt = now + RetryInterval;
        state = state with { ValidationPending = true };
        return state;
    }

    private AccountState SuspendSession(string message = SavedSessionUnavailable)
    {
        ClearMemory();
        restoreAttempted = false;
        state = state with { CanRetrySession = true, SignInMessage = message };
        return state;
    }

    private async Task<bool> InvalidateAsync(string? message = null)
    {
        ClearMemory();
        state = state with { SignInMessage = message };
        if (disposed) return true;
        try { await Task.Run(sessionStore.Delete); return true; }
        catch { return false; }
    }

    public async Task<AccountState> LoginAsync(Func<string, Task> openBrowser, bool useOtherAccount = false)
    {
        ObjectDisposedException.ThrowIf(disposed, this);
        if (!await mutex.WaitAsync(0)) throw new InvalidOperationException("登录或账号验证正在进行，请稍后重试。");
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        cancellation.CancelAfter(TimeSpan.FromMinutes(5));
        loginCancellation = cancellation;
        var interactive = false;
        var failureMessage = SavedSessionUnavailable;
        try
        {
            if (state.IsAuthenticated && useOtherAccount)
                throw new IOException("请先退出当前账号，再使用其他账号登录。");
            if (state.IsAuthenticated) return state;
            if (!restoreAttempted && useOtherAccount)
            {
                // 网络中断后仍可能有待恢复的凭据。换号时先撤销旧授权，不能静默恢复旧账号。
                if (!await LogoutCoreAsync(cancellation.Token))
                    throw new IOException("已退出本机登录，但服务端撤销未完成。可在 Aegis-IAM 中退出原会话。");
            }
            else if (!restoreAttempted)
            {
                restoreAttempted = true;
                await RestoreSessionAsync(cancellation.Token);
                if (state.IsAuthenticated) return state;
                if (!restoreAttempted) throw new IOException(SavedSessionUnavailable);
            }
            interactive = true;
            await Task.Run(sessionStore.Delete);
            state = state with { IsLoggingIn = true, CanRetrySession = false, SignInMessage = null };
            using var callback = new LoopbackLoginCallback(configuration.RedirectUri);
            client = CreateClient();
            validator.ExpectedSubject = null;
            validator.ExpectedNonce = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
            failureMessage = DiscoveryFailed;
            // 普通登录复用浏览器中的 IAM 会话，授权仍由用户在 IAM 页面确认。
            var parameters = new Parameters { { "nonce", validator.ExpectedNonce } };
            if (useOtherAccount) parameters.Add("prompt", "login");
            var login = await client.PrepareLoginAsync(parameters, cancellation.Token);
            if (login.IsError) throw new IOException(DiscoveryFailed);
            // 先监听，再打开浏览器；页面和原生壳都不会收到 code_verifier 或令牌。
            failureMessage = "无法打开系统浏览器，请检查默认浏览器设置。";
            await openBrowser(login.StartUrl).WaitAsync(cancellation.Token);
            failureMessage = "无法接收 Aegis-IAM 的本机回调，请核对应用登记的回调地址。";
            var response = await callback.ReceiveAsync(login.State, configuration.Issuer, cancellation.Token);
            failureMessage = "Aegis-IAM 令牌兑换或账号校验失败，请重试登录。";
            var result = await client.ProcessResponseAsync(response, login, cancellationToken: cancellation.Token);
            if (result.IsError && result.Error != "access_denied") throw new IOException(failureMessage);
            if (result.IsError || string.IsNullOrEmpty(result.IdentityToken) || string.IsNullOrEmpty(result.RefreshToken) ||
                !string.Equals(result.TokenResponse.TokenType, "Bearer", StringComparison.OrdinalIgnoreCase) ||
                result.AccessTokenExpiration <= DateTimeOffset.UtcNow)
                throw new IOException("登录未完成或授权验证失败，请重新登录并同意所需权限。");
            cancellation.Token.ThrowIfCancellationRequested();
            var subject = result.User.FindFirst("sub")?.Value;
            if (string.IsNullOrEmpty(subject)) throw new IOException("登录返回的账号资料无效。");
            accessToken = result.AccessToken;
            refreshToken = result.RefreshToken;
            validator.ExpectedSubject = subject;
            var profile = new AccountProfile(subject, result.User.FindFirst("name")?.Value ?? "",
                result.User.FindFirst("preferred_username")?.Value ?? "", result.User.FindFirst("email")?.Value ?? "");
            failureMessage = "无法保存 Aegis-IAM 登录凭据，请检查系统凭据存储。";
            await SaveSessionAsync(subject, refreshToken);
            cancellation.Token.ThrowIfCancellationRequested();
            state = state with { IsAuthenticated = true, IsLoggingIn = false, User = profile, ExpiresAt = result.AccessTokenExpiration };
            validatedAt = clock.GetUtcNow();
            Generation++;
            return state;
        }
        catch (OperationCanceledException)
        {
            if (interactive) await InvalidateAsync();
            throw new InvalidOperationException("登录已取消或超时，请重试。");
        }
        catch (Exception error)
        {
            if (interactive) await InvalidateAsync();
            if (error is IOException) throw;
            throw new IOException(failureMessage);
        }
        finally
        {
            validator.ExpectedNonce = null;
            loginCancellation = null;
            state = state with { IsLoggingIn = false };
            mutex.Release();
        }
    }

    public void CancelLogin() => loginCancellation?.Cancel();

    private async Task<RefreshTokenResult?> RotateAsync(string subject, string token, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        // 一旦开始轮换，即使用户关闭窗口也要等到新凭据保存完成。仍限制整个请求的耗时。
        using var rotation = new CancellationTokenSource(ValidationTimeout());
        var consumed = 0;
        refreshHandler.TransportUnavailable = false;
        refreshHandler.BeforeRefreshBody = () =>
        {
            if (Interlocked.Exchange(ref consumed, 1) != 0)
                throw new InvalidOperationException("A refresh token must only be sent once.");
            sessionStore.Delete();
        };
        RefreshTokenResult? result;
        try { result = await client!.RefreshTokenAsync(token, cancellationToken: rotation.Token); }
        catch (Exception error) when (consumed == 0 || error is HttpRequestException or IOException or OperationCanceledException)
        { result = null; }
        finally { refreshHandler.BeforeRefreshBody = null; }

        if (consumed == 0)
        {
            // 只允许发送前的短暂网络故障进入重试，错误配置或身份校验失败仍锁定。
            if (refreshHandler.TransportUnavailable) DeferValidation();
            else SuspendSession();
            return null;
        }
        if (result is null || result.IsError || string.IsNullOrEmpty(result.IdentityToken) ||
            string.IsNullOrEmpty(result.RefreshToken) || string.IsNullOrEmpty(result.AccessToken) ||
            result.AccessTokenExpiration <= DateTimeOffset.UtcNow)
        {
            // 已发出但结果不确定的请求不可重放，否则 IAM 会撤销整项授权。
            ClearMemory();
            state = state with { SignInMessage = result?.Error == "invalid_grant" ? GrantExpired : RefreshFailed };
            return null;
        }
        try { await SaveSessionAsync(subject, result.RefreshToken); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            await InvalidateAsync(SaveFailed);
            return null;
        }
        return result;
    }

    private TimeSpan ValidationTimeout()
    {
        if (!state.ValidationPending) return RequestTimeout;
        var remaining = pendingUntil - clock.GetUtcNow();
        if (remaining <= TimeSpan.Zero) return TimeSpan.Zero;
        return remaining < RequestTimeout ? remaining : RequestTimeout;
    }

    public async Task<AccountState> ValidateAsync(bool force = false)
    {
        if (disposed || restoreAttempted && !state.IsAuthenticated) return state;
        var generation = Generation;
        try { await mutex.WaitAsync(lifetime.Token); }
        catch (OperationCanceledException) { return state; }
        try
        {
            // 已排队的旧请求不能在退出、换号或校验超时后触发新的凭据轮换。
            if (disposed || generation != Generation) return state;
            if (!restoreAttempted)
            {
                restoreAttempted = true;
                await RestoreSessionAsync(lifetime.Token);
            }
            if (!state.IsAuthenticated) return state;
            var now = clock.GetUtcNow();
            if (state.ValidationPending)
            {
                if (!CanContinueSession) return SuspendSession();
                if (!force && now < retryAt) return state;
                force = true;
            }
            if (state.ExpiresAt <= now.AddMinutes(1))
            {
                // 运行期间的后续轮换仍重新读取公钥，避免跨轮换沿用旧密钥。
                client!.Options.RefreshDiscoveryDocumentForLogin = true;
                var result = await RotateAsync(state.User!.Subject, refreshToken!, lifetime.Token);
                if (result is null) return state;
                lifetime.Token.ThrowIfCancellationRequested();
                accessToken = result.AccessToken;
                refreshToken = result.RefreshToken;
                state = state with { ExpiresAt = result.AccessTokenExpiration };
                force = true;
            }
            if (force || now < validatedAt || now - validatedAt >= ValidationInterval)
            {
                if (state.ValidationPending && !CanContinueSession) return SuspendSession();
                using var validation = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
                validation.CancelAfter(ValidationTimeout());
                using var profile = await ReadUserInfoAsync(accessToken!, validation.Token);
                lifetime.Token.ThrowIfCancellationRequested();
                if (profile is null || IsUserInfoUnavailable(profile)) return DeferValidation();
                if (profile.IsError || profile.Claims.FirstOrDefault(claim => claim.Type == "sub")?.Value != state.User!.Subject)
                { await InvalidateAsync(IdentityFailed); return state; }
                if (clock.GetUtcNow() >= state.ExpiresAt || state.ValidationPending && !CanContinueSession)
                    return SuspendSession();
                validatedAt = clock.GetUtcNow();
                state = state with { ValidationPending = false };
            }
            return state;
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested)
        { ClearMemory(); return state; }
        catch (Exception)
        { await InvalidateAsync(IdentityFailed); return state; }
        finally { mutex.Release(); }
    }

    private async Task RestoreSessionAsync(CancellationToken cancellationToken)
    {
        state = state with { CanRetrySession = false, SignInMessage = null };
        SavedAegisSession? saved;
        try { saved = await Task.Run(sessionStore.Read); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        { SuspendSession(CredentialUnavailable); return; }
        if (saved is null) return;
        if (saved.Issuer != configuration.Issuer || saved.ClientId != configuration.ClientId ||
            string.IsNullOrWhiteSpace(saved.Subject) || string.IsNullOrWhiteSpace(saved.RefreshToken))
        { await InvalidateAsync(IdentityFailed); return; }
        validator.ExpectedNonce = null;
        validator.ExpectedSubject = saved.Subject;
        client = CreateClient();
        // 只预加载并验证发现文档，不访问授权端点、不启动浏览器；此阶段失败保留尚未消费的凭据。
        try
        {
            var metadata = await client.PrepareLoginAsync(cancellationToken: cancellationToken);
            if (metadata.IsError) { SuspendSession(DiscoveryFailed); return; }
        }
        catch (Exception) { SuspendSession(DiscoveryFailed); cancellationToken.ThrowIfCancellationRequested(); return; }
        var result = await RotateAsync(saved.Subject, saved.RefreshToken, cancellationToken);
        if (result is null) return;
        restoreAttempted = false;
        cancellationToken.ThrowIfCancellationRequested();
        using var userInfo = await ReadUserInfoAsync(result.AccessToken!, cancellationToken);
        cancellationToken.ThrowIfCancellationRequested();
        if (userInfo is null || IsUserInfoUnavailable(userInfo)) { SuspendSession(); return; }
        restoreAttempted = true;
        if (userInfo.IsError || userInfo.Claims.FirstOrDefault(claim => claim.Type == "sub")?.Value != saved.Subject)
        { await InvalidateAsync(IdentityFailed); return; }
        var profile = new AccountProfile(saved.Subject, userInfo.Claims.FirstOrDefault(claim => claim.Type == "name")?.Value ?? "",
            userInfo.Claims.FirstOrDefault(claim => claim.Type == "preferred_username")?.Value ?? "",
            userInfo.Claims.FirstOrDefault(claim => claim.Type == "email")?.Value ?? "");
        accessToken = result.AccessToken;
        refreshToken = result.RefreshToken;
        state = state with { IsAuthenticated = true, User = profile, ExpiresAt = result.AccessTokenExpiration };
        validatedAt = clock.GetUtcNow();
        Generation++;
    }

    public async Task<bool> LogoutAsync()
    {
        CancelLogin();
        await mutex.WaitAsync();
        try { return await LogoutCoreAsync(CancellationToken.None); }
        finally { mutex.Release(); }
    }

    // 调用方持有 mutex，确保注销和刷新不会同时使用同一凭据。
    private async Task<bool> LogoutCoreAsync(CancellationToken cancellationToken)
    {
        SavedAegisSession? saved = null;
        var readSucceeded = true;
        if (refreshToken is null && accessToken is null)
        {
            try { saved = await Task.Run(sessionStore.Read); }
            catch { readSucceeded = false; }
        }
        restoreAttempted = true;
        var token = refreshToken ?? accessToken ?? (saved?.Issuer == configuration.Issuer && saved.ClientId == configuration.ClientId ? saved.RefreshToken : null);
        var hint = refreshToken is null && saved is null ? "access_token" : "refresh_token";
        var cleared = await InvalidateAsync();
        if (token is null) return cleared && readSucceeded;
        try
        {
            using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            cancellation.CancelAfter(TimeSpan.FromSeconds(10));
            var result = await http.RevokeTokenAsync(new TokenRevocationRequest
            {
                Address = configuration.Issuer + "/oauth/revoke", ClientId = configuration.ClientId,
                ClientCredentialStyle = ClientCredentialStyle.PostBody,
                Token = token, TokenTypeHint = hint
            }, cancellation.Token);
            return cleared && readSucceeded && !result.IsError;
        }
        catch (Exception exception) when (exception is HttpRequestException or OperationCanceledException) { return false; }
    }

    private void ClearMemory()
    {
        accessToken = refreshToken = null;
        validator.ExpectedSubject = null;
        state = state with { IsAuthenticated = false, User = null, ExpiresAt = null, CanRetrySession = false, ValidationPending = false, SignInMessage = null };
        Generation++;
    }

    public async ValueTask DisposeAsync()
    {
        if (disposed) return;
        lifetime.Cancel();
        await mutex.WaitAsync();
        try { Dispose(); }
        finally { mutex.Release(); }
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        lifetime.Cancel();
        CancelLogin();
        ClearMemory();
        http.Dispose();
        // 关闭程序只释放内存和会话锁；显式退出登录才删除系统凭据。
        sessionStore.Dispose();
    }
}
