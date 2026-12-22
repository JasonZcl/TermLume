using TermLume.Shared.Models;
using TermLume.Shared.Services;

internal static class LocalSecurityTests
{
    public static void Run(string root, Action<bool, string> check)
    {
        var dir = Directory.CreateDirectory(Path.Combine(root, "secure-" + Guid.NewGuid().ToString("N"))).FullName;
        string FileAt(string name) => Path.Combine(dir, name + ".json");
        static bool Denied(Action operation)
        {
            try { operation(); return false; }
            catch (IOException) { return true; }
        }
        var store = new WorkspaceStore(dir);
        var marker = FileAt("local-protection");
        File.WriteAllText(marker, "{}");
        check(Denied(() => store.Load()), "invalid encryption state cannot downgrade the workspace");
        File.Delete(marker);
        if (!SshCredentialStore.Supported) return;
        const string name = "local-test-group";
        var workspace = new Workspace { Groups = [name] };
        store.Save(workspace);
        WorkspaceOutbox.Load(dir, new WorkspaceSnapshot(7, workspace)).Save();
        var vault = new SshCredentialStore(dir);
        var entry = new SshCredentialStore.Entry(name, false, "test", new string('A', 64));
        var file = FileAt("workspace");
        var other = FileAt("terminal-layout");
        try
        {
            foreach (var id in new[] { "one", "two" }) vault.Save(id, entry, "temporary");
            foreach (var key in new[] { "connection-routes", "forwarding-templates", "sftp-places", "terminal-layout", "workspace-display", "activity-log" })
                File.WriteAllText(FileAt(key), name);
            new ConnectionSettings { KeepAliveSeconds = 35 }.Save(dir);
            using (var locked = File.Open(other, FileMode.Open, FileAccess.Read, FileShare.None))
                check(store.Load().Groups.Contains(name), "optional layout lock does not block ordinary workspace startup");
            var paths = Directory.GetFiles(dir);
            check(paths.Length == 10 && LocalDataProtection.Configure(dir, "enable") &&
                paths.All(path => File.ReadAllBytes(path).AsSpan().StartsWith("TL16!"u8) && !File.ReadAllText(path).Contains(name)),
                "protect all ten local data files, including display and tags");
            check(ConnectionSettings.Load(dir).KeepAliveSeconds == 35 && store.Load().Groups.Contains(name) && WorkspaceOutbox.Load(dir, new(0, new())).Confirmed.Revision == 7 &&
                vault.Read("one", vault.Entries()["one"]) == "temporary", "encrypted cache, outbox and credential index reopen");
            var first = File.ReadAllBytes(file);
            store.Save(workspace);
            check(!File.ReadAllBytes(file).SequenceEqual(first), "repeated save uses fresh encryption material");
            LocalDataProtection.Configure(dir, "rotate");
            var rotated = File.ReadAllBytes(file);
            File.WriteAllText(marker, """{"Slot":2,"Previous":1}""");
            check(LocalDataProtection.Configure(dir, "rotate") && File.ReadAllBytes(file).SequenceEqual(rotated),
                "retry after interrupted rotation keeps converted files and does not rotate twice");
            File.WriteAllBytes(file, first);
            check(Denied(() => store.Load()), "retired file rejected");
            File.WriteAllBytes(file, File.ReadAllBytes(other));
            check(Denied(() => store.Load()), "sealed files bound to name");
            File.WriteAllBytes(file, [.. rotated[..^1], (byte)(rotated[^1] ^ 1)]);
            check(Denied(() => store.Load()) && Denied(() => LocalDataProtection.Configure(dir, "disable")),
                "corrupt file stops read and conversion");
            File.WriteAllBytes(file, rotated);
            File.Delete(marker);
            check(Denied(() => store.Load()) && Denied(() => store.Save(workspace)), "lost marker never overwrites encrypted data");
            File.Delete(other);
            check(Denied(() => LocalDataProtection.Configure(dir)) &&
                Denied(() => LocalDataProtection.Write(other, "new layout"u8.ToArray())) && !File.Exists(other),
                "lost marker refuses new plaintext files beside encrypted data");
            File.WriteAllText(marker, """{"Slot":2}""");
            var old = vault.Entries();
            vault.ForgetAll();
            check(vault.Entries().Count == 0, "bulk credential removal");
            // Verify removal from the OS store even if an old local index is restored.
            LocalDataProtection.Write(FileAt("ssh-credentials"), System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(old, WorkspaceStore.JsonOptions));
            check(old.All(pair => Denied(() => vault.Read(pair.Key, pair.Value))), "restoring old index cannot restore passwords");
            vault.ForgetAll();
            File.WriteAllText(marker, """{"Slot":0,"Previous":2}""");
            File.WriteAllText(other, name);
            check(store.Load().Groups.Contains(name) && !LocalDataProtection.Configure(dir) && File.ReadAllText(file).Contains(name),
                "finish an interrupted change with mixed files");
            LocalDataProtection.Configure(dir, "enable");
            LocalDataProtection.RemoveKeys(dir);
            check(Denied(() => LocalDataProtection.Configure(dir)) && Denied(() => store.Load()) &&
                Denied(() => store.Save(workspace)), "lost OS key cannot silently reset workspace");
        }
        finally
        {
            try { vault.ForgetAll(); } catch (IOException) { }
            LocalDataProtection.RemoveKeys(dir);
        }
    }
}
