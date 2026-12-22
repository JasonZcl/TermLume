using System.Text.Json;
using Renci.SshNet.Common;
using TermLume.Shared.Abstractions;
using TermLume.Shared.Models;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private WorkspaceStore store;
    private readonly string dataDirectory;
    private readonly IWorkspaceHost host;
    private readonly IWorkspaceDispatcher Dispatcher;
    private readonly Dictionary<string, SshSession> sessions = [];
    private Workspace workspace;
    private ConnectionSettings connectionSettings;
    private bool shuttingDown;
    private readonly IWorkspaceAuthentication authentication;
    private readonly Timer authenticationTimer;
    private bool signingOut;
    private bool checkingAuthentication;

    public WorkspaceController(string dataDirectory, IWorkspaceHost host, IWorkspaceDispatcher dispatcher, IWorkspaceAuthentication? authentication = null, IWorkspaceSynchronization? synchronization = null)
    {
        this.dataDirectory = dataDirectory;
        this.host = host;
        Dispatcher = dispatcher;
        store = new WorkspaceStore(dataDirectory);
        activityLog = new ActivityLogStore(dataDirectory);
        workspace = store.Load();
        connectionSettings = ConnectionSettings.Load(dataDirectory);
        if (authentication is not null) this.authentication = authentication;
        else
        {
            var options = AegisOptions.Load();
            this.authentication = new AegisAuthentication(options, new SystemAegisSessionStore(options, dataDirectory));
        }
        this.synchronization = synchronization ?? new WorkspaceApiClient(WorkspaceApiOptions.Load(),
            this.authentication as IWorkspaceAccessTokenProvider ?? throw new InvalidOperationException("认证实现未提供业务服务访问凭据。"), DeviceIdentity.Load(dataDirectory));
        legacyWorkspace = WorkspaceChanges.Clone(workspace);
        if (this.synchronization.Enabled)
        {
            workspace = new Workspace { Preferences = workspace.Preferences };
            var bootstrapPath = Path.Combine(dataDirectory, "device-preferences.json");
            if (File.Exists(bootstrapPath))
            {
                try { workspace.Preferences = PreferenceSettings.Normalize(JsonSerializer.Deserialize<Preferences>(File.ReadAllText(bootstrapPath), WorkspaceStore.JsonOptions) ?? new Preferences()); }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
            }
        }
        Localization.Language = workspace.Preferences.Language;
        authenticationTimer = new Timer(_ => Dispatcher.BeginInvoke(CheckAuthentication), null, TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(30));
        Record("application.started", "TermLume 已启动。", category: "application");
    }

    public WorkspaceStatus Status => new(sessions.Count, sftpSessions.Count, transferJobs.Count);
    public bool HasOpenWorkspace => !shuttingDown && AuthenticationState is { IsAuthenticated: true, ValidationPending: false } &&
        (!synchronization.Enabled || loadedAccount is not null);

    public async Task HandleAsync(JsonElement request, IReadOnlyList<string>? nativePaths = null)
    {
        string? id = null;
        string? operation = null;
        var tracksWork = false;
        long? requestGeneration = null;
        try
        {
            id = request.GetProperty("id").GetString();
            if (string.IsNullOrEmpty(id) || id.Length > 100) throw new InvalidDataException("请求标识无效。");
            operation = request.GetProperty("op").GetString();
            if (installingUpdate && operation is not ("status" or "shutdown"))
                throw new InvalidOperationException("应用正在退出。");
            tracksWork = operation is not ("updates" or "status" or "shutdown");
            if (tracksWork) activeRequests++;
            if (deletingAccount && operation is not ("shutdown" or "status"))
                throw new InvalidOperationException("正在注销 TermLume 账号，请稍候。");
            if (shuttingDown && operation != "shutdown") throw new OperationCanceledException("应用正在退出。");
            var payload = request.GetProperty("payload");
            var protectedOperation = operation is not ("authStatus" or "authLogin" or "authCancel" or "authLogout" or "status" or "shutdown");
            var sessionOperation = operation is "input" or "resize" or "ack" or "disconnect" or "sftpCancel" or "sftpPause" or "sftpDisconnect";
            var generation = protectedOperation ? await RequireAuthenticationAsync(sessionOperation) : CurrentGeneration;
            requestGeneration = generation;
            if (protectedOperation && !sessionOperation) { await EnsureWorkspaceAsync(generation); RequireAuthenticationGeneration(generation); }
            object? result = operation switch
            {
                "authStatus" => new { authentication = await RefreshAuthenticationAsync(), language = workspace.Preferences.Language },
                "authLogin" => await LoginAsync(payload.TryGetProperty("useOtherAccount", out var other) && other.GetBoolean()),
                "authCancel" => CancelLogin(),
                "authLogout" => await LogoutAsync(),
                "copy" => await CopyAsync(payload),
                "paste" => await host.RequestAsync<string>("paste"),
                "pickKey" => await host.RequestAsync<string>("pickKey"),
                "workspace" => await RefreshWorkspaceAsync(generation),
                "workspaceSync" => SynchronizationState(),
                "connectionSettings" => ConfigureConnections(payload),
                "connectionRoute" => ConfigureRoute(payload),
                "agentKeys" => await SshAgent.ListKeysAsync(accountCancellation.Token),
                "sshCredentials" => ManageCredentials(payload),
                "localSecurity" => LocalSecurity(payload),
                "forwardTemplates" => ConfigureForwardTemplates(payload),
                "profileSync" => await SyncProfileAsync(payload, generation),
                "workspaceConflicts" => await ReviewConflictsAsync(payload, generation),
                "sftpPlaces" => ConfigureSftpPlaces(payload),
                "terminalLayout" => ConfigureTerminalLayout(payload),
                "workspaceDisplay" => ConfigureDisplay(payload),
                "monitor" => await MonitorAsync(payload, generation),
                "forwarding" => await HandleForwardingAsync(payload, generation),
                "updates" => await HandleUpdatesAsync(payload, generation),
                "diagnostics" => await HandleDiagnosticsAsync(payload, generation),
                "workspaceAdmin" => await AdministerWorkspaceAsync(payload, generation),
                "selectWorkspace" => await SelectWorkspaceAsync(payload, generation, selected => requestGeneration = selected),
                "retryPendingChanges" => await RefreshWorkspaceAsync(generation),
                "discardPendingChanges" => await DiscardPendingChangesAsync(generation),
                "exportWorkspace" => await ExportWorkspaceAsync(generation),
                "importWorkspace" => await ImportWorkspaceFileAsync(generation),
                "adoptTrustReference" => await AdoptTrustReferenceAsync(payload, generation),
                "importLegacyWorkspace" => await ImportLegacyWorkspaceAsync(generation),
                "knownHosts" => KnownHosts.Entries(),
                "logs" => activityLog.Snapshot(),
                "clearLogs" => activityLog.Clear(),
                "exportLogs" => await ExportLogsAsync(payload),
                "saveGroup" => synchronization.Enabled ? await ChangeWorkspaceAsync(operation, payload, generation) : SaveGroup(payload),
                "saveHost" => synchronization.Enabled ? await ChangeWorkspaceAsync(operation, payload, generation) : SaveHost(payload),
                "deleteHost" => synchronization.Enabled ? await ChangeWorkspaceAsync(operation, payload, generation) : DeleteHost(payload.GetProperty("id").GetString()!),
                "favorite" => synchronization.Enabled ? await ChangeWorkspaceAsync(operation, payload, generation) : ToggleFavorite(payload.GetProperty("id").GetString()!),
                "saveSnippet" => synchronization.Enabled ? await ChangeWorkspaceAsync(operation, payload, generation) : SaveSnippet(payload),
                "deleteSnippet" => synchronization.Enabled ? await ChangeWorkspaceAsync(operation, payload, generation) : DeleteSnippet(payload.GetProperty("id").GetString()!),
                "preferences" => synchronization.Enabled ? await ChangeWorkspaceAsync(operation, payload, generation) : SavePreferences(payload),
                "forgetKey" => ForgetKey(payload.GetProperty("endpoint").GetString()!),
                "connect" => await ConnectAsync(payload),
                "disconnect" => await DisconnectAsync(payload.GetProperty("sessionId").GetString()!),
                "input" => WriteInput(payload),
                "resize" => Resize(payload),
                "ack" => Acknowledge(payload),
                "status" => Status,
                "shutdown" => await ShutdownAsync(),
                "sftpDropUpload" => await StartDroppedUploadsAsync(payload, nativePaths ?? []),
                _ when operation?.StartsWith("sftp", StringComparison.Ordinal) == true => await HandleSftpAsync(operation, payload),
                _ => throw new InvalidOperationException("未知操作。")
            };
            // SSH 建连成功后同步最近连接时，IAM 可能刚好进入重试。已建立的会话仍应交给前端。
            if (protectedOperation && result is not AccountDeletionResult)
                RequireAuthenticationGeneration(requestGeneration.Value, sessionOperation || operation == "connect");
            host.Send(new { type = "reply", id, ok = true, result });
        }
        catch (Exception exception)
        {
            var activeGeneration = CurrentGeneration;
            var staleWorkspace = authentication.State.IsAuthenticated && !signingOut && requestGeneration is { } previous && previous >= authenticationContextGeneration && previous != activeGeneration;
            if (exception is WorkspaceAccessException) await HandleAccessFailureAsync(requestGeneration);
            var failure = operation is "connect" or "sftpConnect" && !staleWorkspace &&
                requestGeneration == activeGeneration && !signingOut && authentication.State is { IsAuthenticated: true, ValidationPending: false }
                ? ConnectionFailure.Classify(exception) : null;
            host.Send(new { type = "reply", id, ok = false, error = staleWorkspace ? "工作区已切换，请重试。" : failure?.Message ?? UserMessages.From(exception, operation),
                language = operation == "authStatus" ? Localization.Language : null,
                retryable = failure?.Retryable ?? false, connectionError = failure?.Code,
                errorCode = staleWorkspace || exception is WorkspaceContextChangedException ? "workspace_changed" : exception is AccountRequiredException or WorkspaceAccessException ? "authentication_required" : exception is WorkspaceConflictException ? "workspace_conflict" : exception is WorkspacePermissionException ? "workspace_forbidden" : null });
        }
        finally
        {
            if (tracksWork) activeRequests--;
            NotifyValidationChange();
        }
    }

    private ConnectionSettings ConfigureConnections(JsonElement payload)
    {
        if (!payload.TryGetProperty("settings", out var settings)) return connectionSettings;
        var next = ConnectionSettings.Parse(settings);
        next.Save(store.DirectoryPath);
        return connectionSettings = next;
    }

    private Task<bool> CopyAsync(JsonElement payload)
    {
        if (!payload.TryGetProperty("text", out var value) || value.ValueKind != JsonValueKind.String ||
            value.GetString() is not { Length: <= 1024 * 1024 } text)
            throw new InvalidDataException("剪贴板文本无效或过长。");
        return host.RequestAsync<bool>("copy", new { text, clearAfter = ClipboardDelay() });
    }

    private void ShowSecurityNotice(string message, string title) => host.RequestAsync<bool>("securityNotice", new { title, message }).GetAwaiter().GetResult();
    private void Post(object message) { if (!shuttingDown && !signingOut && authentication.State.IsAuthenticated) host.Send(message); }

    public async Task<bool> ShutdownAsync()
    {
        if (shuttingDown) return true;
        shuttingDown = true;
        authenticationTimer.Dispose();
        accountCancellation.Cancel();
        synchronization.Dispose();
        // 关闭窗口不能打断一次性刷新凭据的轮换。传输与连接仍可并行结束。
        ValueTask closingAuthentication = default;
        if (authentication is IAsyncDisposable asyncAuthentication) closingAuthentication = asyncAuthentication.DisposeAsync();
        else authentication.Dispose();
        foreach (var id in sessionActivity.Keys.ToArray()) EndSessionActivity(id, "connection.disconnected", "应用退出，SSH 连接已关闭。");
        var transfers = transferJobs.Values.ToArray();
        // Exit asks the transfer loop to stop at a confirmed block. Explicit cancellation
        // and sign-out still discard partial data instead of leaving a restartable upload.
        foreach (var job in transfers)
        {
            if (job.Pausable && !job.Cancellation.IsCancellationRequested && checkpointStore is not null &&
                (job.Status is "running" or "verifying" || job.Transfer.CanResume))
            {
                job.PauseOnExit = true;
                job.Transfer.PauseRequested = true;
            }
            else job.Cancellation.Cancel();
        }
        try { await Task.WhenAll(transfers.Select(job => job.Completion)).WaitAsync(TimeSpan.FromSeconds(10)); }
        catch (TimeoutException) { }
        await closingAuthentication;
        Record("application.stopped", "TermLume 已退出。", category: "application");
        var ssh = sessions.Values.ToArray();
        var sftp = sftpSessions.Values.ToArray();
        sessions.Clear();
        sftpSessions.Clear();
        ClearSftpResumes();
        await Task.Run(() =>
        {
            foreach (var session in ssh) session.Dispose();
            foreach (var session in sftp) session.Dispose();
        });
        return true;
    }

    private Workspace SaveGroup(JsonElement payload)
    {
        var name = payload.GetProperty("name").GetString()?.Trim() ?? "";
        if (name.Length is < 1 or > 80) throw new InvalidDataException("请填写分组名称，最多 80 个字符。");
        if (workspace.Groups.Contains(name, StringComparer.Ordinal)) throw new InvalidDataException("该分组已存在，请使用其他名称。");
        workspace.Groups.Add(name);
        store.Save(workspace);
        return workspace;
    }

    private Workspace SaveHost(JsonElement payload)
    {
        var host = payload.Deserialize<HostProfile>(WorkspaceStore.JsonOptions) ?? throw new InvalidDataException("主机信息无效。");
        host.Name = host.Name.Trim();
        host.Address = host.Address.Trim().Trim('[', ']');
        host.Username = host.Username.Trim();
        host.Group = string.IsNullOrWhiteSpace(host.Group) ? "未分组" : host.Group.Trim();
        if (host.Name.Length is < 1 or > 100 || host.Address.Length is < 1 or > 255 || host.Username.Length is < 1 or > 100)
            throw new InvalidDataException("请填写主机名称、地址和用户名，并检查长度。");
        if (host.Address.Any(char.IsWhiteSpace) || host.Address.Contains('/') || host.Port is < 1 or > 65535)
            throw new InvalidDataException("主机地址或端口无效，请勿包含协议前缀或路径。");
        if (host.AuthType is not ("password" or "key")) throw new InvalidDataException("认证方式无效。");
        if (host.AuthType == "key" && !File.Exists(host.PrivateKeyPath)) throw new InvalidDataException("请选择有效的私钥文件。");
        if (host.Group.Length > 80 || host.Note.Length > 2000) throw new InvalidDataException("分组或备注过长。");
        var index = workspace.Hosts.FindIndex(item => item.Id == host.Id);
        if (index >= 0)
        {
            host.LastConnectedAt = workspace.Hosts[index].LastConnectedAt;
            workspace.Hosts[index] = host;
        }
        else
        {
            host.Id = Guid.NewGuid().ToString("N");
            workspace.Hosts.Add(host);
        }
        store.Save(workspace);
        return workspace;
    }

    private Workspace DeleteHost(string id)
    {
        workspace.Hosts.RemoveAll(host => host.Id == id);
        store.Save(workspace);
        return workspace;
    }

    private Workspace ToggleFavorite(string id)
    {
        var host = GetHost(id);
        host.Favorite = !host.Favorite;
        store.Save(workspace);
        return workspace;
    }

    private HostProfile GetHost(string id) => workspace.Hosts.Find(host => host.Id == id) ?? throw new InvalidDataException("主机不存在。");

    private const string TargetChanged = "主机连接配置已更改，请核对后重新连接。";
    private static (string, string, int, string, string, string) ConnectionTarget(HostProfile host) =>
        (host.Id, host.Address, host.Port, host.Username, host.AuthType, host.PrivateKeyPath);

    private HostProfile GetConnectionHost(JsonElement payload)
    {
        var host = GetHost(payload.GetProperty("hostId").GetString()!);
        if (payload.TryGetProperty("expectedTarget", out var expected) &&
            (expected.Deserialize<HostProfile>(WorkspaceStore.JsonOptions) is not { } snapshot ||
             ConnectionTarget(snapshot) != ConnectionTarget(host))) throw new InvalidOperationException(TargetChanged);
        return host;
    }

    private Workspace SaveSnippet(JsonElement payload)
    {
        var snippet = payload.Deserialize<Snippet>(WorkspaceStore.JsonOptions) ?? throw new InvalidDataException("代码片段无效。");
        snippet.Name = snippet.Name.Trim();
        snippet.Group = snippet.Group?.Trim() ?? "";
        if (snippet.Group.Length > 80 || snippet.Group.Any(c => char.IsControl(c) || char.GetUnicodeCategory(c) == System.Globalization.UnicodeCategory.Format))
            throw new InvalidDataException("片段分组名称无效或超过 80 个字符。");
        if (snippet.Name.Length is < 1 or > 100 || snippet.Command.Length is < 1 or > 20000)
            throw new InvalidDataException("请填写名称与命令，命令最多 20,000 字符。");
        var index = workspace.Snippets.FindIndex(item => item.Id == snippet.Id);
        if (index >= 0) workspace.Snippets[index] = snippet;
        else { snippet.Id = Guid.NewGuid().ToString("N"); workspace.Snippets.Add(snippet); }
        store.Save(workspace);
        return workspace;
    }

    private Workspace DeleteSnippet(string id)
    {
        workspace.Snippets.RemoveAll(snippet => snippet.Id == id);
        store.Save(workspace);
        return workspace;
    }

    private Workspace SavePreferences(JsonElement payload)
    {
        var preferences = payload.Deserialize<Preferences>(WorkspaceStore.JsonOptions) ?? new Preferences();
        preferences = PreferenceSettings.Normalize(preferences, strict: true);
        var previous = workspace.Preferences;
        workspace.Preferences = preferences;
        // 先确认持久化成功，再切换原生语言；失败时恢复旧偏好，避免界面与磁盘状态不一致。
        try { store.Save(workspace); }
        catch { workspace.Preferences = previous; throw; }
        Localization.Language = preferences.Language;

        return workspace;
    }

    private Workspace ForgetKey(string endpoint)
    {
        var entry = KnownHosts.Entries().Find(item => item.Endpoint == endpoint);
        if (entry is null || !KnownHosts.Forget(endpoint)) throw new InvalidDataException("信任记录不存在，请刷新列表。");
        Record("hostkey.removed", "已手动移除服务器信任，下次连接需要重新核验。", level: "warning", category: "security",
            details: new() { ["endpoint"] = entry.Endpoint, ["fingerprint"] = entry.Fingerprint }, server: entry);
        NotifyKnownHosts();
        return workspace;
    }

    private async Task<object> ConnectAsync(JsonElement payload)
    {
        var generation = CurrentGeneration;
        var host = GetConnectionHost(payload);
        var sessionId = payload.GetProperty("sessionId").GetString()!;
        if (sessionActivity.Count >= 12) throw new InvalidOperationException("最多同时打开 12 个连接，请先关闭不再使用的会话。");
        if (!Guid.TryParse(sessionId, out _) || sessionActivity.ContainsKey(sessionId)) throw new InvalidDataException("会话标识无效。");
        Record("connection.started", "开始建立 SSH 连接。", host, sessionId);
        var connectionActivity = new SessionActivity(host);
        sessionActivity.Add(sessionId, connectionActivity);
        try
        {
            using var pending = CancellationTokenSource.CreateLinkedTokenSource(accountCancellation.Token);
            connectionActivity.Pending = pending;
            try { return await ConnectViaRouteAsync(host, payload, generation, sessionId, false, ConnectAttemptAsync, pending.Token); }
            finally { connectionActivity.Pending = null; }
        }
        catch (Exception exception)
        {
            if (sessionActivity.GetValueOrDefault(sessionId) == connectionActivity)
            {
                sessionActivity.Remove(sessionId);
                if (!shuttingDown && generation == CurrentGeneration)
                    Record(exception is OperationCanceledException ? "connection.cancelled" : "connection.failed",
                        exception is OperationCanceledException ? "连接已取消。" : exception is SshAuthenticationException ? "SSH 认证失败，请检查用户名、密码或私钥。" : "连接未能完成，请检查网络、服务器、认证配置或本地文件权限。",
                        host, sessionId, exception is OperationCanceledException ? "info" : "error", details: new() { ["errorType"] = exception.GetType().Name });
            }
            throw;
        }

        async Task<object> ConnectAttemptAsync(SshLogin login, SshTransport? transport)
        {
            if (connectionActivity.Closed || sessions.Count >= 12) throw new OperationCanceledException("连接已取消或会话数量已达上限。");
            var session = new SshSession(host, login.Secret, key => VerifyHostKey(host, key, sessionId, generation), connectionSettings, transport, login);
            sessions.Add(sessionId, session);
            session.Connected += () => Dispatcher.Invoke(() =>
            {
                if (shuttingDown || sessions.GetValueOrDefault(sessionId) != session) return;
                connectionActivity.ConnectedAt = DateTimeOffset.UtcNow;
                Record("connection.connected", "SSH 连接成功，交互式终端已就绪。", host, sessionId);
                Post(new { type = "connected", sessionId });
            });
            session.Output += text =>
            {
                if (shuttingDown) return;
                Dispatcher.Invoke(() =>
                {
                    if (sessions.GetValueOrDefault(sessionId) == session && generation == CurrentGeneration)
                        Post(new { type = "output", sessionId, data = text });
                });
            };
            session.Ended += error => Dispatcher.BeginInvoke(() =>
            {
                // 多次尝试共用同一标签。旧连接的延迟回调不能关闭新连接。
                if (sessions.GetValueOrDefault(sessionId) != session || connectionActivity.ConnectedAt is null) return;
                sessions.Remove(sessionId);
                EndSessionActivity(sessionId, "connection.ended", error is null ? "远端已关闭 SSH 连接。" : "SSH 连接异常中断，请检查网络和服务器状态。", error is null ? "info" : "warning");
                Post(new { type = "ended", sessionId, error, retryable = session.Failure?.Retryable ?? false, connectionError = session.Failure?.Code });
            });
            try
            {
                await session.ConnectAsync(Dimension(payload, "columns", 120), Dimension(payload, "rows", 30));
                RequireAuthenticationGeneration(generation);
                if (sessions.GetValueOrDefault(sessionId) != session) throw new OperationCanceledException("连接已取消。");
                host.LastConnectedAt = DateTimeOffset.Now;
                store.Save(workspace);
                await RecordRecentConnectionAsync(host.Id, generation);
                return new { workspace };
            }
            catch (Exception error)
            {
                if (sessions.GetValueOrDefault(sessionId) == session) sessions.Remove(sessionId);
                await Task.Run(session.Dispose);
                if (connectionActivity.Closed && error is PasswordRejectedException) throw new OperationCanceledException("连接已取消。");
                throw;
            }
        }
    }

    // SSH 与 SFTP 共用身份核验；首次信任需用户确认，已保存指纹变化时直接阻止连接。
    private bool VerifyHostKey(HostProfile host, HostKeyEventArgs key, string sessionId, long generation)
    {
        if (shuttingDown || signingOut || !authentication.State.IsAuthenticated || authentication.State.ValidationPending) return false;
        return Dispatcher.Invoke(() =>
        {
            if (shuttingDown || signingOut || !authentication.State.IsAuthenticated || authentication.State.ValidationPending || generation != CurrentGeneration) return false;
            var endpoint = KnownHostRegistry.Endpoint(host, key.HostKeyName);
            var fingerprint = "SHA256:" + key.FingerPrintSHA256;
            var status = KnownHosts.Verify(host, key.HostKeyName, fingerprint);
            if (status == HostKeyStatus.AlgorithmChanged)
            {
                Record("hostkey.algorithmChanged", "已有服务器提供了未信任的密钥算法，连接已阻止。", host, sessionId, level: "error", category: "security",
                    details: new() { ["endpoint"] = endpoint, ["receivedFingerprint"] = fingerprint });
                ShowSecurityNotice(Localization.Text("{0}:{1} 已有服务器信任记录，但本次提供了未信任的密钥算法：{2}。\n\n当前指纹：{3}\n\n连接已阻止，不会作为首次连接重新信任。请联系管理员核验，并在「已知主机」中显式更新该服务器的信任记录。", host.Address, host.Port, key.HostKeyName, fingerprint), Localization.Text("服务器身份发生变化"));
                return false;
            }
            if (status != HostKeyStatus.Unknown)
            {
                NotifyKnownHosts();
                if (status == HostKeyStatus.Trusted)
                {
                    Record("hostkey.verified", "服务器指纹与已保存的信任记录一致。", host, sessionId, category: "security", details: new() { ["endpoint"] = endpoint, ["fingerprint"] = fingerprint });
                    return true;
                }
                var known = workspace.KnownHosts[endpoint];
                Record("hostkey.changed", "服务器指纹发生变化，连接已阻止。请通过可信渠道核验。", host, sessionId, level: "error", category: "security",
                    details: new() { ["endpoint"] = endpoint, ["savedFingerprint"] = known, ["receivedFingerprint"] = fingerprint });
                ShowSecurityNotice(Localization.Text("{0} 的服务器指纹与保存的记录不一致。\n\n当前：{1}\n已保存：{2}\n\n连接已阻止。请联系管理员核验，不要盲目信任新指纹。", host.Address, fingerprint, known), Localization.Text("服务器身份发生变化"));
                return false;
            }
            var answer = this.host.RequestAsync<bool>("trustHost", new { message = Localization.Text("首次连接到 {0}:{1}\n\n算法：{2}\n指纹：{3}\n\n请通过可信渠道向管理员核对指纹。确认信任并保存吗？", host.Address, host.Port, key.HostKeyName, fingerprint), title = Localization.Text("确认 SSH 服务器身份") }).GetAwaiter().GetResult();
            if (shuttingDown || signingOut || !authentication.State.IsAuthenticated || authentication.State.ValidationPending || generation != CurrentGeneration) return false;
            if (!answer)
            {
                Record("hostkey.rejected", "用户未确认服务器指纹，连接已阻止。", host, sessionId, level: "warning", category: "security", details: new() { ["endpoint"] = endpoint, ["fingerprint"] = fingerprint });
                return false;
            }
            KnownHosts.Trust(host, key.HostKeyName, fingerprint);
            Record("hostkey.trusted", "用户确认并保存了首次连接的服务器指纹。", host, sessionId, category: "security", details: new() { ["endpoint"] = endpoint, ["fingerprint"] = fingerprint });
            NotifyKnownHosts();
            return true;
        });
    }

    private async Task<bool> DisconnectAsync(string sessionId)
    {
        EndSessionActivity(sessionId, "connection.disconnected", "用户主动断开 SSH 连接。");
        // 等待后台清理后再回复，避免用户立即重连时上一会话的本地转发仍在监听。
        if (sessions.Remove(sessionId, out var session)) await Task.Run(session.Dispose);
        return true;
    }

    private bool WriteInput(JsonElement payload)
    {
        if (!sessions.TryGetValue(payload.GetProperty("sessionId").GetString()!, out var session)) throw new InvalidOperationException("会话已断开。");
        if (!session.Write(payload.GetProperty("data").GetString() ?? "")) throw new InvalidOperationException("输入队列已满，请稍后重试。");
        return true;
    }

    private bool Resize(JsonElement payload)
    {
        if (sessions.TryGetValue(payload.GetProperty("sessionId").GetString()!, out var session)) session.Resize(Dimension(payload, "columns", 120), Dimension(payload, "rows", 30));
        return true;
    }

    private bool Acknowledge(JsonElement payload)
    {
        if (sessions.TryGetValue(payload.GetProperty("sessionId").GetString()!, out var session)) session.AcknowledgeOutput();
        return true;
    }

    private static uint Dimension(JsonElement payload, string name, uint fallback) => payload.TryGetProperty(name, out var dimension) && dimension.TryGetUInt32(out var value) ? Math.Clamp(value, 2, 1000) : fallback;
}
