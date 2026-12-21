using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    // 仅保存配置。模板的本地读写、跨设备同步均无权创建监听器。
    private sealed record ForwardTemplate(string Id, string HostId, string Name, int LocalPort, string RemoteHost, int RemotePort);
    private const string InvalidForwardTemplate = "端口转发模板无效，请检查名称、主机和端口。";
    private const int MaxForwardTemplateBytes = 512 * 1024;
    private static readonly JsonSerializerOptions ForwardTemplateJson = new(WorkspaceStore.JsonOptions)
    {
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        PropertyNameCaseInsensitive = false,
        RespectRequiredConstructorParameters = true,
        NumberHandling = JsonNumberHandling.Strict,
        AllowDuplicateProperties = false
    };

    private static void ValidateTemplateFields(ForwardTemplate[] templates)
    {
        if (templates is not { Length: <= 200 }) throw new InvalidDataException("每个工作区最多保存 200 个转发模板。");
        var ids = new HashSet<Guid>();
        var hosts = new Dictionary<Guid, HashSet<string>>();
        foreach (var item in templates)
        {
            if (item is not { Id.Length: 32, HostId.Length: 32, Name.Length: >= 1 and <= 64, LocalPort: >= 1024 and <= 65535,
                    RemoteHost.Length: >= 1 and <= 253, RemotePort: >= 1 and <= 65535 } ||
                !Guid.TryParseExact(item.Id, "N", out var id) || !ids.Add(id) ||
                !Guid.TryParseExact(item.HostId, "N", out var hostId) ||
                item.Name != item.Name.Trim() || item.Name.Any(c => char.IsControl(c) || char.GetUnicodeCategory(c) == UnicodeCategory.Format) ||
                ForwardingRequest.NormalizeHost(item.RemoteHost) != item.RemoteHost)
                throw new InvalidDataException(InvalidForwardTemplate);
            if (!hosts.TryGetValue(hostId, out var names)) hosts[hostId] = names = new(StringComparer.OrdinalIgnoreCase);
            if (!names.Add(item.Name)) throw new InvalidDataException("此主机已有同名转发模板，请换个名称。");
            if (names.Count > 24) throw new InvalidDataException("每台主机最多保存 24 个转发模板。");
        }
    }

    private void ValidateForwardTemplates(ForwardTemplate[] templates)
    {
        ValidateTemplateFields(templates);
        var current = workspace.Hosts.Select(item => item.Id).ToHashSet();
        if (templates.Any(item => !current.Contains(item.HostId))) throw new InvalidDataException(TargetChanged);
    }

    private ForwardTemplate[] ReadForwardTemplates()
    {
        try
        {
            using var input = File.OpenRead(Path.Combine(store.DirectoryPath, "forwarding-templates.json"));
            if (input.Length > MaxForwardTemplateBytes) throw new InvalidDataException(InvalidForwardTemplate);
            var templates = JsonSerializer.Deserialize<ForwardTemplate[]>(input, ForwardTemplateJson)
                ?? throw new InvalidDataException(InvalidForwardTemplate);
            ValidateTemplateFields(templates);
            // 删除主机后不再显示、上传其模板，下次写入时一并清理。
            var current = workspace.Hosts.Select(item => item.Id).ToHashSet();
            return templates.Where(item => current.Contains(item.HostId)).ToArray();
        }
        catch (FileNotFoundException) { return []; }
        catch (JsonException error) { throw new InvalidDataException(InvalidForwardTemplate, error); }
    }

    private void WriteForwardTemplates(ForwardTemplate[] templates)
    {
        ValidateForwardTemplates(templates);
        var data = JsonSerializer.SerializeToUtf8Bytes(templates, ForwardTemplateJson);
        if (data.Length > MaxForwardTemplateBytes) throw new InvalidDataException(InvalidForwardTemplate);
        var file = Path.Combine(store.DirectoryPath, "forwarding-templates.json");
        var temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllBytes(temp, data);
            File.Move(temp, file, true);
        }
        finally { File.Delete(temp); }
    }

    private object ConfigureForwardTemplates(JsonElement payload)
    {
        if (!payload.TryGetProperty("workspaceId", out var context) || context.GetString() != workspaceContext?.Id)
            throw new InvalidOperationException("工作区已切换，请重试。");
        var sessionId = payload.GetProperty("sessionId").GetString()!;
        if (!sessions.ContainsKey(sessionId) || sessionActivity.GetValueOrDefault(sessionId) is not { ConnectedAt: not null, Closed: false } activity)
            throw new InvalidOperationException(SshSession.SessionClosed);
        var host = GetHost(payload.GetProperty("hostId").GetString()!);
        if (ConnectionTarget(activity.Host) != ConnectionTarget(host)) throw new InvalidOperationException(TargetChanged);
        var action = payload.GetProperty("action").GetString();
        var fields = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in payload.EnumerateObject())
            if (!fields.Add(item.Name) || !(item.Name is "workspaceId" or "sessionId" or "hostId" or "action" ||
                    action == "save" && item.Name is "name" or "localPort" or "remoteHost" or "remotePort" ||
                    action == "delete" && item.Name == "id"))
                throw new InvalidDataException(InvalidForwardTemplate);

        var templates = ReadForwardTemplates();
        switch (action)
        {
            case "list": break;
            case "save":
                var name = payload.GetProperty("name").GetString()?.Trim() ?? "";
                var target = ForwardingRequest.NormalizeHost(payload.GetProperty("remoteHost").GetString() ?? "");
                templates = [.. templates, new ForwardTemplate(Guid.NewGuid().ToString("N"), host.Id, name,
                    payload.GetProperty("localPort").GetInt32(), target, payload.GetProperty("remotePort").GetInt32())];
                WriteForwardTemplates(templates);
                break;
            case "delete":
                var id = payload.GetProperty("id").GetString();
                if (!templates.Any(item => item.HostId == host.Id && item.Id == id)) throw new InvalidDataException(InvalidForwardTemplate);
                templates = templates.Where(item => item.Id != id).ToArray();
                WriteForwardTemplates(templates);
                break;
            default: throw new InvalidDataException(InvalidForwardTemplate);
        }
        return new { templates = templates.Where(item => item.HostId == host.Id).ToArray() };
    }
}
