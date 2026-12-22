using System.Text.Json;
using TermLume.Shared.Models;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private sealed record DeletionChallenge(long Generation, string Ticket);
    private sealed record AccountDeletionResult(bool Deleted, bool LocalCleared, bool RevocationSucceeded);
    private DeletionChallenge? deletionChallenge;
    private bool deletingAccount;
    private bool personalWorkspaceChanged;
    private string PersonalSelectionPath => Path.Combine(AccountDirectory, "personal-workspace.json");

    // 在其他设备注销后重新授权，IAM 身份不变，但服务端个人工作区 ID 已变。
    // 使用独立目录，避免将旧账号的离线草稿、活动记录或已信任密钥带入新账号。
    private string PersonalDirectory()
    {
        if (!File.Exists(PersonalSelectionPath)) return AccountDirectory;
        var id = JsonSerializer.Deserialize<string>(File.ReadAllText(PersonalSelectionPath));
        if (!Guid.TryParseExact(id, "N", out _)) throw new InvalidDataException("工作区选择记录无效。");
        return Path.Combine(AccountDirectory, "workspaces", id);
    }

    private WorkspaceStore NewPersonalStore(string id, string previousDirectory)
    {
        if (!Guid.TryParseExact(id, "N", out _)) throw new InvalidDataException("工作区标识无效。");
        var path = Path.Combine(AccountDirectory, "workspaces", id);
        Directory.CreateDirectory(path);
        if (LocalDataProtection.Configure(previousDirectory) && !LocalDataProtection.Configure(path))
            LocalDataProtection.Configure(path, "enable");
        var temporary = PersonalSelectionPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temporary, JsonSerializer.Serialize(id));
            File.Move(temporary, PersonalSelectionPath, true);
        }
        finally { File.Delete(temporary); }
        return new WorkspaceStore(path);
    }

    // 工作区锁由调用方持有。页面只能提交手工输入的短确认码，令牌不交给渲染进程。
    private async Task<object> AccountDeletionAsync(string action, JsonElement args, long generation)
    {
        if (workspaceContext?.Kind != "personal")
            throw new InvalidOperationException("请先切换到个人工作区再注销。");
        // 注销是账号操作，服务端不会使用选择的工作区 ID。先等缓存重新连上原个人区。
        if (!synchronizationAvailable)
            throw new InvalidOperationException("请先连接工作区服务。");
        if (sessions.Count != 0 || sftpSessions.Count != 0 || transferJobs.Count != 0)
            throw new InvalidOperationException("请先断开 SSH、SFTP 连接并结束传输，再注销账号。");
        if (outbox is not null && outbox.Pending.Count > 0)
            throw new InvalidOperationException("请先处理待同步修改，再执行此操作。");
        if (action == "account.prepareDelete")
        {
            deletionChallenge = null;
            var preview = await Administration.ExecuteAsync(action, JsonSerializer.SerializeToElement(new { }), accountCancellation.Token);
            RequireAuthenticationGeneration(generation);
            if (!preview.TryGetProperty("ticket", out var key) || key.GetString() is not { Length: 64 } ticket ||
                !ticket.All(char.IsAsciiHexDigit)) throw new InvalidDataException("注销确认无效或已过期，请重新发起。");
            deletionChallenge = new(generation, ticket);
            return new { code = "DELETE " + ticket[..6] };
        }

        var pending = deletionChallenge;
        if (pending is null || pending.Generation != generation || args.ValueKind != JsonValueKind.Object ||
            args.EnumerateObject().Count() != 1 || !args.TryGetProperty("confirmation", out var value) ||
            value.ValueKind != JsonValueKind.String || value.GetString() != "DELETE " + pending.Ticket[..6])
            throw new InvalidDataException("注销确认无效或已过期，请重新发起。");
        deletionChallenge = null;
        var directory = AccountDirectory;
        deletingAccount = true;
        try
        {
            var result = await Administration.ExecuteAsync(action, JsonSerializer.SerializeToElement(new
                { ticket = pending.Ticket, confirmation = value.GetString() }), accountCancellation.Token);
            if (!result.TryGetProperty("deleted", out var deleted) || deleted.ValueKind != JsonValueKind.True)
                throw new InvalidDataException("未能确认注销结果，请重新登录核对。");

            // 服务端已提交。即使 IAM 暂时无法撤销授权，也要清除本机缓存并准确提示清理结果。
            bool revoked = false;
            try { revoked = (await LogoutAsync()).RevocationSucceeded; }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or OperationCanceledException) { }
            activityLog = new ActivityLogStore(dataDirectory);
            store = new WorkspaceStore(dataDirectory);
            workspace = new Workspace { Preferences = workspace.Preferences };
            outbox = null;
            profileTicket = null;
            workspaceContext = null;
            var cleared = await Task.Run(() => AccountDataCleanup.Clear(directory));
            return new AccountDeletionResult(true, cleared, revoked);
        }
        finally { deletingAccount = false; }
    }
}
