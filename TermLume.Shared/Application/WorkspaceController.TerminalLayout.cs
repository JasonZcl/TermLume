using System.Text.Json;
using System.Text.Json.Serialization;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private const string LayoutError = "终端布局无效，请在连接设置中重置本机布局。";
    private const int MaxLayoutBytes = 256 * 1024;

    // 仅记录引用和布局，绝不序列化 SSH 会话、终端内容、代理、凭据或批量命令。
    private sealed record TerminalTab(string HostId, string Name, bool Pinned,
        int? Peer = null, string? Direction = null, int Ratio = 50);
    private sealed record TerminalLayout(bool Restore, TerminalTab[] Tabs, string[] ProductionHosts);
    private static readonly JsonSerializerOptions LayoutJson = new(WorkspaceStore.JsonOptions)
    {
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    };

    private static void ValidateLayout(TerminalLayout state)
    {
        if (state.Tabs is not { Length: <= 12 } || state.ProductionHosts is not { Length: <= 1000 } ||
            state.ProductionHosts.Any(id => id is not { Length: > 0 and <= 100 }) ||
            (!state.Restore && state.Tabs.Length > 0)) throw new InvalidDataException(LayoutError);
        var paired = new HashSet<int>();
        for (var i = 0; i < state.Tabs.Length; i++)
        {
            var tab = state.Tabs[i];
            if (tab is not { HostId.Length: > 0 and <= 100, Name.Length: <= 48, Ratio: >= 25 and <= 75 } ||
                tab.Name.Any(c => char.IsControl(c) || char.GetUnicodeCategory(c) == System.Globalization.UnicodeCategory.Format))
                throw new InvalidDataException(LayoutError);
            if (tab.Peer is int peer)
            {
                if (peer < 0 || peer >= state.Tabs.Length || !paired.Add(i) || !paired.Add(peer) ||
                    tab.Direction is not ("columns" or "rows")) throw new InvalidDataException(LayoutError);
            }
            else if (tab.Direction is not null) throw new InvalidDataException(LayoutError);
        }
    }

    private TerminalLayout ConfigureTerminalLayout(JsonElement payload)
    {
        var action = payload.GetProperty("action").GetString();
        var file = Path.Combine(store.DirectoryPath, "terminal-layout.json");
        TerminalLayout state = new(true, [], []);
        try
        {
            using var input = File.OpenRead(file);
            if (input.Length > MaxLayoutBytes) throw new InvalidDataException(LayoutError);
            state = JsonSerializer.Deserialize<TerminalLayout>(input, LayoutJson) ?? throw new InvalidDataException(LayoutError);
            ValidateLayout(state);
        }
        catch (FileNotFoundException) { }
        catch (Exception error) when (error is JsonException or InvalidDataException)
        {
            if (action != "reset") throw new InvalidDataException(LayoutError, error);
            state = new(true, [], []);
        }
        if (action == "read") return state;
        // 渲染进程的异步保存请求不能落到刚切换的新工作区。
        if (!payload.TryGetProperty("workspaceId", out var context) || context.GetString() != workspaceContext?.Id)
            throw new InvalidOperationException("工作区已切换，请重试。");
        var ids = workspace.Hosts.Select(h => h.Id).ToHashSet();
        switch (action)
        {
            case "save":
                var tabs = payload.GetProperty("tabs").Deserialize<TerminalTab[]>(LayoutJson) ?? throw new InvalidDataException(LayoutError);
                state = state with { Restore = payload.GetProperty("restore").GetBoolean(), Tabs = tabs };
                ValidateLayout(state);
                if (tabs.Any(tab => !ids.Contains(tab.HostId))) throw new InvalidDataException(TargetChanged);
                break;
            case "production":
                var host = GetConnectionHost(payload);
                var marked = state.ProductionHosts.Where(ids.Contains).ToHashSet();
                if (payload.GetProperty("enabled").GetBoolean()) marked.Add(host.Id);
                else marked.Remove(host.Id);
                state = state with { ProductionHosts = marked.ToArray() };
                break;
            case "reset":
                state = state with { Tabs = [], Restore = false };
                break;
            default: throw new InvalidDataException(LayoutError);
        }
        ValidateLayout(state);
        var data = JsonSerializer.SerializeToUtf8Bytes(state, LayoutJson);
        if (data.Length > MaxLayoutBytes) throw new InvalidDataException(LayoutError);
        var temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllBytes(temp, data);
            File.Move(temp, file, true);
        }
        finally { File.Delete(temp); }
        return state;
    }
}
