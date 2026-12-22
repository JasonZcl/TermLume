using System.Diagnostics;
using System.Text.Json;
using System.Threading.Channels;
using TermLume.DesktopBackend;
using TermLume.Shared.Abstractions;
using TermLume.Shared.Application;
using TermLume.Shared.Models;
using TermLume.Shared.Services;

// 默认短测。2 小时验收使用 --seconds 7200，Unix 上加 --agent 可在独立 OpenSSH Agent 中使用一次性测试密钥。
bool agent = args.Contains("--agent");
var options = args.Where(arg => arg != "--agent").ToArray();
int seconds = 12;
if (options.Length != 0 && (options is not ["--seconds", var duration] || !int.TryParse(duration, out seconds) || seconds is < 10 or > 604800))
    throw new ArgumentException("Usage: [--seconds 10..604800] [--agent]");
if (agent && OperatingSystem.IsWindows())
    throw new PlatformNotSupportedException("Windows OpenSSH Agent uses the system service. This test only starts a private Unix agent.");

using var cancel = new CancellationTokenSource();
Console.CancelKeyPress += (_, e) => { e.Cancel = true; cancel.Cancel(); };
var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("TERMLUME_TEST_PYTHON") ??
                                 (OperatingSystem.IsWindows() ? "python" : "python3"))
{
    UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true,
    ArgumentList = { Path.Combine(AppContext.BaseDirectory, "echo_fixture.py") }
};
start.Environment.Remove("SSH_AUTH_SOCK");
start.Environment.Remove("SSH_AGENT_PID");
if (agent) start.ArgumentList.Add("--agent");
using var server = Process.Start(start) ?? throw new InvalidOperationException("Failed to start the SSH fixture.");
var root = Directory.CreateTempSubdirectory("TermLume-SSH-");
try
{
    var endpoint = await ReceiveAsync();
    var profile = new HostProfile
    {
        Name = "Stability test", Address = "127.0.0.1", Username = "fixture", Port = endpoint.GetProperty("port").GetInt32()
    };
    var fingerprint = endpoint.GetProperty("fingerprint").GetString();
    if (agent)
    {
        var socket = endpoint.GetProperty("socket").GetString();
        if (string.IsNullOrEmpty(socket) || !Path.IsPathFullyQualified(socket) || fingerprint is null)
            throw new InvalidOperationException("Missing isolated agent.");
        Environment.SetEnvironmentVariable("SSH_AUTH_SOCK", socket);
    }
    new WorkspaceStore(root.FullName).Save(new Workspace { Hosts = [profile] });
    new ConnectionSettings { KeepAliveSeconds = 5 }.Save(root.FullName);

    // 使用真实桌面调度器，所有请求与回调串行投递，SSH 连接、读写、释放在实际后台线程执行。
    using var dispatcher = new ThreadDispatcher();
    var host = new EchoHost(endpoint.GetProperty("host").GetString()!, endpoint.GetProperty("secret").GetString()!);
    var controller = new WorkspaceController(root.FullName, host, dispatcher, new TestAccount(), new LocalTestWorkspaceSynchronization());
    Exception? failure = null;
    dispatcher.BeginInvoke(async () =>
    {
        try { await ExerciseAsync(controller, host, profile, fingerprint); }
        catch (Exception ex) { failure = ex; }
        finally
        {
            try { await controller.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(30)); }
            catch (Exception ex) { failure ??= ex; }
            dispatcher.Stop();
        }
    });
    var previousContext = SynchronizationContext.Current;
    try { dispatcher.Run(); }
    finally { SynchronizationContext.SetSynchronizationContext(previousContext); }
    if (failure is not null) throw new Exception("SSH stability test failed.", failure);
    await VerifyClosedAsync();
    Console.WriteLine("PASS controller shutdown released all 12 replacement sessions.");
}
finally
{
    server.StandardInput.Close();
    if (!server.WaitForExit(5000)) server.Kill(entireProcessTree: true);
    root.Delete(recursive: true);
}

async Task<JsonElement> ReceiveAsync() =>
    JsonSerializer.Deserialize<JsonElement>(await server.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(25))
        ?? throw new EndOfStreamException("Unexpected end of SSH fixture output."));

async Task<int[]> StatsAsync()
{
    await server.StandardInput.WriteLineAsync("stats");
    return (await ReceiveAsync()).Deserialize<int[]>()!;
}

async Task VerifyClosedAsync()
{
    for (int attempt = 0; attempt < 100; attempt++)
    {
        if ((await StatsAsync()).Length == 0) return;
        await Task.Delay(50);
    }
    throw new InvalidOperationException("The fixture still has open channels.");
}

