using System.Text.Json;
using TermLume.Shared.Models;
using TermLume.Shared.Services;

namespace TermLume.Api;

public sealed partial class WorkspaceRepository
{
    private static async Task<object> ListDeletedHosts(Session session, long offset, long limit, CancellationToken token)
    {
        var list = new List<object>();
        await using var command = session.Query("""
            SELECT id,name,address,port,username,group_name,deleted_at,deleted_at+interval '720 hours'
            FROM termlume.host_trash WHERE workspace_id=$1 AND deleted_at>termlume.host_trash_cutoff()
            ORDER BY deleted_at DESC,id LIMIT $2 OFFSET $3
            """, Guid.Parse(session.Context.Id), Math.Clamp(limit, 1, 500), Math.Max(offset, 0));
        await using var reader = await command.ExecuteReaderAsync(token);
        while (await reader.ReadAsync(token)) list.Add(new
        {
            id = reader.GetGuid(0).ToString("N"), name = reader.GetString(1), address = reader.GetString(2),
            port = reader.GetInt32(3), username = reader.GetString(4), group = reader.GetString(5),
            deletedAt = reader.GetDateTime(6), expiresAt = reader.GetDateTime(7)
        });
        return list;
    }

    private static async Task<object> RestoreHost(Session session, Guid id, long expectedRevision, string platform, CancellationToken token)
    {
        if (expectedRevision != session.Context.Revision) throw new WorkspaceConflictException();
        var workspaceId = Guid.Parse(session.Context.Id);
        var workspace = await ReadWorkspace(session.Connection, session.Transaction, session.UserId, workspaceId, platform, token);
        if (workspace.Hosts.Any(host => Guid.Parse(host.Id) == id)) throw new WorkspaceConflictException();

        // 在同一事务中消费记录并恢复；空间超限等失败会回滚。新 ID 不继承本机路由、凭据或私钥路径。
        HostProfile restored;
        await using (var command = session.Query("""
            DELETE FROM termlume.host_trash
            WHERE workspace_id=$1 AND id=$2 AND deleted_at>termlume.host_trash_cutoff()
            RETURNING name,address,port,username,group_name,auth_type,color,note
            """, workspaceId, id))
        await using (var reader = await command.ExecuteReaderAsync(token))
        {
            if (!await reader.ReadAsync(token)) throw new KeyNotFoundException();
            restored = new HostProfile
            {
                Name = reader.GetString(0), Address = reader.GetString(1), Port = reader.GetInt32(2),
                Username = reader.GetString(3), Group = reader.GetString(4), AuthType = reader.GetString(5),
                Color = reader.GetString(6), Note = reader.GetString(7)
            };
        }
        await History(session, expectedRevision, "baseline", workspace, token);
        if (!workspace.Groups.Contains(restored.Group)) workspace.Groups.Add(restored.Group);
        workspace.Hosts.Add(restored);
        WorkspaceChanges.Validate(workspace, platform == "macos");
        await SaveWorkspace(session.Connection, session.Transaction, session.UserId, workspaceId, platform, workspace, token, WorkspaceWriteScope.Hosts);
        var revision = (long)(await session.Get("SELECT termlume.bump_revision($1)", token, workspaceId))!;
        await History(session, revision, "restoreHost", workspace, token);
        await session.Audit("workspace.restoreHost", restored.Id, "已从回收站恢复主机。", token);
        return new { revision, id = restored.Id };
    }

    private static async Task<object> PersonalSettingsAsync(Session session, bool save, JsonElement payload, CancellationToken token)
    {
        // 调用方已取得工作区锁并重新核验成员角色。个人设置有独立版本，绝不写入共享快照或历史。
        var workspaceId = Guid.Parse(session.Context.Id);
        long revision = 0;
        PersonalSettings? settings = null;
        await using (var command = session.Query("""
            SELECT revision,settings::text FROM termlume.personal_settings WHERE workspace_id=$1 AND user_id=$2
            """, workspaceId, session.UserId))
        await using (var reader = await command.ExecuteReaderAsync(token))
        {
            if (await reader.ReadAsync(token))
            {
                revision = reader.GetInt64(0);
                if (!save && !reader.IsDBNull(1))
                    settings = PersonalSettings.Parse(JsonSerializer.Deserialize<JsonElement>(reader.GetString(1)));
            }
        }

        if (payload.EnumerateObject().Count() != (save ? 2 : 0)) throw new InvalidDataException("操作参数无效。");
        if (save)
        {
            if (!payload.TryGetProperty("expectedRevision", out var expected) || expected.ValueKind != JsonValueKind.Number ||
                !expected.TryGetInt64(out var version) || !payload.TryGetProperty("settings", out var body))
                throw new InvalidDataException("操作参数缺失或类型无效。");
            if (version != revision) throw new WorkspaceConflictException();
            settings = body.ValueKind == JsonValueKind.Null ? null : PersonalSettings.Parse(body);
        }
        if (settings is { Routes.Length: > 0 } or { Sftp.Length: > 0 } or { Forwards.Length: > 0 })
        {
            var hosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            await using var command = session.Query("SELECT id FROM termlume.hosts WHERE workspace_id=$1", workspaceId);
            await using var reader = await command.ExecuteReaderAsync(token);
            while (await reader.ReadAsync(token)) hosts.Add(reader.GetGuid(0).ToString("N"));
            settings = settings with
            {
                Routes = settings.Routes?.Where(r => hosts.Contains(r.HostId) && (r.JumpHostId is null || hosts.Contains(r.JumpHostId))).ToArray(),
                Sftp = settings.Sftp?.Where(s => hosts.Contains(s.HostId)).ToArray(),
                Forwards = settings.Forwards?.Where(f => hosts.Contains(f.HostId)).ToArray()
            };
        }
        if (save)
        {
            revision++;
            await session.Run("""
                INSERT INTO termlume.personal_settings(workspace_id,user_id,revision,settings) VALUES($1,$2,$3,$4::jsonb)
                ON CONFLICT(workspace_id,user_id) DO UPDATE SET revision=EXCLUDED.revision,settings=EXCLUDED.settings
                """, token, workspaceId, session.UserId, revision, settings is null ? null : JsonSerializer.Serialize(settings, WorkspaceStore.JsonOptions));
        }
        return new { revision, settings };
    }
}
