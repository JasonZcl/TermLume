using System.Security.Cryptography;
using System.Text.Json;

namespace TermLume.Api;

public sealed partial class WorkspaceRepository
{
    private static Guid CurrentDevice(Session session) =>
        session.Identity.DeviceId ?? throw new InvalidDataException("请使用已登记的设备管理账号安全。");

    private static async Task<object> DeviceAlertsAsync(Session session, CancellationToken token)
    {
        // 每台设备独立确认。只提醒本机登记后发生的新事件，重命名不会触发提醒。
        var list = new List<object>();
        await using var command = session.Query("""
            SELECT other.id,other.name,other.platform,other.login_event,other.login_at,other.reauthorized
            FROM termlume.devices me JOIN termlume.devices other ON me.user_id=other.user_id
            WHERE me.user_id=$1 AND me.id=$2 AND other.id<>me.id AND other.active
              AND other.login_at>=me.first_seen AND other.login_event IS NOT NULL
              AND (me.reviewed_logins->>other.id::text) IS DISTINCT FROM other.login_event::text
            ORDER BY other.login_at DESC LIMIT 30
            """, session.UserId, CurrentDevice(session));
        await using var reader = await command.ExecuteReaderAsync(token);
        while (await reader.ReadAsync(token))
            list.Add(new { id = reader.GetGuid(0).ToString("N"), name = reader.GetString(1),
                platform = reader.GetString(2), eventId = reader.GetGuid(3).ToString("N"),
                loginAt = reader.GetDateTime(4), reauthorized = reader.GetBoolean(5) });
        return list;
    }

    private static async Task<bool> ReviewDeviceAsync(Session session, Guid id, Guid login, CancellationToken token)
    {
        var me = CurrentDevice(session);
        if (id == me || (bool)(await session.Get("""
            SELECT NOT EXISTS(SELECT FROM termlume.devices WHERE user_id=$1 AND id=$2 AND login_event=$3 AND active)
            """, token, session.UserId, id, login))!)
            throw new InvalidDataException("设备登录信息有变化，请刷新后再确认。");
        // 同时丢弃已撤销、已重新授权设备的旧标记，使数据量始终受活跃设备上限约束。
        await session.Run("""
            UPDATE termlume.devices me SET reviewed_logins=(
              SELECT jsonb_object_agg(d.id::text,d.login_event::text) FROM termlume.devices d
              WHERE d.user_id=me.user_id AND d.active AND d.login_event IS NOT NULL
                AND (d.id=$3 OR (me.reviewed_logins->>d.id::text)=d.login_event::text))
            WHERE me.user_id=$1 AND me.id=$2
            """, token, session.UserId, me, id);
        return true;
    }

    private static async Task<object> EraseAccountAsync(Session session, string action, JsonElement payload, CancellationToken token)
    {
        var me = CurrentDevice(session);
        var grant = session.Identity.GrantId;
        if ((bool)(await session.Get("SELECT EXISTS(SELECT FROM termlume.workspaces WHERE owner_id=$1 AND kind='shared')",
                token, session.UserId))!)
            throw new InvalidDataException("请先转让或删除你拥有的共享工作区，再注销 TermLume 账号。");
        if (action == "account.prepareDelete")
        {
            if (payload.EnumerateObject().Any()) throw new InvalidDataException("操作参数无效。");
            var key = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
            await session.Run("""
                UPDATE termlume.device_grants SET erase_digest=$4,erase_until=clock_timestamp()+interval '5 minutes'
                WHERE user_id=$1 AND device_id=$2 AND grant_id=$3 AND NOT revoked
                """, token, session.UserId, me, grant, Hash(key));
            return new { ticket = key };
        }

        // 不接受外部用户、工作区或设备参数。确认码仅用于防误操作，身份取自 IAM。
        if (payload.EnumerateObject().Count() != 2 ||
            !payload.TryGetProperty("ticket", out var field) || field.ValueKind != JsonValueKind.String ||
            field.GetString() is not { Length: 64 } proof ||
            !payload.TryGetProperty("confirmation", out var confirmation) || confirmation.ValueKind != JsonValueKind.String ||
            confirmation.GetString() != "DELETE " + proof[..6] ||
            (bool)(await session.Get("SELECT termlume.erase_personal_account($1,$2,$3)", token, me, grant, Hash(proof)))! != true)
            throw new InvalidDataException("注销确认无效或已过期，请重新发起。");
        return new { deleted = true };
    }
}
