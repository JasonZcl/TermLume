using System.Security.Cryptography;
using System.Text.Json;
using TermLume.Shared.Models;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private const string PreviewChanged = "本机或云端设置已变化，请重新对比。";
    private const string ProfileUnavailable = "当前工作区服务不支持个人设置同步，请先升级服务。";
    private sealed record ProfileTicket(string Id, long Generation, string WorkspaceId, long WorkspaceRevision,
        string Category, string? SessionId, long Revision, string Digest);
    private ProfileTicket? profileTicket;

    private static string ProfileDigest<T>(T value) =>
        Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(value)));

    // 只传输公开端点的摘要，不包含设备上的私钥路径、Agent 指纹和凭据。
    private static string HostDigest(HostProfile host) =>
        ProfileDigest(new { host.Id, host.Address, host.Port, host.Username, host.AuthType });

    private PersonalRoute[] PortableRoutes()
    {
        var saved = ReadRoutes();
        var routes = new List<PersonalRoute>();
        foreach (var host in workspace.Hosts)
        {
            if (!saved.TryGetValue(host.Id, out var route)) continue;
            var jump = route.JumpHost is null ? null : GetHost(route.JumpHost.Id);
            if (route.Target != Endpoint.From(host) || jump is not null && route.JumpHost != Endpoint.From(jump))
                throw new InvalidDataException(RouteChanged);
            routes.Add(new(host.Id, HostDigest(host), route.Type, route.Authentication,
                jump?.Id, jump is null ? null : HostDigest(jump),
                route.ProxyHost is null ? null : ForwardingRequest.NormalizeHost(route.ProxyHost), route.ProxyPort));
        }
        return routes.OrderBy(r => r.HostId, StringComparer.Ordinal).ToArray();
    }

    private void ApplyPersonalRoutes(PersonalRoute[] entries)
    {
        // 云端没有某主机的设置时保留其本机路由，避免意外绕过现有代理。
        var saved = ReadRoutes();
        foreach (var route in entries)
        {
            var host = GetHost(route.HostId);
            var jumpHost = route.JumpHostId is null ? null : GetHost(route.JumpHostId);
            if (route.Endpoint != HostDigest(host) || jumpHost is not null && route.JumpEndpoint != HostDigest(jumpHost))
                throw new InvalidDataException(RouteChanged);
            var previous = saved.GetValueOrDefault(host.Id);
            var agentFingerprint = previous?.Target == Endpoint.From(host) && previous.Authentication == route.Authentication
                ? previous.AgentFingerprint : null;
            // 仅保存认证模式。没有已选本机密钥时，正常连接路径仍会阻止使用 Agent。
            var payload = JsonSerializer.SerializeToElement(new { route = new
            {
                route.Type, route.Authentication, jumpHost, route.ProxyHost, route.ProxyPort, agentFingerprint
            } }, WorkspaceStore.JsonOptions);
            saved[host.Id] = ParseRoute(host, payload, allowUnboundAgent: true) ?? throw new InvalidDataException(RouteChanged);
        }
        if (workspace.Hosts.Any(host => saved.GetValueOrDefault(host.Id)?.JumpHost is { } hop &&
            saved.GetValueOrDefault(hop.Id) is { Type: not "direct" }))
            throw new InvalidOperationException("仅支持单跳，请先将跳板机设为直连。");
        WriteRoutes(saved);
    }

    private string PlacesFile => Path.Combine(store.DirectoryPath, "sftp-places.json");

    private PersonalSftp PortableSftp(string? sessionId)
    {
        var scope = SftpPlaceScope(JsonSerializer.SerializeToElement(new { workspaceId = workspaceContext?.Id, side = "remote", sessionId }));
        var identity = sftpIdentities[sessionId!];
        if (Endpoint.From(GetHost(identity.Target.Id)) != identity.Target ||
            workspace.KnownHosts.GetValueOrDefault(identity.TrustEndpoint) != identity.Fingerprint ||
            workspace.KnownHostDetails.GetValueOrDefault(identity.TrustEndpoint)?.FirstTrustedAt != identity.TrustedAt)
            throw new InvalidOperationException(TargetChanged);
        return new(identity.Target.Id, scope, ReadSftpPlaces(PlacesFile).GetValueOrDefault(scope)?.Favorites ?? []);
    }

    private PersonalSettings LocalProfile(string category, string? sessionId) => category switch
    {
        "connection" => new(Connection: new(connectionSettings.KeepAliveSeconds,
            connectionSettings.ConnectTimeoutSeconds, connectionSettings.SftpTimeoutSeconds)),
        "routes" => new(Routes: PortableRoutes()),
        "forwards" => new(Forwards: ReadForwardTemplates().Select(t =>
            new PersonalForward(t.Id, t.HostId, t.Name, t.LocalPort, t.RemoteHost, t.RemotePort)).ToArray()),
        "sftp" => new(Sftp: [PortableSftp(sessionId)]),
        _ => throw new InvalidDataException("操作参数无效。")
    };

    private static PersonalSettings? SelectedProfile(PersonalSettings cloud, PersonalSettings local)
    {
        if (local.Connection is not null) return cloud.Connection is null ? null : new(Connection: cloud.Connection);
        if (local.Routes is not null) return cloud.Routes is null ? null : new(Routes: cloud.Routes);
        if (local.Forwards is not null) return cloud.Forwards is null ? null : new(Forwards: cloud.Forwards);
        var scope = local.Sftp!.Single();
        var match = cloud.Sftp?.SingleOrDefault(item => item.Scope == scope.Scope && item.HostId == scope.HostId);
        return match is null ? null : new(Sftp: [match]);
    }

    private static PersonalSettings? ReplaceProfile(PersonalSettings cloud, PersonalSettings local, bool remove)
    {
        PersonalSettings updated;
        if (local.Connection is not null) updated = cloud with { Connection = remove ? null : local.Connection };
        else if (local.Routes is not null) updated = cloud with { Routes = remove ? null : local.Routes };
        else if (local.Forwards is not null) updated = cloud with { Forwards = remove ? null : local.Forwards };
        else
        {
            var scope = local.Sftp!.Single();
            var others = (cloud.Sftp ?? []).Where(item => item.Scope != scope.Scope || item.HostId != scope.HostId).ToList();
            if (!remove) others.Add(scope);
            updated = cloud with { Sftp = others.Count == 0 ? null : others.ToArray() };
        }
        updated.Validate();
        return updated == new PersonalSettings() ? null : updated;
    }

    private void ApplyProfile(PersonalSettings selected)
    {
        if (selected.Connection is { } c)
        {
            var next = connectionSettings with { KeepAliveSeconds = c.KeepAliveSeconds,
                ConnectTimeoutSeconds = c.ConnectTimeoutSeconds, SftpTimeoutSeconds = c.SftpTimeoutSeconds };
            next.Save(store.DirectoryPath);
            connectionSettings = next;
        }
        else if (selected.Routes is { } routes) ApplyPersonalRoutes(routes);
        else if (selected.Forwards is { } templates)
            WriteForwardTemplates(templates.Select(t =>
                new ForwardTemplate(t.Id, t.HostId, t.Name, t.LocalPort, t.RemoteHost, t.RemotePort)).ToArray());
        else if (selected.Sftp?.Single() is { } remote)
        {
            var places = ReadSftpPlaces(PlacesFile);
            var existing = places.GetValueOrDefault(remote.Scope) ?? new SftpPlaces([], [], true);
            places[remote.Scope] = existing with { Favorites = remote.Paths };
            WriteSftpPlaces(PlacesFile, places);
        }
    }

    // 不接受 Web 层提交的设置内容。单次票据绑定账号代次、工作区、会话、两端快照与云端版本。
    private async Task<object> SyncProfileAsync(JsonElement payload, long generation)
    {
        var action = payload.GetProperty("action").GetString();
        var category = payload.GetProperty("category").GetString() ?? "";
        var workspaceId = payload.GetProperty("workspaceId").GetString();
        var sessionId = category == "sftp" && payload.TryGetProperty("sessionId", out var session) ? session.GetString() : null;
        if (category is not ("connection" or "routes" or "sftp" or "forwards") ||
            action is not ("preview" or "upload" or "apply" or "remove")) throw new InvalidDataException("操作参数无效。");
        await workspaceGate.WaitAsync(accountCancellation.Token);
        try
        {
            RequireAuthenticationGeneration(generation);
            if (!synchronization.Enabled || workspaceContext is null || loadedAccount != AccountKey())
                throw new InvalidOperationException(ProfileUnavailable);
            if (workspaceId != workspaceContext.Id) throw new InvalidOperationException("工作区已切换，请重试。");
            if (outbox is null || outbox.Conflict || outbox.Pending.Count != 0)
                throw new InvalidOperationException("请先处理待同步修改，再执行此操作。");

            var ticket = profileTicket;
            profileTicket = null;
            var empty = JsonSerializer.SerializeToElement(new { });
            if (action == "preview")
            {
                var features = await Administration.ExecuteAsync("capabilities", empty, accountCancellation.Token);
                RequireAuthenticationGeneration(generation);
                if (!features.TryGetProperty("personalSettings", out var supported) || supported.ValueKind != JsonValueKind.True)
                    throw new InvalidOperationException(ProfileUnavailable);
            }
            else if (ticket is null || !payload.TryGetProperty("confirmed", out var confirmed) || confirmed.ValueKind != JsonValueKind.True ||
                !payload.TryGetProperty("ticket", out var key) || key.GetString() != ticket.Id || generation != ticket.Generation ||
                workspaceId != ticket.WorkspaceId || workspaceRevision != ticket.WorkspaceRevision ||
                category != ticket.Category || sessionId != ticket.SessionId)
                throw new InvalidOperationException(PreviewChanged);

            var response = await Administration.ExecuteAsync("personal.read", empty, accountCancellation.Token);
            RequireAuthenticationGeneration(generation);
            if (!response.TryGetProperty("revision", out var current) || !current.TryGetInt64(out var revision) ||
                revision < 0 || !response.TryGetProperty("settings", out var data))
                throw new InvalidDataException("工作区服务返回了无效数据。");
            var cloud = data.ValueKind == JsonValueKind.Null ? new PersonalSettings() : PersonalSettings.Parse(data);
            // 网络等待期间本机设置可能发生变化，读取后直至写入本机不再挂起。
            var local = LocalProfile(category, sessionId);
            local.Validate();
            var selected = SelectedProfile(cloud, local);
            var digest = ProfileDigest(new { local, cloud });
            if (action == "preview")
            {
                profileTicket = new(Guid.NewGuid().ToString("N"), generation, workspaceContext.Id, workspaceRevision,
                    category, sessionId, revision, digest);
                return new { ticket = profileTicket.Id, revision, local, cloud = selected };
            }
            if (ticket!.Revision != revision || ticket.Digest != digest || action != "upload" && selected is null)
                throw new InvalidOperationException(PreviewChanged);
            if (action == "apply")
            {
                ApplyProfile(selected!);
                return new { applied = true };
            }
            var settings = ReplaceProfile(cloud, local, action == "remove");
            var saved = await Administration.ExecuteAsync("personal.save", JsonSerializer.SerializeToElement(
                new { expectedRevision = revision, settings }, WorkspaceStore.JsonOptions), accountCancellation.Token);
            RequireAuthenticationGeneration(generation);
            if (!saved.TryGetProperty("revision", out var next) || !next.TryGetInt64(out var version) ||
                version != revision + 1 || !saved.TryGetProperty("settings", out var stored))
                throw new InvalidDataException("工作区服务返回了无效数据。");
            // 其他成员可能恰好删除了主机。若服务端滤掉了条目，不能误报为完整上传。
            var acknowledged = stored.ValueKind == JsonValueKind.Null ? null : PersonalSettings.Parse(stored);
            if (ProfileDigest(settings) != ProfileDigest(acknowledged)) throw new InvalidOperationException(PreviewChanged);
            return new { applied = false };
        }
        finally { workspaceGate.Release(); }
    }
}
