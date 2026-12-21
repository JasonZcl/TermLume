using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace TermLume.Shared.Services;

/// <summary>原生对话框与网页共用一份词典。业务层保留消息键，由界面按显示时的语言翻译。</summary>
public static class Localization
{
    private static readonly Lazy<Dictionary<string, string>> English = new(() =>
    {
        // 只加载程序随附的本地资源；读取失败不应阻止应用显示必要的错误提示。
        try
        {
            return JsonSerializer.Deserialize<Dictionary<string, string>>(
                File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Web", "locales", "en.json"))) ?? [];
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException)
        {
            return [];
        }
    });

    public static string Language { get; set; } = "zh-CN";

    internal static bool HasTranslation(string key) => English.Value.ContainsKey(key);

    // 启动失败时可能尚未创建工作区控制器，原生错误框也应使用上一次保存的语言。
    public static string LoadLanguage(string dataDirectory)
    {
        foreach (var file in new[] { "device-preferences.json", "workspace.json" })
        {
            try
            {
                using var stream = File.OpenRead(Path.Combine(dataDirectory, file));
                if (stream.Length > 8 * 1024 * 1024) continue;
                using var json = JsonDocument.Parse(stream);
                var node = json.RootElement;
                if (node.ValueKind != JsonValueKind.Object) continue;
                if (file == "workspace.json" && node.TryGetProperty("preferences", out var preferences)) node = preferences;
                if (node.ValueKind == JsonValueKind.Object && node.TryGetProperty("language", out var value) &&
                    value.ValueKind == JsonValueKind.String && value.GetString() is "en" or "zh-CN")
                    return value.GetString()!;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
        }
        return "zh-CN";
    }

    public static string Text(string text, params object?[] values)
    {
        var translated = Language == "en" ? English.Value.GetValueOrDefault(text, text) : text;
        return values.Length == 0
            ? translated
            : Regex.Replace(translated, @"\{(\d+)\}", match =>
                int.TryParse(match.Groups[1].Value, out var index) && index < values.Length
                    ? Convert.ToString(values[index], CultureInfo.InvariantCulture) ?? ""
                    : match.Value);
    }
}
