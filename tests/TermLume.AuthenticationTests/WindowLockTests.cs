using System.Text;
using TermLume.Shared.Services;

internal static class WindowLockTests
{
    public static void Run(string root, Action<bool, string> check)
    {
        const string passphrase = "Local UI lock test 123";
        var code = WorkspaceLockPolicy.GenerateRecoveryCode();
        var first = WorkspaceLockPolicy.Create(passphrase, code, 5, false);
        var other = WorkspaceLockPolicy.Create(passphrase, code, 5, false);
        check(!first.AsSpan().SequenceEqual(other), "Application lock password verifiers are independently salted");
        check(first.AsSpan().IndexOf(Encoding.UTF8.GetBytes(passphrase)) < 0 &&
              first.AsSpan().IndexOf(Encoding.UTF8.GetBytes(code)) < 0, "No application password or recovery code is persisted in clear text");
        var policy = new WorkspaceLockPolicy(first);
        check(policy.Verify(passphrase) && !policy.Verify(passphrase + "!"), "Only a matching application password unlocks the device policy");
        check(policy.Verify(code.ToLowerInvariant().Replace("-", "")) &&
              !policy.Verify(WorkspaceLockPolicy.GenerateRecoveryCode()), "Recovery accepts only this device code");
        check(policy.Minutes == 5 && !policy.Hello, "Hello starts disabled until explicitly verified");
        foreach (var damaged in new byte[][] { [], first[..^1], [2, .. first[1..]], [1, 0, .. first[2..]], [1, 5, 2, .. first[3..]] })
        {
            try { _ = new WorkspaceLockPolicy(damaged); throw new InvalidOperationException("Unexpected application lock policy"); }
            catch (InvalidDataException) { check(true, "A malformed lock credential cannot disable startup protection"); }
        }
        foreach (var invalid in new[] { ("weak", 5), (passphrase, 0), (passphrase, 999), (new string(' ', 8), 10) })
        {
            try { WorkspaceLockPolicy.Create(invalid.Item1, code, invalid.Item2, false); throw new InvalidOperationException("Invalid password or delay"); }
            catch (InvalidDataException) { check(true, "Application lock validates password length and timeout"); }
        }
        if (!OperatingSystem.IsWindows()) return;
        // Unique test scope. Never read or change the lock of the installed application.
        var store = new WorkspaceLockStore(root);
        try
        {
            check(store.Load() is null, "A fresh local profile does not silently enable a device lock");
            store.Save(passphrase, code, 10, false);
            check(new WorkspaceLockStore(root).Load() is { Minutes: 10 } loaded && loaded.Verify(passphrase),
                "Application lock survives closing and reopening its test profile");
            check(new WorkspaceLockStore(Path.Combine(root, "another")).Load() is null, "Application lock is scoped to the local installation data path");
            var updated = store.Save("New test passphrase", WorkspaceLockPolicy.GenerateRecoveryCode(), 15, false);
            check(!updated.Verify(code) && !updated.Verify(passphrase), "Saving new lock credentials invalidates the prior recovery code and password");
        }
        finally { store.Remove(); }
        check(store.Load() is null, "Removing the application lock clears the isolated test credential");
    }
}
