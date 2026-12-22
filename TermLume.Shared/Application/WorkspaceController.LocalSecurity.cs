using System.Text.Json;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private string ClipboardSettingsFile => Path.Combine(store.DirectoryPath, "clipboard-settings.json");

    private int ClipboardDelay()
    {
        if (!File.Exists(ClipboardSettingsFile)) return 0;
        if (new FileInfo(ClipboardSettingsFile).Length > 16) throw new InvalidDataException("剪贴板设置无效，请重新设置。");
        return int.TryParse(File.ReadAllText(ClipboardSettingsFile), out var value) && value is 0 or 15 or 30 or 60 or 120
            ? value : throw new InvalidDataException("剪贴板设置无效，请重新设置。");
    }

    private object LocalSecurity(JsonElement payload)
    {
        var action = payload.GetProperty("action").GetString();
        if (action == "clipboard")
        {
            if (!payload.GetProperty("seconds").TryGetInt32(out var seconds) || seconds is not (0 or 15 or 30 or 60 or 120))
                throw new InvalidDataException("操作参数无效。");
            var file = ClipboardSettingsFile;
            var temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(temp, JsonSerializer.Serialize(seconds));
                File.Move(temp, file, true);
            }
            finally { File.Delete(temp); }
            action = "status";
        }
        else if (action != "status" && (!SshCredentialStore.Supported || action is not ("enable" or "rotate" or "disable") ||
            !payload.TryGetProperty("confirmed", out var ok) || ok.ValueKind != JsonValueKind.True))
            throw new InvalidDataException("操作参数无效。");

        var encrypted = LocalDataProtection.Configure(store.DirectoryPath, action!);
        int? secondsLeft;
        try { secondsLeft = ClipboardDelay(); }
        catch (InvalidDataException) { secondsLeft = null; }
        return new { encrypted, supported = SshCredentialStore.Supported, seconds = secondsLeft };
    }
}
