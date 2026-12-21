using System.Text.Json;
using Renci.SshNet;
using TermLume.Shared.Models;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private const string RouteChanged = "连接方式或主机信息已变化，请重新确认主机的连接方式。";
    private const string RoutesUnreadable = "本机连接方式文件无法读取，请检查 connection-routes.json，已阻止连接。";
    private sealed record Endpoint(string Id, string Address, int Port, string Username, string AuthType, string PrivateKeyPath)
    {
        public static Endpoint From(HostProfile h) => new(h.Id, h.Address, h.Port, h.Username, h.AuthType, h.PrivateKeyPath);
    }
    private sealed record Route(string Type, Endpoint Target, Endpoint? JumpHost = null, string? ProxyHost = null, int? ProxyPort = null,
        string Authentication = "default", string? AgentFingerprint = null,
        [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)]
        bool SelectAgent = false);
    private static bool ValidAuthentication(Route route) => route.SelectAgent
        ? route.Authentication is "agent" or "agentInteractive" && route.AgentFingerprint is null
        : route.Authentication switch
    {
        "default" or "interactive" => route.AgentFingerprint is null,
        "keyInteractive" => route.AgentFingerprint is null && route.Target.AuthType == "key",
        "agent" or "agentInteractive" => SshAgent.IsValidFingerprint(route.AgentFingerprint),
        _ => false
    };

    private string RoutesFile => Path.Combine(store.DirectoryPath, "connection-routes.json");

    // 按账号与工作区目录隔离。只有在本机保存或明确确认应用后才使用代理。
    private Dictionary<string, Route> ReadRoutes()
    {
        try
        {
            using var stream = File.OpenRead(RoutesFile);
            if (stream.Length > 8 * 1024 * 1024) throw new InvalidDataException(RoutesUnreadable);
            var routes = JsonSerializer.Deserialize<Dictionary<string, Route>>(stream, WorkspaceStore.JsonOptions);
            if (routes is null || routes.Any(pair => pair.Value?.Target?.Id != pair.Key ||
                pair.Value.Type is not ("direct" or "jump" or "http" or "socks5") || !ValidAuthentication(pair.Value) ||
                pair.Value is { Type: "direct" } direct && (direct.JumpHost is not null || direct.ProxyHost is not null ||
                    direct.ProxyPort is not null || direct.Authentication == "default"))) throw new InvalidDataException(RoutesUnreadable);
            return routes;
        }
        catch (FileNotFoundException) { return []; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        { throw new InvalidDataException(RoutesUnreadable, error); }
    }

    private Dictionary<string, Route>? VisibleRoutes()
    {
        try
        {
            var routes = ReadRoutes();
            return workspace.Hosts.Where(h => routes.ContainsKey(h.Id)).ToDictionary(h => h.Id, h => routes[h.Id]);
        }
        catch (InvalidDataException) { return null; }
    }

    private Route? ParseRoute(HostProfile target, JsonElement payload, bool allowUnboundAgent = false)
    {
        if (!payload.TryGetProperty("route", out var route) || route.ValueKind == JsonValueKind.Null) return null;
        var type = route.GetProperty("type").GetString();
        var auth = route.TryGetProperty("authentication", out var mode) ? mode.GetString() : "default";
        if (auth is not ("default" or "interactive" or "keyInteractive" or "agent" or "agentInteractive") ||
            auth == "keyInteractive" && target.AuthType != "key") throw new InvalidDataException("请选择有效的 SSH 认证方式。");
        string? fingerprint = null;
        if (auth is "agent" or "agentInteractive")
        {
            fingerprint = route.TryGetProperty("agentFingerprint", out var key) ? key.GetString() : null;
            if (!(allowUnboundAgent && fingerprint is null) && !SshAgent.IsValidFingerprint(fingerprint))
                throw new InvalidDataException("请选择 SSH Agent 密钥。");
        }
        if (type == "direct" && auth == "default") return null;
        var selected = new Route(type ?? "", Endpoint.From(target), Authentication: auth, AgentFingerprint: fingerprint,
            SelectAgent: auth is "agent" or "agentInteractive" && fingerprint is null);
        if (type == "direct") return selected;
        if (target.Address.Any(char.IsControl) || Uri.CheckHostName(target.Address) == UriHostNameType.Unknown)
            throw new InvalidDataException("请填写有效的目标主机地址。");
        if (type == "jump")
        {
            var requested = route.GetProperty("jumpHost").Deserialize<HostProfile>(WorkspaceStore.JsonOptions)
                ?? throw new InvalidDataException(RouteChanged);
            var jump = workspace.Hosts.FirstOrDefault(h => h.Id == requested.Id);
            if (jump is null || ConnectionTarget(jump) != ConnectionTarget(requested)) throw new InvalidOperationException(RouteChanged);
            if (jump.Id == target.Id || (jump.Port == target.Port && StringComparer.OrdinalIgnoreCase.Equals(jump.Address, target.Address)))
                throw new InvalidOperationException("不能将目标主机本身设为跳板机。");
            return selected with { JumpHost = Endpoint.From(jump) };
        }
        if (type is not ("socks5" or "http")) throw new InvalidDataException("不支持该连接方式。");
        var proxy = route.GetProperty("proxyHost").GetString()?.Trim() ?? "";
        if (proxy.StartsWith('[') && proxy.EndsWith(']')) proxy = proxy[1..^1];
        if (proxy.Length is < 1 or > 253 || proxy.Any(char.IsControl) || Uri.CheckHostName(proxy) == UriHostNameType.Unknown ||
            !route.GetProperty("proxyPort").TryGetInt32(out var port) || port is < 1 or > 65535)
            throw new InvalidDataException("请填写有效的代理地址和端口。");
        return selected with { ProxyHost = proxy, ProxyPort = port };
    }

    private object ConfigureRoute(JsonElement payload)
    {
        var target = GetConnectionHost(payload);
        if (!payload.TryGetProperty("route", out var value) || value.ValueKind != JsonValueKind.Object ||
            !payload.TryGetProperty("expectedTarget", out _)) throw new InvalidDataException(RouteChanged);
        var routes = ReadRoutes();
        var route = ParseRoute(target, payload);
        if (route is null) routes.Remove(target.Id);
        else
        {
            if (route.JumpHost is { } jump && routes.GetValueOrDefault(jump.Id) is { Type: not "direct" } ||
                route.Type != "direct" &&
                routes.Values.Any(saved => saved.JumpHost?.Id == target.Id && workspace.Hosts.Any(h => h.Id == saved.Target.Id)))
                throw new InvalidOperationException("仅支持单跳，请先将跳板机设为直连。");
            routes[target.Id] = route;
        }
        WriteRoutes(routes);
        return new { routes = VisibleRoutes() };
    }

    private void WriteRoutes(Dictionary<string, Route> routes)
    {
        var data = JsonSerializer.SerializeToUtf8Bytes(routes, WorkspaceStore.JsonOptions);
        if (data.Length > 8 * 1024 * 1024) throw new InvalidDataException("连接方式文件过大。");
        var file = RoutesFile;
        var temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllBytes(temp, data);
            File.Move(temp, file, true);
        }
        finally { File.Delete(temp); }
    }

    private async Task<object> ConnectViaRouteAsync(HostProfile target, JsonElement payload, long generation, string id,
        bool sftp, Func<SshLogin, SshTransport?, Task<object>> connect, CancellationToken cancellation)
    {
        var expected = ParseRoute(target, payload);
        var endpoint = Endpoint.From(target);
        var jumpRoute = expected?.JumpHost is { } hop ? ReadRoutes().GetValueOrDefault(hop.Id) : null;
        if (jumpRoute?.SelectAgent == true) throw new InvalidOperationException("请选择 SSH Agent 密钥。");
        if (jumpRoute is not null && (jumpRoute.Type != "direct" || jumpRoute.Target != expected!.JumpHost))
            throw new InvalidOperationException(RouteChanged);
        var settings = connectionSettings;
        void Validate()
        {
            RequireAuthenticationGeneration(generation);
            if (cancellation.IsCancellationRequested) throw new OperationCanceledException("连接已取消。", cancellation);
            var routes = ReadRoutes();
            if (endpoint != Endpoint.From(GetHost(target.Id))) throw new InvalidOperationException(TargetChanged);
            if (expected != routes.GetValueOrDefault(target.Id) ||
                expected?.JumpHost is { } jump && (routes.GetValueOrDefault(jump.Id) != jumpRoute || jump != Endpoint.From(GetHost(jump.Id))))
                throw new InvalidOperationException(RouteChanged);
        }
        Validate();
        SshTransport? transport = null;
        try
        {
            if (expected?.JumpHost is { } pinned)
            {
                var jump = GetHost(pinned.Id);
                transport = (SshTransport)await ConnectWithCredentialsAsync(jump, jumpRoute, false, Validate, cancellation, async login =>
                {
                    Validate();
                    return await SshTransport.OpenJumpAsync(jump, target, login, settings,
                        key => !cancellation.IsCancellationRequested && VerifyHostKey(jump, key, id, generation), cancellation);
                }, isJump: true);
                Validate();
            }
            else if (expected is { Type: not "direct" })
                transport = new SshTransport(expected.Type == "http" ? ProxyTypes.Http : ProxyTypes.Socks5,
                    expected.ProxyHost!, expected.ProxyPort!.Value);
            // 用户可能在第二个凭据窗口打开时关闭标签或退出账号。无需等待窗口回包即可清理跳板。
            using var cancelJump = expected?.JumpHost is null ? default :
                cancellation.Register(() => _ = Task.Run(transport!.Close));
            return await ConnectWithCredentialsAsync(target, expected, sftp, Validate, cancellation, login =>
            {
                Validate();
                transport?.Start();
                return connect(login, transport);
            });
        }
        catch (OperationCanceledException error) when (cancellation.IsCancellationRequested)
        {
            throw new OperationCanceledException("连接已取消。", error, cancellation);
        }
        finally
        {
            if (transport is not null) await Task.Run(transport.Release);
        }
    }
}
