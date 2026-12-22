using TermLume.Shared.Models;
using TermLume.Shared.Services;

internal static class AccountDataCleanupTests
{
    public static void Run(string root, Action<bool, string> check)
    {
        string Account(char id) => Directory.CreateDirectory(Path.Combine(root, "cleanup", "accounts", new string(id, 64))).FullName;
        var account = Account('A');
        var other = Account('B');
        var shared = Directory.CreateDirectory(Path.Combine(account, "workspaces", Guid.NewGuid().ToString("N"))).FullName;
        var privateKey = Path.Combine(shared, "id_ed25519");
        var preferences = Path.Combine(account, "clipboard-settings.json");
        File.WriteAllText(privateKey, "user file");
        File.WriteAllText(preferences, "30");
        foreach (var directory in new[] { account, shared, other }) new WorkspaceStore(directory).Save(new Workspace());
        check(!AccountDataCleanup.Clear(shared), "never operate on a workspace path as an account root");
        try
        {
            if (SshCredentialStore.Supported) LocalDataProtection.Configure(shared, "enable");
            check(AccountDataCleanup.Clear(account), "clear personal and shared caches for this account");
            check(!File.Exists(Path.Combine(account, "workspace.json")) && !File.Exists(preferences)
                && !File.Exists(Path.Combine(shared, "workspace.json")) && !File.Exists(Path.Combine(shared, "local-protection.json")),
                "remove managed files and encryption markers");
            check(File.ReadAllText(privateKey) == "user file" && File.Exists(Path.Combine(other, "workspace.json")),
                "preserve user files and other accounts");
        }
        finally { LocalDataProtection.RemoveKeys(shared); }
    }
}