async Task ExerciseAsync(WorkspaceController controller, EchoHost host, HostProfile profile, string? fingerprint)
{
    const int limit = 12;
    var route = fingerprint is null ? null : new { type = "direct", authentication = "agent", agentFingerprint = fingerprint };
    if (route is not null)
    {
        var keys = (await Call("agentKeys", new { })).GetProperty("result");
        if (keys.GetArrayLength() != 1 || keys[0].GetProperty("fingerprint").GetString() != fingerprint)
            throw new InvalidOperationException("The private OpenSSH Agent did not expose the synthetic key.");
        await Call("connectionRoute", new { hostId = profile.Id, expectedTarget = profile, route });
    }
    string[] sessions = Enumerable.Range(0, limit).Select(_ => Guid.NewGuid().ToString("N")).ToArray();
    Task Connect(string sessionId) => Call("connect", new { sessionId, hostId = profile.Id, route });
    await Task.WhenAll(sessions.Select(Connect));
    var excess = await Call("connect", new { sessionId = Guid.NewGuid().ToString("N"), hostId = profile.Id, route }, expectOk: false);
    if (!excess.GetProperty("error").GetString()!.Contains("12") || host.Prompts != limit)
        throw new InvalidOperationException("The 13th SSH session must fail before asking for credentials.");
    Console.WriteLine($"PASS opened {limit} simultaneous SSH sessions via {(agent ? "OpenSSH Agent" : "password")}, rejected session 13.");

    await RoundTrip();
    var watch = Stopwatch.StartNew();
    var interval = TimeSpan.FromSeconds(seconds);
    int rounds = 0, previousMinimum = 0;
    do
    {
        var before = watch.Elapsed;
        var pause = TimeSpan.FromSeconds(Math.Clamp((interval - before).TotalSeconds, 0, 60));
        await Task.Delay(pause, cancel.Token);
        if (watch.Elapsed - before > pause + TimeSpan.FromSeconds(30))
            throw new InvalidOperationException("Probe delayed by over 30 seconds. Check for system sleep before rerunning.");
        await RoundTrip();
        var counters = await StatsAsync();
        // 每条通道都要收到保活。最后一轮可能短于两个保活周期，不强求该轮增长。
        if (counters.Length != limit || counters[0] == 0 ||
            (pause.TotalSeconds >= 9 && counters[0] <= previousMinimum))
            throw new InvalidOperationException("Missing SSH keepalive on an active session.");
        previousMinimum = counters[0];
        Console.WriteLine($"PASS round {++rounds}, {watch.Elapsed:g}, {limit} echo channels, minimum SSH keepalive count {previousMinimum}.");
    } while (watch.Elapsed < interval);

    await Task.WhenAll(sessions.Select(id => Call("disconnect", new { sessionId = id })));
    if (controller.Status.Ssh != 0) throw new InvalidOperationException("Sessions leaked after disconnect.");
    await VerifyClosedAsync();
    await Task.WhenAll(sessions.Select(Connect));
    await RoundTrip();
    Console.WriteLine("PASS disconnected all sessions and reused every slot.");

    async Task RoundTrip()
    {
        if (controller.Status.Ssh != limit || host.Ended) throw new InvalidOperationException("Unexpected SSH disconnection.");
        await Task.WhenAll(sessions.Select(async sessionId =>
        {
            string text = Guid.NewGuid().ToString("N") + " 回显";
            await Call("input", new { sessionId, data = text });
            string actual = "";
            do
            {
                var data = await host.Outputs[sessionId].Reader.ReadAsync(cancel.Token).AsTask().WaitAsync(TimeSpan.FromSeconds(15));
                await Call("ack", new { sessionId });
                actual += data;
                if (!text.StartsWith(actual, StringComparison.Ordinal)) throw new InvalidOperationException("Mismatched session output.");
            } while (actual != text);
        }));
    }

    async Task<JsonElement> Call(string op, object payload, bool expectOk = true)
    {
        var id = Guid.NewGuid().ToString("N");
        var request = JsonSerializer.SerializeToElement(new { id, op, payload }, WorkspaceStore.JsonOptions);
        await controller.HandleAsync(request).WaitAsync(TimeSpan.FromSeconds(45));
        var reply = host.Replies[id];
        host.Replies.Remove(id);
        if (reply.GetProperty("ok").GetBoolean() != expectOk)
            throw new InvalidOperationException($"Unexpected reply for {op}: " + (reply.TryGetProperty("error", out var error) ? error.GetString() : "success"));
        return reply;
    }
}

sealed class EchoHost(string expectedHost, string secret) : IWorkspaceHost
{
    public int Prompts { get; private set; }
    public bool Ended { get; private set; }
    public Dictionary<string, JsonElement> Replies { get; } = [];
    public Dictionary<string, Channel<string>> Outputs { get; } = [];

    public void Send(object message)
    {
        var item = JsonSerializer.SerializeToElement(message, WorkspaceStore.JsonOptions);
        switch (item.GetProperty("type").GetString())
        {
            case "connected":
                Outputs[item.GetProperty("sessionId").GetString()!] = Channel.CreateUnbounded<string>();
                break;
            case "output":
                Outputs[item.GetProperty("sessionId").GetString()!].Writer.TryWrite(item.GetProperty("data").GetString()!);
                break;
            case "reply": Replies.Add(item.GetProperty("id").GetString()!, item); break;
            case "ended": Ended = true; break;
        }
    }

    public Task<T?> RequestAsync<T>(string operation, object? payload = null)
    {
        object result;
        if (operation == "trustHost")
            result = JsonSerializer.SerializeToElement(payload).GetProperty("message").GetString()!.Contains(expectedHost, StringComparison.Ordinal);
        else if (operation == "credential")
        {
            Prompts++;
            result = JsonSerializer.SerializeToElement(secret);
        }
        else throw new InvalidOperationException("Unexpected native request.");
        return Task.FromResult((T?)result);
    }
}
