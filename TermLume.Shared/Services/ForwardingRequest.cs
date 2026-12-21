using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;

namespace TermLume.Shared.Services;

/// <summary>本地转发只允许选择端口。监听地址由后端固定，目标主机交给远端 SSH 服务解析。</summary>
public sealed record ForwardingRequest(string SessionId, string Action, int LocalPort, string RemoteHost, int RemotePort)
{
    private const string InvalidRequest = "端口转发请求无效。";
    private const string InvalidHost = "请输入有效的目标主机名或 IP 地址，不要包含端口或协议。";

    public static ForwardingRequest Parse(JsonElement payload)
    {
        if (payload.ValueKind != JsonValueKind.Object)
            throw new InvalidDataException(InvalidRequest);
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in payload.EnumerateObject())
            if (item.Name is not ("sessionId" or "action" or "localPort" or "remoteHost" or "remotePort") || !names.Add(item.Name))
                throw new InvalidDataException(InvalidRequest);
        if (!payload.TryGetProperty("sessionId", out var id) || id.ValueKind != JsonValueKind.String ||
            id.GetString() is not { Length: 32 or 36 } sessionId || !Guid.TryParse(sessionId, out _) ||
            !payload.TryGetProperty("action", out var action) || action.ValueKind != JsonValueKind.String ||
            action.GetString() is not ("list" or "start" or "stop"))
            throw new InvalidDataException(InvalidRequest);
        if (action.GetString() == "list") return new(sessionId, "list", 0, "", 0);
        if (!payload.TryGetProperty("localPort", out var local) || local.ValueKind != JsonValueKind.Number ||
            !local.TryGetInt32(out var localPort) || localPort is < 1024 or > 65535)
            throw new InvalidDataException("本地端口应为 1024 至 65535 的整数。");
        if (action.GetString() == "stop") return new(sessionId, "stop", localPort, "", 0);
        if (!payload.TryGetProperty("remotePort", out var remote) || remote.ValueKind != JsonValueKind.Number ||
            !remote.TryGetInt32(out var remotePort) || remotePort is < 1 or > 65535)
            throw new InvalidDataException("目标端口应为 1 至 65535 的整数。");
        if (!payload.TryGetProperty("remoteHost", out var host) || host.ValueKind != JsonValueKind.String)
            throw new InvalidDataException(InvalidHost);
        return new(sessionId, "start", localPort, NormalizeHost(host.GetString()!), remotePort);
    }

    private static string NormalizeHost(string host)
    {
        if (host.Length is 0 or > 253 || host.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)) || host.Contains('%'))
            throw new InvalidDataException(InvalidHost);
        if (host.Contains(':'))
        {
            if (host.StartsWith('[') && host.EndsWith(']')) host = host[1..^1];
            if (host.Contains('[') || host.Contains(']') || !IPAddress.TryParse(host, out var ip) ||
                ip.AddressFamily != AddressFamily.InterNetworkV6 || ip.Equals(IPAddress.IPv6Any))
                throw new InvalidDataException(InvalidHost);
            return ip.ToString();
        }
        // 不接受 127.1、八进制等不同系统对其解释可能不同的 IP 写法。
        if (IPAddress.TryParse(host, out var address))
        {
            if (address.ToString() != host || address.Equals(IPAddress.Any)) throw new InvalidDataException(InvalidHost);
            return host;
        }
        try { host = new IdnMapping { UseStd3AsciiRules = true }.GetAscii(host); }
        catch (ArgumentException) { throw new InvalidDataException(InvalidHost); }
        if (host.Length > 253 || host.All(c => char.IsAsciiDigit(c) || c == '.') || Uri.CheckHostName(host) != UriHostNameType.Dns)
            throw new InvalidDataException(InvalidHost);
        return host;
    }
}
