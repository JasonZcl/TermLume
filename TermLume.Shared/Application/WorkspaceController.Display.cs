using System.Globalization;
using System.Text.Json;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private const string InvalidDisplayFile = "本机界面配置无法读取。请检查 workspace-display.json 文件。";
    private const string InvalidHostTags = "每台主机最多使用 12 个标签，每个标签限 24 个字符，不能包含逗号或控制字符。";
    private const int DisplayLimit = 2 * 1024 * 1024;
    private sealed record DisplayState(int Width, bool List, bool Recent, bool Dismissed, Dictionary<string, string[]> Tags);

    private static bool ValidHostTags(string[]? tags) =>
        tags is { Length: <= 12 } && tags.All(tag => tag is { Length: > 0 and <= 24 } && tag == tag.Trim() &&
            !tag.Any(c => c is ',' or '，' || char.IsControl(c) || char.GetUnicodeCategory(c) is
                UnicodeCategory.Format or UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator)) &&
            tags.Distinct(StringComparer.OrdinalIgnoreCase).Count() == tags.Length;

    // 标签与显示方式跟随当前账号和工作区的本机目录，绝不合入主机资料、待同步队列或团队导出。
    private DisplayState ConfigureDisplay(JsonElement payload)
    {
        var file = Path.Combine(store.DirectoryPath, "workspace-display.json");
        var action = payload.GetProperty("action").GetString();
        DisplayState state = new(182, false, false, false, []);
        try
        {
            using var stream = LocalDataProtection.OpenRead(file);
            if (stream.Length > DisplayLimit) throw new InvalidDataException(InvalidDisplayFile);
            state = JsonSerializer.Deserialize<DisplayState>(stream, LayoutJson) ?? throw new InvalidDataException(InvalidDisplayFile);
            if (state.Width is < 168 or > 360 || state.Tags is not { Count: <= 1000 } ||
                state.Tags.Any(kv => kv.Key.Length is 0 or > 100 || !ValidHostTags(kv.Value)))
                throw new InvalidDataException(InvalidDisplayFile);
        }
        catch (FileNotFoundException) { }
        catch (JsonException error) { throw new InvalidDataException(InvalidDisplayFile, error); }

        var ids = workspace.Hosts.Select(host => host.Id).ToHashSet(StringComparer.Ordinal);
        foreach (var id in state.Tags.Keys.Where(key => !ids.Contains(key)).ToArray()) state.Tags.Remove(id);
        if (action == "read") return state;
        if (!payload.TryGetProperty("workspaceId", out var context) || context.GetString() != workspaceContext?.Id)
            throw new InvalidOperationException("工作区已切换，请重试。");

        switch (action)
        {
            case "layout":
                var width = payload.GetProperty("width").GetInt32();
                if (width is < 168 or > 360) throw new InvalidDataException(InvalidDisplayFile);
                state = state with
                {
                    Width = width, List = payload.GetProperty("list").GetBoolean(),
                    Recent = payload.GetProperty("recent").GetBoolean(), Dismissed = payload.GetProperty("dismissed").GetBoolean()
                };
                break;
            case "tags":
                var hostId = payload.GetProperty("hostId").GetString();
                if (hostId is null || !ids.Contains(hostId)) throw new InvalidOperationException("主机不存在。");
                var tags = payload.GetProperty("tags").Deserialize<string[]>(LayoutJson);
                if (!ValidHostTags(tags)) throw new InvalidDataException(InvalidHostTags);
                if (tags!.Length == 0) state.Tags.Remove(hostId);
                else state.Tags[hostId] = tags;
                break;
            default: throw new InvalidDataException("未知操作。");
        }
        var bytes = JsonSerializer.SerializeToUtf8Bytes(state, LayoutJson);
        if (bytes.Length > DisplayLimit || state.Tags.Count > 1000) throw new InvalidDataException(InvalidHostTags);
        LocalDataProtection.Write(file, bytes);
        return state;
    }
}
