using TermLume.Shared.Services;

internal static class WorkspaceUpgradeTests
{
    // 使用 0.12.0 的文件结构。不能用新版对象先序列化，否则会漏测新增字段缺失的情况。
    internal static void Run(string directory, Action<bool, string> check)
    {
        Directory.CreateDirectory(directory);
        var source = Path.Combine(AppContext.BaseDirectory, "workspace-0.12.0.json");
        var file = Path.Combine(directory, "workspace.json");
        File.Copy(source, file);
        var store = new WorkspaceStore(directory);
        var legacy = store.Load();
        check(File.ReadAllBytes(source).SequenceEqual(File.ReadAllBytes(file)),
            "Opening a 0.12.0 workspace does not rewrite its original file");
        store.Save(legacy);
        var reopened = new WorkspaceStore(directory).Load();
        var host = reopened.Hosts.Single();
        check(host.Name == "旧版测试机" && host.Username == "fixture" && host.Address == "legacy.example.test" &&
              host.Port == 2202 && host.Group == "QA" && host.AuthType == "key" && host.PrivateKeyPath == "synthetic/key" &&
              host.Favorite && host.LastConnectedAt?.Year == 2026 && reopened.Groups.Contains("Empty group"),
              "0.12.0 host, key path, favorites, recents and empty groups survive saving and reopening");
        check(reopened.Snippets.Single() is { Name: "Status", Command: "uptime", Group: "" } &&
              reopened.KnownHosts["legacy.example.test:2202:ssh-ed25519"] == "SHA256:synthetic",
              "0.12.0 ungrouped snippets and local host fingerprints survive the upgrade");
        check(reopened.Preferences is { Language: "en", FontSize: 17, TerminalTheme: "nord", SidebarCollapsed: true },
              "0.12.0 language, terminal settings and sidebar preference survive the upgrade");
    }
}
