using System.Text.Json;

namespace TermLume.Shared.Models;

public sealed record WorkspaceSnapshot(long Revision, Workspace Workspace, WorkspaceDescriptor? Context = null);
public sealed record WorkspaceChange(long ExpectedRevision, string Operation, JsonElement Payload, string? OperationId = null, string? NewId = null);
public sealed record WorkspaceImport(long ExpectedRevision, Workspace Workspace);

public sealed class WorkspaceConflictException() : IOException("其他设备已修改工作区，请刷新后重试。");
public sealed class WorkspaceAccessException() : IOException("工作区授权已失效，请重新登录。");
public sealed class WorkspacePermissionException(string message = "你没有此工作区的操作权限。") : IOException(message);

public enum WorkspaceWriteScope { Personal, Hosts, Snippets, All }

public sealed record WorkspaceDescriptor(string Id, string Name, string Kind, string Role, long Revision)
{
    // CanWrite 保留完整配置写权限的语义。旧版客户端遇到专项编辑者时按只读处理。
    public bool CanWrite => Role is "owner" or "admin" or "editor";
    public bool CanEditHosts => CanWrite || Role == "hostEditor";
    public bool CanEditSnippets => CanWrite || Role == "snippetEditor";
    public bool CanManage => Role is "owner" or "admin";

    // API、离线队列和冲突处理共用一个操作范围。导入、历史恢复等整体写入须有完整编辑权限。
    public static WorkspaceWriteScope ScopeFor(string? operation) => operation switch
    {
        "favorite" or "connected" or "preferences" => WorkspaceWriteScope.Personal,
        "saveGroup" or "saveHost" or "deleteHost" or "hostTrash.list" or "hostTrash.restore" => WorkspaceWriteScope.Hosts,
        "saveSnippet" or "deleteSnippet" => WorkspaceWriteScope.Snippets,
        _ => WorkspaceWriteScope.All
    };

    public bool CanApply(string? operation) => ScopeFor(operation) switch
    {
        WorkspaceWriteScope.Personal => true,
        WorkspaceWriteScope.Hosts => CanEditHosts,
        WorkspaceWriteScope.Snippets => CanEditSnippets,
        _ => CanWrite
    };
}
public sealed record DeviceRegistration(string Id, string Name, string Platform, string Version);
public sealed record WorkspaceCreate(string Name);
public sealed record WorkspaceInviteRequest(string Role, int Hours = 24);
public sealed record WorkspaceJoin(string Code);
public sealed record WorkspaceMemberChange(string UserId, string Role);
public sealed record WorkspaceRestore(long ExpectedRevision, long Revision);
public sealed record ActivityUpload(List<ActivityLogEntry> Entries);
public sealed record TrustPublish(KnownHostEntry Entry);
