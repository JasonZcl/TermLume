using System.Text.Json;
using TermLume.Shared.Abstractions;
using TermLume.Shared.Services;

internal static class SessionPersistenceTests
{
    public static async Task RunAsync(string root, AegisOptions options, Func<AegisAuthentication, Task> login,
        Func<object, Task> behavior, Func<Task<JsonElement>> stats, Action<bool, string> check)
    {
        await behavior(new { });
        var cache = new MemorySessionStore();
        using (var first = new AegisAuthentication(options, cache))
        {
            await login(first);
            check(cache.Session?.Subject == first.State.User?.Subject && !string.IsNullOrEmpty(cache.Session?.RefreshToken),
                "Successful login saves a refresh credential bound to the signed-in subject");
        }
        var originalToken = cache.Session?.RefreshToken;
        check(originalToken is not null, "Closing the application preserves the saved login");
        var before = CountTokens(await stats());
        using (var reopened = new AegisAuthentication(options, cache))
        {
            await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => reopened.ValidateAsync()));
            check(reopened.State.IsAuthenticated && reopened.State.User?.Subject == "synthetic-subject",
                "Reopening restores the account without an interactive browser login");
            check(CountTokens(await stats()) == before + 1 && cache.Session?.RefreshToken != originalToken,
                "Concurrent startup checks consume the stored refresh token exactly once and save its replacement");
            check(await reopened.LogoutAsync() && cache.Session is null, "Explicit logout clears the saved credential");
        }
        using (var signedOut = new AegisAuthentication(options, cache))
            check(!(await signedOut.ValidateAsync()).IsAuthenticated, "Reopening after explicit logout remains signed out");

        using (var first = new AegisAuthentication(options, cache)) await login(first);
        var beforeReadFailure = cache.Session;
        using (var interruptedRead = new AegisAuthentication(options, cache))
        {
            cache.ReadFails = true;
            var locked = await interruptedRead.ValidateAsync();
            check(!locked.IsAuthenticated && locked.CanRetrySession && locked.SignInMessage is not null &&
                cache.Session == beforeReadFailure, "A temporary credential read error does not delete the saved login");
            cache.ReadFails = false;
            var restored = await interruptedRead.ValidateAsync();
            check(restored.IsAuthenticated && !restored.CanRetrySession && restored.SignInMessage is null,
                "Retrying after a credential error restores the workspace and clears the warning");
            await interruptedRead.LogoutAsync();
        }

        using (var first = new AegisAuthentication(options, cache)) await login(first);
        var revocations = CountRevocations(await stats());
        using (var coldLogout = new AegisAuthentication(options, cache))
            check(await coldLogout.LogoutAsync() && cache.Session is null && CountRevocations(await stats()) == revocations + 1,
                "Logout before restoring also revokes the saved server grant");

        using (var first = new AegisAuthentication(options, cache)) await login(first);
        await behavior(new { discoveryFailure = true });
        revocations = CountRevocations(await stats());
        using (var offlineLogout = new AegisAuthentication(options, cache))
        {
            await offlineLogout.ValidateAsync();
            check(await offlineLogout.LogoutAsync() && cache.Session is null && CountRevocations(await stats()) == revocations + 1,
                "Logout after failed discovery still revokes the unconsumed saved grant");
        }
        await behavior(new { });
        cache.Session = new(options.Issuer, options.ClientId, "synthetic-subject", "synthetic-refresh");
        cache.ReadFails = true;
        using (var unreadable = new AegisAuthentication(options, cache))
            check(!await unreadable.LogoutAsync() && cache.Session is null && !unreadable.State.IsAuthenticated,
                "A credential read failure still clears local login and reports incomplete revocation");
        cache.ReadFails = false;

        foreach (var bad in new[] { "subject", "signature", "audience", "userinfo" })
        {
            await behavior(new { });
            using (var first = new AegisAuthentication(options, cache)) await login(first);
            await behavior(new { bad });
            using var reopened = new AegisAuthentication(options, cache);
            check(!(await reopened.ValidateAsync()).IsAuthenticated && cache.Session is null,
                "Restoration rejects and clears invalid identity: " + bad);
        }
        await behavior(new { });
        using (var first = new AegisAuthentication(options, cache)) await login(first);
        await behavior(new { revoke = true });
        using (var revoked = new AegisAuthentication(options, cache))
        {
            var rejected = await revoked.ValidateAsync();
            check(!rejected.IsAuthenticated && cache.Session is null, "Server revocation prevents restoring a saved login");
            check(!rejected.CanRetrySession && rejected.SignInMessage == "Aegis-IAM 登录已过期或授权已撤销，请重新登录。",
                "An invalid grant clearly asks for a new login instead of retrying the revoked credential");
        }

        await behavior(new { });
        using (var first = new AegisAuthentication(options, cache)) await login(first);
        await behavior(new { discoveryFailure = true });
        using (var offline = new AegisAuthentication(options, cache))
            check(await offline.ValidateAsync() is { IsAuthenticated: false, CanRetrySession: true } && cache.Session is not null,
                "An unavailable discovery endpoint keeps workspace locked and preserves an unconsumed login");
        await behavior(new { });
        using (var recovered = new AegisAuthentication(options, cache))
        {
            check((await recovered.ValidateAsync()).IsAuthenticated, "A later launch restores login when the IAM endpoint is available again");
            await recovered.LogoutAsync();
        }

        await behavior(new { shortExpiry = true });
        using (var expiring = new AegisAuthentication(options, cache))
        {
            await login(expiring);
            var saved = cache.Session;
            var beforeFailure = CountTokens(await stats());
            await behavior(new { discoveryFailure = true });
            var renewalStatus = await expiring.ValidateAsync();
            check(CountTokens(await stats()) == beforeFailure, "An outage before automatic renewal prevents the refresh POST");
            check(!renewalStatus.IsAuthenticated && renewalStatus.CanRetrySession && cache.Session == saved,
                "An outage before automatic renewal preserves the old refresh credential");
            await behavior(new { });
            check((await expiring.ValidateAsync()).IsAuthenticated && cache.Session != saved,
                "An interrupted automatic renewal recovers without a browser");
            await expiring.LogoutAsync();
        }

        await behavior(new { discoveryUnavailableOnce = true });
        using (var interrupted = new AegisAuthentication(options, cache))
        {
            await login(interrupted);
            check(interrupted.State.IsAuthenticated, "A temporary discovery 503 is retried before opening the browser");
            var saved = cache.Session;
            await behavior(new { userInfoUnavailable = true });
            check(!(await interrupted.ValidateAsync(force: true)).IsAuthenticated && cache.Session == saved,
                "A UserInfo outage locks the workspace and retains the unconsumed refresh credential");

            await behavior(new { });
            var resumed = await interrupted.LoginAsync(_ => throw new InvalidOperationException("Recovery should not open the browser"));
            check(resumed.IsAuthenticated && cache.Session?.RefreshToken != saved?.RefreshToken,
                "Retrying a suspended session validates and restores login in the running app");
            await interrupted.LogoutAsync();
        }

        using (var first = new AegisAuthentication(options, cache)) await login(first);
        var beforeRotation = cache.Session?.RefreshToken;
        await behavior(new { userInfoUnavailable = true });
        using (var interruptedRestore = new AegisAuthentication(options, cache))
        {
            check(await interruptedRestore.ValidateAsync() is { IsAuthenticated: false, CanRetrySession: true } && cache.Session is not null &&
                cache.Session.RefreshToken != beforeRotation,
                "A UserInfo outage after refresh preserves the rotated credential while the workspace stays locked");
            await behavior(new { });
            check((await interruptedRestore.ValidateAsync()).IsAuthenticated, "The rotated credential can restore login after UserInfo recovers");
            await interruptedRestore.LogoutAsync();
        }

        using (var first = new AegisAuthentication(options, cache)) await login(first);
        var tokenRequests = CountTokens(await stats());
        await behavior(new { tokenUnavailable = true });
        using (var uncertain = new AegisAuthentication(options, cache))
            check(await uncertain.ValidateAsync() is { IsAuthenticated: false, CanRetrySession: false, SignInMessage: "登录续期未完成，请重新登录。" } && cache.Session is null &&
                CountTokens(await stats()) == tokenRequests + 1,
                "A failed refresh POST is never replayed or retained as an unconsumed credential");

        await behavior(new { });
        using (var workspaceAccount = new AegisAuthentication(options, cache))
        {
            await login(workspaceAccount);
            using var api = new WorkspaceApiClient(new WorkspaceApiOptions { BaseUrl = options.Issuer }, workspaceAccount);
            await behavior(new { workspaceUnavailableOnce = true });
            check((await api.ReadAsync(CancellationToken.None)).Context is not null,
                "A temporary workspace 503 is retried without repeating sign-in");
            await workspaceAccount.LogoutAsync();
        }

        cache.Session = new("https://another-issuer.example", options.ClientId, "synthetic-subject", "synthetic-refresh");
        using (var wrongIssuer = new AegisAuthentication(options, cache))
            check(!(await wrongIssuer.ValidateAsync()).IsAuthenticated && cache.Session is null, "A saved credential cannot cross issuer boundaries");

        var directory = Path.Combine(root, "system-credential-store");
        var synthetic = new SavedAegisSession(options.Issuer, options.ClientId, "vault-test-subject", "vault-probe-" + Guid.NewGuid().ToString("N"));
        using (var first = new SystemAegisSessionStore(options, directory))
        {
            first.Write(synthetic);
            using var competing = new SystemAegisSessionStore(options, directory);
            try { competing.Read(); throw new InvalidOperationException("Concurrent ownership was accepted"); }
            catch (IOException) { check(true, "A second process cannot consume a refresh credential owned by a running instance"); }
        }
        using (var reopened = new SystemAegisSessionStore(options, directory))
        {
            try
            {
                check(reopened.Read() == synthetic, "The operating system credential store survives disposal and reopening");
                check(Directory.GetFiles(directory, "*.enabled").All(path => !File.ReadAllText(path).Contains(synthetic.RefreshToken)),
                    "Workspace files contain no plaintext refresh credential");
            }
            finally { reopened.Delete(); }
        }
        using (var cleared = new SystemAegisSessionStore(options, directory))
            check(cleared.Read() is null, "Deleting an operating system credential persists across reopening");
    }

    private static int CountTokens(JsonElement stats) => stats.GetProperty("requests").EnumerateArray().Count(row => row.GetProperty("path").GetString() == "/oauth/token");
    private static int CountRevocations(JsonElement stats) => stats.GetProperty("requests").EnumerateArray().Count(row => row.GetProperty("path").GetString() == "/oauth/revoke");
}
