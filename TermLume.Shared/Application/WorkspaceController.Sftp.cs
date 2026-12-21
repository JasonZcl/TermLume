using System.Diagnostics;
using System.IO;
using System.Text.Json;

using TermLume.Shared.Services;


namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    // SFTP 拥有独立会话和任务集合，断开文件传输连接不会关闭 SSH 终端。
    private readonly Dictionary<string, SftpSession> sftpSessions = [];
    private readonly Dictionary<string, TransferJob> transferJobs = [];
    private readonly Dictionary<string, SftpIdentity> sftpIdentities = [];
    private readonly Dictionary<string, SftpCheckpoint> sftpResumes = [];
    private sealed record SftpIdentity(Endpoint Target, Route? Route, string TrustEndpoint, string Fingerprint, DateTimeOffset? TrustedAt);
    private const string ResumeUnavailable = "此断点已失效，请重新传输。";
    private const string IdentityChanged = "连接目标或服务器信任已变化，无法使用此断点。";
    private LocalFileBrowser? localFiles;

    private sealed class TransferJob
    {
        public string Id { get; } = Guid.NewGuid().ToString("N");
        public required string SessionId { get; init; }
        public required string Name { get; set; }
        public required string HostId { get; init; }
        public bool Persistent { get; set; }
        public bool Verified { get; set; }
        public string? VerifiedHash { get; set; }
        public bool Renamed { get; set; }
        public string Conflict => Transfer.Conflict;
        public bool Pausable => Transfer.SupportsResume;
        public string? TargetPath => OverwriteTarget(Transfer);
        [System.Text.Json.Serialization.JsonIgnore]
        public SftpTransfer Transfer { get; init; } = null!;
        [System.Text.Json.Serialization.JsonIgnore]
        public bool PauseOnExit { get; set; }
        public required string Direction { get; init; }
        public bool Directory { get; init; }
        public int FilesDone { get; set; }
        public int FilesTotal { get; set; }
        public string Status { get; set; } = "queued";
        public long Bytes { get; set; }
        public long Total { get; set; }
        public bool Resumable { get; set; }
        public string? Error { get; set; }
        [System.Text.Json.Serialization.JsonIgnore]
        public Task Completion { get; set; } = Task.CompletedTask;
        [System.Text.Json.Serialization.JsonIgnore]
        public CancellationTokenSource Cancellation { get; } = new();
    }

    private async Task<object?> HandleSftpAsync(string operation, JsonElement payload)
    {
        var generation = CurrentGeneration;
        if (operation == "sftpConnect") return await ConnectSftpAsync(payload);
        if (operation == "sftpDefaultLocal")
        {
            var previousBrowser = localFiles;
            var browser = LocalFileBrowser.ForComputer();
            var listing = await Task.Run(() => browser.List(browser.Root));
            RequireAuthenticationGeneration(generation);
            // 默认磁盘列表异步返回时，不能覆盖用户刚刚通过对话框选择的目录作用域。
            if (ReferenceEquals(localFiles, previousBrowser)) localFiles = browser;
            return listing;
        }
        if (operation == "sftpPickLocal")
        {
            var selected = await host.RequestAsync<string>("pickFolder", new { title = Localization.Text("选择 SFTP 本地文件夹") });
            RequireAuthenticationGeneration(generation);
            if (selected is null || shuttingDown) return null;
            var browser = new LocalFileBrowser(selected);
            var listing = await Task.Run(() => browser.List(browser.Root));
            RequireAuthenticationGeneration(generation);
            localFiles = browser;
            return listing;
        }
        if (operation == "sftpLocalList")
        {
            var browser = localFiles ?? throw new InvalidOperationException("请先选择本地文件夹。");
            var path = payload.GetProperty("path").GetString()!;
            return await Task.Run(() => browser.List(path));
        }
        if (operation == "sftpCheckpoints") return ListSftpCheckpoints();
        if (operation == "sftpPause") return PauseSftpTransfer(payload.GetProperty("id").GetString()!);
        if (operation == "sftpForgetCheckpoint")
        {
            if (payload.EnumerateObject().Count() != 1) throw new InvalidOperationException(ResumeUnavailable);
            ConsumeSftpCheckpoint(payload.GetProperty("id").GetString()!);
            return true;
        }
        if (operation == "sftpCancel")
        {
            if (transferJobs.TryGetValue(payload.GetProperty("id").GetString()!, out var job)) job.Cancellation.Cancel();
            return true;
        }
        var sessionId = payload.GetProperty("sessionId").GetString()!;
        if (operation == "sftpDisconnect") return DisconnectSftp(sessionId);
        if (!sftpSessions.TryGetValue(sessionId, out var session)) throw new InvalidOperationException("SFTP 会话已断开，请重新连接。");
        if (operation is "sftpResume" or "sftpDiscard")
            return await HandleCheckpointAsync(sessionId, session, payload, operation == "sftpDiscard");
        var remotePath = payload.GetProperty("path").GetString() ?? "";
        if (operation == "sftpEditor")
        {
            if (transferJobs.Values.Any(job => job.SessionId == sessionId)) throw new InvalidOperationException("请等待当前传输结束或取消传输后再修改远端文件。");
            var result = await session.EditorAsync(remotePath, payload);
            RequireAuthenticationGeneration(generation);
            // 仅记录成功提交的操作类别。路径、正文、权限值和校验票据不得进入活动日志。
            var action = payload.GetProperty("action").GetString();
            if (action is "save" or "chmod")
                Record("sftp.fileChanged", action == "save" ? "已保存 SFTP 远端文本文件。" : "已修改 SFTP 远端权限。",
                    session.Host, sessionId, details: new() { ["operation"] = action });
            return result;
        }
        if (operation == "sftpList") return await session.ListAsync(remotePath);
        if (operation == "sftpTransfer") return StartTransfer(sessionId, session, payload);
        if (operation == "sftpMutate")
        {
            if (transferJobs.Values.Any(job => job.SessionId == sessionId)) throw new InvalidOperationException("请等待当前传输结束或取消传输后再修改远端文件。");
            var action = payload.GetProperty("action").GetString()!;
            var name = payload.TryGetProperty("name", out var value) ? value.GetString() : null;
            await session.MutateAsync(action, remotePath, name);
            RequireAuthenticationGeneration(generation);
            Record("sftp.fileChanged", action switch { "mkdir" => "已创建 SFTP 远端文件夹。", "rename" => "已重命名 SFTP 远端项目。", _ => "已删除 SFTP 远端项目。" }, session.Host, sessionId, details: new() { ["operation"] = action });
            return true;
        }
        throw new InvalidOperationException("未知 SFTP 操作。");
    }

    private async Task<object> ConnectSftpAsync(JsonElement payload)
    {
        var generation = CurrentGeneration;
        if (sftpSessions.Count >= 4) throw new InvalidOperationException("最多同时打开 4 个 SFTP 连接。");
        var host = GetConnectionHost(payload);
        var route = ParseRoute(host, payload);
        var id = Guid.NewGuid().ToString("N");
        Record("sftp.connecting", "开始建立 SFTP 连接。", host, id);
        try
        {
            return await ConnectViaRouteAsync(host, payload, generation, id, true, ConnectAttemptAsync, accountCancellation.Token);
        }
        catch (OperationCanceledException)
        {
            if (!shuttingDown && generation == CurrentGeneration)
                Record("sftp.cancelled", "用户取消 SFTP 认证。", host, id, level: "warning");
            throw;
        }
        catch
        {
            if (!shuttingDown && generation == CurrentGeneration)
                Record("sftp.failed", "SFTP 连接失败或已取消，请检查凭据、服务器 SFTP 支持及网络。", host, id, level: "error");
            throw;
        }

        async Task<object> ConnectAttemptAsync(SshLogin login, SshTransport? transport)
        {
            if (sftpSessions.Count >= 4) throw new OperationCanceledException("连接已取消或会话数量已达上限。");
            var session = new SftpSession(host, login.Secret, key => VerifyHostKey(host, key, id, generation), connectionSettings, transport, login);
            var connected = false;
            var ended = false;
            session.Ended += () => Dispatcher.BeginInvoke(() =>
            {
                ended = true;
                if (shuttingDown || !connected || sftpSessions.GetValueOrDefault(id) != session) return;
                DisconnectSftp(id, interrupted: true);
                Record("sftp.connectionLost", "SFTP 连接意外断开，请在传输队列查看中断的任务。", host, id, level: "error");
                Post(new { type = "sftpEnded", sessionId = id, error = session.Failure?.Message ?? "SFTP 连接已断开，请重新连接。",
                    retryable = session.Failure?.Retryable ?? false, connectionError = session.Failure?.Code });
            });
            sftpSessions.Add(id, session);
            try
            {
                var listing = await session.ConnectAsync();
                RequireAuthenticationGeneration(generation);
                if (ended) throw new IOException("SFTP 连接已断开，请重新连接。");
                if (sftpSessions.GetValueOrDefault(id) != session) throw new OperationCanceledException();
                if (session.TrustEndpoint is not { } endpoint || session.Fingerprint is not { } fingerprint)
                    throw new InvalidOperationException(IdentityChanged);
                sftpIdentities[id] = new(Endpoint.From(host), route, endpoint, fingerprint,
                    workspace.KnownHostDetails.GetValueOrDefault(endpoint)?.FirstTrustedAt);
                connected = true;
                Record("sftp.connected", "SFTP 连接成功。", host, id);
                return new { sessionId = id, hostId = host.Id, listing };
            }
            catch
            {
                if (sftpSessions.GetValueOrDefault(id) == session) sftpSessions.Remove(id);
                sftpIdentities.Remove(id);
                session.Dispose();
                throw;
            }
        }
    }

    private object StartTransfer(string sessionId, SftpSession session, JsonElement payload)
    {
        if (payload.EnumerateObject().Any(item => item.Name is not ("sessionId" or "direction" or "path" or "localPath" or "directory" or "conflict" or "confirmOverwrite")) ||
            payload.TryGetProperty("directory", out var flag) && flag.ValueKind is not (JsonValueKind.False or JsonValueKind.True))
            throw new InvalidDataException("操作参数无效。");
        var folder = payload.TryGetProperty("directory", out var kind) && kind.GetBoolean();
        var conflict = ConflictPolicy(payload, folder);
        if (transferJobs.Count >= 100) throw new InvalidOperationException("传输队列最多 100 个文件，请等待任务结束。");
        var browser = localFiles ?? throw new InvalidOperationException("请先选择本地文件夹。");
        var upload = payload.GetProperty("direction").GetString() switch
        {
            "upload" => true, "download" => false, _ => throw new InvalidDataException("无效的传输方向。")
        };
        var remotePath = payload.GetProperty("path").GetString() ?? "";
        var localPath = payload.GetProperty("localPath").GetString() ?? "";
        if (folder && !remotePath.StartsWith('/')) throw new InvalidDataException("请使用完整远端路径。");
        if (upload)
        {
            localPath = browser.Validate(localPath);
            if (folder && (!Directory.Exists(localPath) || string.IsNullOrEmpty(Path.GetFileName(localPath))))
                throw new InvalidDataException("请选择普通文件夹，不能传输磁盘根目录。");
            if (!folder)
            {
                var file = new FileInfo(localPath);
                if (!file.Exists || (file.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
                    throw new InvalidDataException("仅支持上传普通文件。");
            }
            remotePath = SftpSession.Join(remotePath, Path.GetFileName(localPath));
        }
        else
        {
            var name = SftpSession.Name(remotePath[(remotePath.LastIndexOf('/') + 1)..]);
            localPath = browser.Destination(localPath, name);
        }
        return QueueTransfer(sessionId, session, new(CurrentGeneration, sftpIdentities[sessionId], browser,
            new SftpTransfer(upload, localPath, remotePath, true, folder, conflict)));
    }

    private async Task<object> StartDroppedUploadsAsync(JsonElement payload, IReadOnlyList<string> nativePaths)
    {
        var generation = CurrentGeneration;
        var sessionId = payload.GetProperty("sessionId").GetString()!;
        if (!sftpSessions.TryGetValue(sessionId, out var session)) throw new InvalidOperationException("SFTP 会话已断开，请重新连接。");
        if (nativePaths.Count == 0 || nativePaths.Count > 100 - transferJobs.Count)
            throw new InvalidOperationException("请选择文件；传输队列最多容纳 100 个活动任务。");
        var conflict = ConflictPolicy(payload);
        var directory = payload.GetProperty("path").GetString()!;
        var paths = nativePaths.ToArray();
        var files = await Task.Run(() => paths.Select(source =>
        {
            var browser = LocalFileBrowser.ForDroppedFile(source);
            var path = browser.Validate(source);
            var name = Path.GetFileName(path);
            return (Browser: browser, Path: path, Name: name, Remote: SftpSession.Join(directory, name));
        }).ToArray());
        RequireAuthenticationGeneration(generation);
        if (files.Select(file => file.Name).Distinct(StringComparer.Ordinal).Count() != files.Length)
            throw new InvalidDataException("拖入的文件包含重复名称，请分开上传。");
        // 文件检查期间用户可能已断开连接或增加任务；整批入队前再次核验会话和容量。
        if (shuttingDown || !sftpSessions.TryGetValue(sessionId, out var current) || !ReferenceEquals(session, current))
            throw new OperationCanceledException("SFTP 会话已断开，请重新连接。");
        if (files.Length > 100 - transferJobs.Count) throw new InvalidOperationException("传输队列最多 100 个文件，请等待任务结束。");
        // 系统拖放授权仅用于本次上传。再次发送必须重新拖入原文件。
        return files.Select(file => QueueTransfer(sessionId, session, new(generation, sftpIdentities[sessionId], file.Browser,
            new SftpTransfer(true, file.Path, file.Remote, false, conflict: conflict)))).ToArray();
    }

    private async Task<object> HandleCheckpointAsync(string sessionId, SftpSession session, JsonElement payload, bool discard)
    {
        if (payload.EnumerateObject().Any(item => item.Name is not ("sessionId" or "id" or "confirmOverwrite")) ||
            !payload.TryGetProperty("id", out var value) ||
            value.GetString() is not { } id || !sftpResumes.TryGetValue(id, out var checkpoint) ||
            checkpoint.Generation != CurrentGeneration || !checkpoint.Transfer.CanResume)
            throw new InvalidOperationException(ResumeUnavailable);
        if (!sftpIdentities.TryGetValue(sessionId, out var identity) || identity.Target.Id != checkpoint.HostId ||
            ProfileDigest(identity) != checkpoint.IdentityDigest) throw new InvalidOperationException(IdentityChanged);
        var target = identity.Target;
        if (Endpoint.From(GetHost(target.Id)) != target ||
            ReadRoutes().GetValueOrDefault(target.Id) != identity.Route ||
            workspace.KnownHosts.GetValueOrDefault(identity.TrustEndpoint) != identity.Fingerprint ||
            workspace.KnownHostDetails.GetValueOrDefault(identity.TrustEndpoint)?.FirstTrustedAt != identity.TrustedAt)
            throw new InvalidOperationException(IdentityChanged);

        var transfer = checkpoint.Transfer;
        if (!discard && transfer.Conflict == "overwrite") RequireOverwriteConfirmation(payload);
        else if (payload.TryGetProperty("confirmOverwrite", out _)) throw new InvalidDataException("操作参数无效。");
        if (!discard)
        {
            if (transferJobs.Count >= 100) throw new InvalidOperationException("传输队列最多 100 个文件，请等待任务结束。");
            var browser = localFiles ?? throw new InvalidOperationException("请先选择本地文件夹。");
            browser.Validate(transfer.Upload ? transfer.Local : Path.GetDirectoryName(transfer.Local)!);
            ConsumeSftpCheckpoint(id);
            checkpoint.Persistent = false;
            transfer.PauseRequested = false;
            transfer.Verifying = false;
            return QueueTransfer(sessionId, session, checkpoint);
        }
        sftpResumes.Remove(id);
        try
        {
            var removed = await DiscardCheckpointAsync(checkpoint, session, accountCancellation.Token);
            RequireAuthenticationGeneration(checkpoint.Generation);
            SaveSftpCheckpoints();
            return new { removed };
        }
        catch (InvalidDataException)
        {
            // 临时文件已替换为链接或父目录发生变化。只移除断点，不动替换后的文件。
            if (checkpoint.Generation == CurrentGeneration && !accountCancellation.IsCancellationRequested) SaveSftpCheckpoints();
            return new { removed = false };
        }
        catch
        {
            if (checkpoint.Generation == CurrentGeneration && !accountCancellation.IsCancellationRequested) sftpResumes[id] = checkpoint;
            throw;
        }
    }

    private static Task<bool> DiscardCheckpointAsync(SftpCheckpoint item, SftpSession session, CancellationToken cancellation) =>
        item.Transfer.Upload ? session.DiscardUploadAsync(item.Transfer, cancellation) :
        Task.Run(() => item.Transfer.DiscardLocalAsync(item.Browser, cancellation), cancellation);

    private void ClearSftpResumes()
    {
        var storage = checkpointStore;
        checkpointStore = null;
        if (shuttingDown)
        {
            sftpResumes.Clear();
            sftpIdentities.Clear();
            return;
        }
        if (storage is not null && (sftpResumes.Count != 0 || checkpointReadFailed))
        {
            try { storage.Delete(); }
            catch (Exception error) when (CheckpointError(error)) { Post(new { type = "credentialWarning", error = "未能清除本机断点，请检查系统凭据库和应用目录。" }); }
        }
        var pending = sftpResumes.Values.Where(item => !item.Transfer.Upload).ToArray();
        sftpResumes.Clear();
        sftpIdentities.Clear();
        // 注销和切换工作区不会为了清理临时文件发起新的远端连接。
        _ = Task.Run(async () =>
        {
            foreach (var item in pending)
                try { await item.Transfer.DiscardLocalAsync(item.Browser, CancellationToken.None); }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidDataException) { }
        });
    }

    private TransferJob QueueTransfer(string sessionId, SftpSession session, SftpCheckpoint checkpoint)
    {
        var transfer = checkpoint.Transfer;
        var job = new TransferJob
        {
            Transfer = transfer, HostId = checkpoint.HostId,
            SessionId = sessionId, Name = TransferName(transfer), Direction = transfer.Upload ? "upload" : "download",
            Bytes = transfer.Offset, Total = transfer.Source?.Length ?? 0, Directory = transfer.IsFolder
        };
        transferJobs.Add(job.Id, job);
        job.Completion = RunTransferAsync(job, session, checkpoint);
        return job;
    }

    private async Task RunTransferAsync(TransferJob job, SftpSession session, SftpCheckpoint checkpoint)
    {
        // 取消传输后网络操作可能稍晚才结束，旧任务的文件名、进度和日志只能交给原工作区。
        var generation = CurrentGeneration;
        var transfer = checkpoint.Transfer;
        var upload = transfer.Upload;
        var accountToken = accountCancellation.Token;
        var originalStore = checkpointStore;
        bool CanReport() => !accountToken.IsCancellationRequested && !shuttingDown && !signingOut &&
            authentication.State.IsAuthenticated && generation == CurrentGeneration;

        var timer = Stopwatch.StartNew();
        var lastUpdate = -200L;
        long latestBytes = 0, latestTotal = 0;
        var wasVerifying = false;
        int latestDone = 0, latestCount = 0;
        void Progress(long bytes, long total, int done, int count)
        {
            latestBytes = bytes; latestTotal = total;
            var scanned = count != latestCount;
            latestDone = done; latestCount = count;
            var now = timer.ElapsedMilliseconds;
            // 文件夹可能包含大量空文件，不能在每次 bytes == total 时都向界面发送消息。
            var verifying = transfer.Verifying;
            if (now - lastUpdate < 150 && !scanned && verifying == wasVerifying && (job.Directory || bytes != total || verifying)) return;
            wasVerifying = verifying;
            lastUpdate = now;
            Dispatcher.BeginInvoke(() =>
            {
                if (!CanReport() || !transferJobs.ContainsKey(job.Id)) return;
                job.Status = verifying ? "verifying" : "running"; job.Bytes = bytes; job.Total = total;
                job.FilesDone = done; job.FilesTotal = count;
                Post(new { type = "sftpProgress", job });
            });
        }
        try
        {
            if (job.Directory)
                await session.TransferFolderAsync(transfer, checkpoint.Browser, Progress, job.Cancellation.Token);
            else
                await session.TransferAsync(transfer, (bytes, total) => Progress(bytes, total, 0, 0),
                    job.Cancellation.Token, () => checkpoint.Browser.Validate(upload ? transfer.Local : Path.GetDirectoryName(transfer.Local)!));
            if (!CanReport()) return;
            if (transfer.Skipped)
            {
                job.Status = "skipped";
                return;
            }
            job.Status = "completed";
            job.VerifiedHash = transfer.VerifiedHash;
            job.Verified = job.Directory || job.VerifiedHash is not null;
            var message = job.Directory ? (upload ? "SFTP 文件夹上传完成。" : "SFTP 文件夹下载完成。")
                                        : (upload ? "SFTP 文件上传完成。" : "SFTP 文件下载完成。");
            Record("sftp.transferred", message, session.Host, job.SessionId,
                details: new() { ["direction"] = job.Direction, ["bytes"] = latestBytes.ToString() });
        }
        catch (Exception exception)
        {
            var retain = transfer.CanResume && !job.Cancellation.IsCancellationRequested &&
                originalStore is not null && ReferenceEquals(originalStore, checkpointStore) &&
                (CanReport() || job.PauseOnExit) && sftpResumes.Count < 100;
            if (transfer.CanResume && !retain)
            {
                try { await DiscardCheckpointAsync(checkpoint, session, CancellationToken.None); }
                catch (Exception) { /* 断线或账号已退出，不能通过新连接继续清理。 */ }
            }
            job.Resumable = retain;
            if (job.Resumable)
            {
                sftpResumes.Add(job.Id, checkpoint);
                SaveSftpCheckpoints();
                job.Persistent = checkpoint.Persistent;
                job.Bytes = transfer.Offset;
                job.Total = transfer.Source!.Value.Length;
            }
            if (!CanReport()) return;
            if (retain && transfer.PauseRequested && exception is OperationCanceledException)
            {
                job.Status = "paused";
                job.Error = job.Persistent ? null : SftpCheckpointStore.WriteFailure;
                return;
            }
            job.Status = !job.Resumable && (exception is OperationCanceledException || job.Cancellation.IsCancellationRequested) ? "cancelled" : "failed";
            job.Error = job.Status == "cancelled" ? "传输已取消。" : UserMessages.From(exception, "sftpTransfer");
            if (job.Resumable && (session.Failure is not null || exception is OperationCanceledException))
                job.Error = "传输中断，重新连接原主机后可手动续传。";
            Record("sftp." + job.Status, job.Status == "cancelled" ? "SFTP 文件传输已取消。" : "SFTP 文件传输失败。", session.Host, job.SessionId,
                level: job.Status == "failed" ? "error" : "warning", details: new() { ["direction"] = job.Direction });
        }
        finally
        {
            // 串行任务已经退出，读取最后一次采样，包括因限频未发出的进度。断点使用已确认的偏移量。
            if (!job.Resumable && (job.Directory || job.Status == "completed"))
            {
                job.Bytes = latestBytes; job.Total = latestTotal;
                job.FilesDone = latestDone; job.FilesTotal = latestCount;
            }
            var finalName = TransferName(transfer);
            job.Renamed = job.Name != finalName;
            job.Name = finalName;
            transferJobs.Remove(job.Id);
            job.Cancellation.Dispose();
            if (CanReport()) Post(new { type = "sftpProgress", job });
        }
    }

    private bool DisconnectSftp(string sessionId, bool interrupted = false)
    {
        if (!interrupted)
            foreach (var job in transferJobs.Values.Where(job => job.SessionId == sessionId)) job.Cancellation.Cancel();
        sftpIdentities.Remove(sessionId);
        if (sftpSessions.Remove(sessionId, out var session))
        {
            session.Dispose();
            Record("sftp.disconnected", "SFTP 连接已关闭。", session.Host, sessionId);
        }
        return true;
    }
}
