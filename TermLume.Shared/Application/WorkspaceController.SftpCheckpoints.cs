using System.Security.Cryptography;
using System.Text.Json;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private SftpCheckpointStore? checkpointStore;
    private bool checkpointReadFailed;

    private sealed record SftpCheckpoint(long Generation, string HostId, string IdentityDigest,
        LocalFileBrowser Browser, SftpTransfer Transfer)
    {
        internal SftpCheckpoint(long generation, SftpIdentity identity, LocalFileBrowser browser, SftpTransfer transfer)
            : this(generation, identity.Target.Id, ProfileDigest(identity), browser, transfer) { }

        internal bool Persistent { get; set; }

        internal SftpCheckpointStore.Entry Entry(string id) => new(id, HostId, IdentityDigest,
            Browser.Root, Transfer.Upload, Transfer.Local, Transfer.Remote, Path.GetFileName(Transfer.Temporary),
            Transfer.Conflict, Transfer.Source!.Value.Length, Transfer.Source.Value.Modified, Transfer.Offset, Transfer.Digest!);
    }

    private static bool CheckpointError(Exception error) => error is IOException or InvalidDataException
        or UnauthorizedAccessException or CryptographicException or PlatformNotSupportedException
        or JsonException or ArgumentException or NotSupportedException;

    // Read only after successful authentication and workspace selection. No disk or remote
    // transfer is started here. The user must reopen the trusted host and select Resume.
    private void RestoreSftpCheckpoints(long generation)
    {
        sftpResumes.Clear();
        checkpointReadFailed = false;
        checkpointStore = new SftpCheckpointStore(store.DirectoryPath);
        try
        {
            var entries = checkpointStore.Load();
            if (entries.Length > 100) throw new InvalidDataException(SftpCheckpointStore.ReadFailure);
            foreach (var entry in entries)
            {
                if (entry is null || !Guid.TryParseExact(entry.Id, "N", out _) || !Guid.TryParse(entry.HostId, out _) ||
                    entry.Identity is not { Length: 64 } || entry.Digest is not { Length: 32 } ||
                    entry.Offset <= 0 || entry.Offset > entry.Length || entry.Conflict is not ("fail" or "rename" or "skip" or "overwrite") ||
                    entry.Part is not { Length: 47 } || !entry.Part.StartsWith(".termlume-", StringComparison.Ordinal) ||
                    !entry.Part.EndsWith(".part", StringComparison.Ordinal) || !Guid.TryParseExact(entry.Part.AsSpan(10, 32), "N", out _) ||
                    string.IsNullOrEmpty(entry.Remote) || !entry.Remote.StartsWith('/') || !Path.IsPathFullyQualified(entry.Local) ||
                    entry.Root != LocalFileBrowser.ComputerPath && !Path.IsPathFullyQualified(entry.Root))
                    throw new InvalidDataException(SftpCheckpointStore.ReadFailure);
                var browser = entry.Root == LocalFileBrowser.ComputerPath ? LocalFileBrowser.ForComputer() : new LocalFileBrowser(entry.Root);
                var transfer = new SftpTransfer(entry.Upload, entry.Local, entry.Remote, true, conflict: entry.Conflict, temporary: entry.Part)
                {
                    Source = (entry.Length, entry.Modified), Offset = entry.Offset, Digest = entry.Digest
                };
                sftpResumes.Add(entry.Id, new(generation, entry.HostId, entry.Identity, browser, transfer) { Persistent = true });
            }
        }
        catch (Exception error) when (CheckpointError(error))
        {
            // A damaged or locked store must not prevent opening the workspace or be overwritten.
            checkpointReadFailed = true;
            sftpResumes.Clear();
        }
    }

    private void ConsumeSftpCheckpoint(string id)
    {
        if (!sftpResumes.Remove(id, out var checkpoint)) throw new InvalidOperationException(ResumeUnavailable);
        if (!checkpoint.Persistent || SaveSftpCheckpoints(notify: false)) return;
        // A locked manifest would bring the record back at the next launch.
        sftpResumes[id] = checkpoint;
        throw new IOException("无法更新本机断点。请检查文件权限或占用情况后重试。");
    }

    private bool SaveSftpCheckpoints(bool notify = true)
    {
        if (checkpointStore is null || checkpointReadFailed) return false;
        try
        {
            checkpointStore.Save(sftpResumes.Select(pair => pair.Value.Entry(pair.Key)).ToArray());
            foreach (var item in sftpResumes.Values) item.Persistent = true;
            return true;
        }
        catch (Exception error) when (CheckpointError(error))
        {
            if (notify && !shuttingDown) Post(new { type = "credentialWarning", error = SftpCheckpointStore.WriteFailure });
            return false;
        }
    }

    private object ListSftpCheckpoints()
    {
        if (checkpointReadFailed) throw new InvalidDataException(SftpCheckpointStore.ReadFailure);
        return sftpResumes.Select(pair =>
        {
            var transfer = pair.Value.Transfer;
            return new
            {
                id = pair.Key, pair.Value.HostId, name = TransferName(transfer),
                direction = transfer.Upload ? "upload" : "download", status = "paused",
                bytes = transfer.Offset, total = transfer.Source!.Value.Length, resumable = true,
                pair.Value.Persistent, transfer.Conflict, targetPath = OverwriteTarget(transfer)
            };
        }).ToArray();
    }

    private static string TransferName(SftpTransfer transfer) =>
        transfer.Upload ? transfer.Remote[(transfer.Remote.LastIndexOf('/') + 1)..] : Path.GetFileName(transfer.Local);

    private static string? OverwriteTarget(SftpTransfer transfer) =>
        transfer.Conflict == "overwrite" ? transfer.Upload ? transfer.Remote : transfer.Local : null;

    private static string ConflictPolicy(JsonElement payload, bool folder = false)
    {
        var policy = payload.TryGetProperty("conflict", out var field) ? field.GetString() : "fail";
        if (policy is not ("fail" or "rename" or "skip" or "overwrite"))
            throw new InvalidDataException("操作参数无效。");
        if (policy == "overwrite")
        {
            if (folder) throw new InvalidDataException("文件夹不能覆盖，请选择跳过或自动重命名。");
            RequireOverwriteConfirmation(payload);
        }
        else if (payload.TryGetProperty("confirmOverwrite", out _)) throw new InvalidDataException("操作参数无效。");
        return policy;
    }

    private static void RequireOverwriteConfirmation(JsonElement payload)
    {
        if (!payload.TryGetProperty("confirmOverwrite", out var consent) || consent.ValueKind != JsonValueKind.True)
            throw new InvalidDataException("覆盖文件需要再次确认。");
    }

    private bool PauseSftpTransfer(string id)
    {
        if (!transferJobs.TryGetValue(id, out var job) || !job.Pausable || job.Cancellation.IsCancellationRequested ||
            job.Status is not ("running" or "verifying"))
            throw new InvalidOperationException("当前任务不能暂停，请等待普通文件开始传输。");
        if (sftpResumes.Count >= 100) throw new InvalidOperationException("最多保留 100 个断点，请先处理已有断点。");
        job.Transfer.PauseRequested = true;
        return true;
    }
}
