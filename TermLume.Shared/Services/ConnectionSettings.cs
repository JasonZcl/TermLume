using System.Text.Json;

namespace TermLume.Shared.Services;

/// <summary>设备级设置，只应用于新连接。不得进入工作区、离线队列或导出文件。</summary>
public sealed record ConnectionSettings
{
    private const string FileName = "connection-settings.json";
    public int KeepAliveSeconds { get; init; } = 25;
    public int ConnectTimeoutSeconds { get; init; } = 20;
    public int SftpTimeoutSeconds { get; init; } = 30;
    public bool AutoReconnect { get; init; }

    internal TimeSpan KeepAliveInterval => KeepAliveSeconds == 0
        ? Timeout.InfiniteTimeSpan : TimeSpan.FromSeconds(KeepAliveSeconds);

    internal void Validate()
    {
        if (KeepAliveSeconds != 0 && KeepAliveSeconds is < 5 or > 300)
            throw new InvalidDataException("保活间隔应为 5 至 300 秒，填 0 可关闭保活。");
        if (ConnectTimeoutSeconds is < 5 or > 120)
            throw new InvalidDataException("连接超时应为 5 至 120 秒。");
        if (SftpTimeoutSeconds is < 5 or > 300)
            throw new InvalidDataException("SFTP 操作超时应为 5 至 300 秒。");
    }

    public static ConnectionSettings Parse(JsonElement payload)
    {
        if (payload.ValueKind != JsonValueKind.Object || payload.EnumerateObject().Count() != 4 ||
            !payload.TryGetProperty("keepAliveSeconds", out var keepAlive) || keepAlive.ValueKind != JsonValueKind.Number || !keepAlive.TryGetInt32(out var keep) ||
            !payload.TryGetProperty("connectTimeoutSeconds", out var connectTimeout) || connectTimeout.ValueKind != JsonValueKind.Number || !connectTimeout.TryGetInt32(out var connect) ||
            !payload.TryGetProperty("sftpTimeoutSeconds", out var sftpTimeout) || sftpTimeout.ValueKind != JsonValueKind.Number || !sftpTimeout.TryGetInt32(out var sftp) ||
            !payload.TryGetProperty("autoReconnect", out var autoReconnect) || autoReconnect.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new InvalidDataException("连接设置不完整或格式无效。");
        var settings = new ConnectionSettings
        {
            KeepAliveSeconds = keep, ConnectTimeoutSeconds = connect,
            SftpTimeoutSeconds = sftp, AutoReconnect = autoReconnect.GetBoolean()
        };
        settings.Validate();
        return settings;
    }

    public static ConnectionSettings Load(string dataDirectory)
    {
        // 损坏的配置不应阻止启动，也不能导致用户未确认的自动重连。
        try
        {
            var path = Path.Combine(dataDirectory, FileName);
            if (!File.Exists(path)) return new();
            using var stream = File.OpenRead(path);
            if (stream.Length > 4096) return new();
            using var json = JsonDocument.Parse(stream);
            return Parse(json.RootElement);
        }
        catch (Exception error) when (error is JsonException or InvalidDataException or IOException or UnauthorizedAccessException)
        { return new(); }
    }

    public void Save(string dataDirectory)
    {
        Validate();
        Directory.CreateDirectory(dataDirectory);
        var path = Path.Combine(dataDirectory, FileName);
        var temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temporary, JsonSerializer.Serialize(this, WorkspaceStore.JsonOptions));
            File.Move(temporary, path, true);
        }
        finally { File.Delete(temporary); }
    }
}
