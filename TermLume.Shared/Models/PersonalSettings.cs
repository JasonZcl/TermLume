using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using TermLume.Shared.Services;

namespace TermLume.Shared.Models;

// 独立于 Workspace 和本机配置。新增本机字段时不会自动进入同步协议。
public sealed record PersonalConnection(int KeepAliveSeconds, int ConnectTimeoutSeconds, int SftpTimeoutSeconds);
public sealed record PersonalRoute(string HostId, string Endpoint, string Type, string Authentication,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? JumpHostId = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? JumpEndpoint = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ProxyHost = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? ProxyPort = null);
public sealed record PersonalSftp(string HostId, string Scope, string[] Paths);
public sealed record PersonalForward(string Id, string HostId, string Name, int LocalPort, string RemoteHost, int RemotePort);

/// <summary>一个账号在一个工作区中主动同步的设置。未同步的类别省略，空数组表示已清空。</summary>
public sealed record PersonalSettings(
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PersonalConnection? Connection = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PersonalRoute[]? Routes = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PersonalSftp[]? Sftp = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PersonalForward[]? Forwards = null)
{
    private const string Invalid = "个人同步设置格式无效或超出容量限制。";
    private static readonly JsonSerializerOptions StrictJson = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        AllowDuplicateProperties = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectRequiredConstructorParameters = true,
        RespectNullableAnnotations = true
    };

    public static PersonalSettings Parse(JsonElement settings)
    {
        try
        {
            var value = settings.Deserialize<PersonalSettings>(StrictJson) ?? throw new InvalidDataException(Invalid);
            value.Validate();
            return value;
        }
        catch (JsonException error) { throw new InvalidDataException(Invalid, error); }
    }

    public void Validate()
    {
        if (Routes is { Length: > 1000 } || Sftp is { Length: > 1000 } || Forwards is { Length: > 200 })
            throw new InvalidDataException(Invalid);
        if (Connection is { } c) new ConnectionSettings
        {
            KeepAliveSeconds = c.KeepAliveSeconds, ConnectTimeoutSeconds = c.ConnectTimeoutSeconds,
            SftpTimeoutSeconds = c.SftpTimeoutSeconds
        }.Validate();

        var targets = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var route in Routes ?? [])
        {
            if (route is null || !ValidId(route.HostId) || !targets.Add(route.HostId) || !Digest(route.Endpoint) ||
                route.Authentication is not ("default" or "interactive" or "keyInteractive" or "agent" or "agentInteractive"))
                throw new InvalidDataException(Invalid);
            var valid = route.Type switch
            {
                "jump" => ValidId(route.JumpHostId) && !StringComparer.OrdinalIgnoreCase.Equals(route.HostId, route.JumpHostId) &&
                    Digest(route.JumpEndpoint) && route.ProxyHost is null && route.ProxyPort is null,
                "http" or "socks5" => route.JumpHostId is null && route.JumpEndpoint is null &&
                    route.ProxyPort is >= 1 and <= 65535 && ValidHost(route.ProxyHost),
                "direct" => route.JumpHostId is null && route.JumpEndpoint is null && route.ProxyHost is null &&
                    route.ProxyPort is null && route.Authentication != "default",
                _ => false
            };
            if (!valid) throw new InvalidDataException(Invalid);
        }

        var scopes = new HashSet<string>(StringComparer.Ordinal);
        foreach (var place in Sftp ?? [])
            if (place is null || !ValidId(place.HostId) || !Digest(place.Scope) || !scopes.Add(place.Scope) ||
                place.Paths is not { Length: <= 20 } || place.Paths.Any(path => !RemotePath(path)) ||
                place.Paths.Distinct(StringComparer.Ordinal).Count() != place.Paths.Length)
                throw new InvalidDataException(Invalid);

        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var names = new Dictionary<string, HashSet<string>>(StringComparer.OrdinalIgnoreCase);
        foreach (var forward in Forwards ?? [])
        {
            if (forward is null || !ValidId(forward.Id) || !ids.Add(forward.Id) || !ValidId(forward.HostId) ||
                forward.Name is not { Length: >= 1 and <= 64 } || forward.Name != forward.Name.Trim() ||
                forward.Name.Any(c => char.IsControl(c) || char.GetUnicodeCategory(c) == UnicodeCategory.Format) ||
                forward.LocalPort is < 1024 or > 65535 || forward.RemotePort is < 1 or > 65535 || !ValidHost(forward.RemoteHost))
                throw new InvalidDataException(Invalid);
            if (!names.TryGetValue(forward.HostId, out var hostNames))
                names.Add(forward.HostId, hostNames = new(StringComparer.OrdinalIgnoreCase));
            if (!hostNames.Add(forward.Name) || hostNames.Count > 24) throw new InvalidDataException(Invalid);
        }
        if (JsonSerializer.SerializeToUtf8Bytes(this, WorkspaceStore.JsonOptions).Length > 2 * 1024 * 1024)
            throw new InvalidDataException(Invalid);
    }

    private static bool ValidId(string? id) => id?.Length == 32 && Guid.TryParseExact(id, "N", out _);
    private static bool Digest(string? value) => value?.Length == 64 && value.All(char.IsAsciiHexDigitUpper);
    private static bool ValidHost(string? host) => host is not null && ForwardingRequest.NormalizeHost(host) == host;
    private static bool RemotePath(string? path) => path is { Length: <= 4096 } && path.StartsWith('/') &&
        !path.Any(c => char.IsControl(c) || c is '\u2028' or '\u2029' or >= '\u202a' and <= '\u202e' or >= '\u2066' and <= '\u2069') &&
        !path.Split('/').Any(segment => segment is "." or "..");
}
