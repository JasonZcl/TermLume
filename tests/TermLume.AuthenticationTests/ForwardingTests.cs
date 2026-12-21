using System.Text.Json;
using TermLume.Shared.Services;

internal static class ForwardingTests
{
    public static void Run(Action<bool, string> check)
    {
        var sessionId = Guid.NewGuid().ToString();
        ForwardingRequest Parse(object value) => ForwardingRequest.Parse(JsonSerializer.SerializeToElement(value));
        object Start(string remoteHost, object? localPort = null, object? remotePort = null) =>
            new { sessionId, action = "start", localPort = localPort ?? 1024, remoteHost, remotePort = remotePort ?? 65535 };

        check(Parse(new { sessionId, action = "list" }).Action == "list", "A forwarding list requires only the current SSH session");
        check(Parse(new { sessionId, action = "stop", localPort = 65535 }).LocalPort == 65535,
            "A forwarding stop selects a single local port");
        check(Parse(Start("127.0.0.1")) is { LocalPort: 1024, RemoteHost: "127.0.0.1", RemotePort: 65535 },
            "The minimum local port and maximum remote port are accepted");
        check(Parse(Start("db.internal", 65535, 1)).RemoteHost == "db.internal",
            "Private DNS names are passed to the remote SSH server without local lookup");
        check(Parse(Start("[2001:db8::1]")).RemoteHost == "2001:db8::1" && Parse(Start("::1")).RemoteHost == "::1",
            "Bracketed and unbracketed IPv6 forwarding targets are normalized");

        foreach (var port in new object[] { -1, 0, 1023, 65536, 5432.25, "5432", true })
        {
            Reject(() => Parse(Start("localhost", port)), "Invalid local ports are rejected for start");
            Reject(() => Parse(new { sessionId, action = "stop", localPort = port }), "Invalid local ports are rejected for stop");
        }
        foreach (var port in new object[] { 0, 65536, 22.5, "22" })
            Reject(() => Parse(Start("localhost", remotePort: port)), "Invalid destination ports are rejected");
        foreach (var name in new[]
        {
            "", " ", "db.local\n", "app@db", "db.local:5432", "https://db", "db/path", "[::1]:22",
            "127.1", "256.0.0.1", "0.0.0.0", "::", "fe80::1%2", ".db.local", "db..local", new string('a', 254)
        })
            Reject(() => Parse(Start(name)), "Malformed forwarding targets are rejected");
        Reject(() => Parse(new { sessionId, action = "start", localPort = 8080, remoteHost = "db", remotePort = 80, bindHost = "0.0.0.0" }),
            "The renderer cannot supply a bind address");
        Reject(() => Parse(new { sessionId, action = "other" }), "Unknown forwarding actions are rejected");
        Reject(() => Parse(new { sessionId = "unknown", action = "list" }), "Invalid session identifiers are rejected");
        Reject(() => Parse(new { sessionId, action = "start", localPort = 8080 }), "Both target fields are required for forwarding");

        void Reject(Action action, string description)
        {
            try { action(); }
            catch (InvalidDataException) { check(true, description); return; }
            throw new InvalidOperationException(description);
        }
    }
}
