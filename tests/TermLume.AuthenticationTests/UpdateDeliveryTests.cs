using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using TermLume.Shared.Services;

internal static class UpdateDeliveryTests
{
    private const string VersionNumber = "0.18.0";
    private const string Installer = "TermLume-0.18.0-win-x64-Setup.exe";

    public static async Task RunAsync(string root, Action<bool, string> check)
    {
        var handler = new TestAssets();
        using var client = new HttpClient(handler);
        bool trust = true;
        DesktopUpdates Create(bool enabled = true, int timeoutMs = 30000) => new(root, Version.Parse("0.17.0"), "win-x64", client, TimeProvider.System)
        {
            DownloadTimeout = TimeSpan.FromMilliseconds(timeoutMs),
            Packages = new UpdatePackageDownloader(root, client) { Enabled = enabled, VerifySignature = path => trust && File.Exists(path) }
        };
        var progress = new SampleProgress();
        static object Release(string version, bool preview, bool checksum = true)
        {
            var name = $"TermLume-{version}-win-x64-Setup.exe";
            return new
            {
                tag_name = "v" + version, prerelease = preview, draft = false,
                assets = new object[] {
                    new { name, state = "uploaded", size = TestAssets.Content.Length, browser_download_url = "https://example.invalid/bad" },
                    new { name = name + ".sha256", state = checksum ? "uploaded" : "starter", size = 100 }
                }
            };
        }
        handler.Feed = [Release("0.19.0-rc.2", true), Release("0.19.0-beta.20", true), Release(VersionNumber, false),
            Release("0.19.0-rc.10", true), Release("0.20.0-rc.1", false), Release("0.21.0-beta.01", true)];
        var updates = Create();
        check(await updates.CheckAsync(true, default) is { Channel: "stable", Delivery: "download", Available.Version: VersionNumber },
            "Stable channel ignores previews, malformed tags and conflicting release flags");
        check(updates.SetChannel("preview") is { Status: "idle", Available: null }, "Changing channels clears stale downloads");
        updates = Create();
        check(await updates.CheckAsync(false, default) is { Channel: "preview", Available.Version: "0.19.0-rc.10" },
            "Preview choice survives restart and orders beta, RC and numeric build numbers");
        handler.Feed = [Release("0.19.0-rc.11", true), Release("0.19.0", false)];
        check((await updates.CheckAsync(true, default)).Available?.Version == "0.19.0", "Stable release supersedes same-core previews");
        check(UpdateVersion.ParseTag("0.17.0-rc.2")!.CompareTo(UpdateVersion.ParseTag("0.17.0-beta.9")) > 0 &&
            UpdateVersion.ParseTag("0.17.0-rc.2")!.CompareTo(UpdateVersion.ParseTag("0.17.0")) < 0 &&
            new[] { "v0.20.0-rc.0", "v0.20.0-rc.01", "v0.20.0-rc.1/", "0.20.0-beta.2\n", "v0.20.0-rc.1000000000" }
                .All(tag => !DesktopUpdates.IsUpdateTag(tag)), "Only canonical preview tags can enter GitHub paths");
        updates.SetChannel("stable");
        handler.Feed = [Release(VersionNumber, false, false)];
        check((await updates.CheckAsync(true, default)).Delivery == "checksum", "A missing checksum leaves only a manual update");
        handler.Feed = [Release(VersionNumber, false)];
        var manual = Create(false);
        check((await manual.CheckAsync(true, default)).Delivery == "unsigned", "No in-app installation without a pinned publisher");
        try { await manual.DownloadAsync(VersionNumber, progress, default); throw new Exception("Missing publisher accepted"); }
        catch (InvalidOperationException) { check(handler.Downloads == 0, "Unsigned builds reject even a direct bridge download request"); }
        await updates.CheckAsync(true, default);
        var target = UpdatePackageTrust.InstallerPath(root, VersionNumber);
        handler.Mode = "offline";
        check((await updates.DownloadAsync(VersionNumber, progress, default)).Delivery == "failed", "Network errors offer retry");
        handler.Mode = "timeout";
        var impatient = Create(timeoutMs: 40);
        await impatient.CheckAsync(true, default);
        check((await impatient.DownloadAsync(VersionNumber, progress, default)).Delivery == "failed",
            "Timed out downloads offer retry instead of claiming the user cancelled");
        foreach (var mode in new[] { "bad-hash", "wrong-name", "long-checksum", "wrong-size", "wrong-body" })
        {
            handler.Mode = mode;
            check((await updates.DownloadAsync(VersionNumber, progress, default)).Delivery == "invalid" &&
                !File.Exists(target), "Blocked invalid update response: " + mode);
        }
        handler.Mode = "redirect";
        check((await updates.DownloadAsync(VersionNumber, progress, default)).Delivery == "failed" && handler.Official,
            "Off-domain redirects cannot receive requests");
        handler.Mode = "cancel";
        handler.OnDownload = updates.CancelDownload;
        check((await updates.DownloadAsync(VersionNumber, progress, default)).Delivery == "cancelled" &&
            !Directory.EnumerateFileSystemEntries(Path.GetDirectoryName(target)!).Any(), "User cancellation removes partial downloads");
        handler.Mode = "ok";
        trust = false;
        check((await updates.DownloadAsync(VersionNumber, progress, default)).Delivery == "invalid" && !File.Exists(target),
            "A matching SHA256 cannot bypass the publisher check");
        trust = true;
        progress.Samples.Clear();
        check((await updates.DownloadAsync(VersionNumber, progress, default)).Delivery == "ready" && handler.Official &&
            progress.Samples.Count >= 2 && progress.Samples.Last() == TestAssets.Content.Length && File.Exists(target),
            "Retry streams the verified installer with progress and no account credentials");
        bool started = false;
        Task Launch(VerifiedUpdate package)
        {
            started = true;
            check(package.Path == target && package.Version == VersionNumber, "Only native verified metadata reaches the installer");
            return Task.CompletedTask;
        }
        await File.WriteAllTextAsync(target, "changed");
        check((await updates.InstallAsync(VersionNumber, Launch, default)).Delivery == "invalid" && !started,
            "Modification after verification blocks installation");
        await updates.DownloadAsync(VersionNumber, progress, default);
        trust = false;
        check((await updates.InstallAsync(VersionNumber, Launch, default)).Delivery == "invalid" && !started,
            "The publisher is checked again before handoff");
        trust = true;
        await updates.DownloadAsync(VersionNumber, progress, default);
        await updates.InstallAsync(VersionNumber, Launch, default);
        check(started && updates.SetChannel("preview").Available is null, "The handoff requires explicit installation and channel changes invalidate it");
        var reopened = Create();
        await reopened.CheckAsync(true, default);
        var requests = handler.Downloads;
        check((await reopened.DownloadAsync(VersionNumber, progress, default)).Delivery == "ready" &&
            handler.Downloads == requests + 1, "Reopening checks a fresh digest and the cached package before reusing it");
        if (OperatingSystem.IsWindows())
            check(!UpdatePackageTrust.VerifyPublisher(target, new string('0', 64)), "WinVerifyTrust rejects unsigned fixture bytes");
        var unrelated = Path.Combine(Path.GetDirectoryName(target)!, "user-file.txt");
        File.WriteAllText(unrelated, "preserve");
        reopened.Packages.RemoveInstalledPackages(UpdateVersion.ParseTag("0.17.0")!);
        check(File.Exists(target), "Cleanup preserves newer cached updates");
        trust = false;
        reopened.Packages.RemoveInstalledPackages(UpdateVersion.ParseTag(VersionNumber)!);
        check(File.Exists(target), "Cleanup leaves files not signed by this publisher untouched");
        trust = true;
        reopened.Packages.RemoveInstalledPackages(UpdateVersion.ParseTag(VersionNumber)!);
        check(!File.Exists(target) && File.Exists(unrelated), "Cleanup removes only verified installed packages");
    }

    private sealed class SampleProgress : IProgress<long>
    {
        public List<long> Samples { get; } = [];
        public void Report(long value) => Samples.Add(value);
    }

    private sealed class TestAssets : HttpMessageHandler
    {
        internal static readonly byte[] Content = new byte[160000];
        internal object[] Feed = [];
        internal string Mode = "ok";
        internal Action? OnDownload;
        internal bool Official = true;
        internal int Downloads;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var uri = request.RequestUri!;
            Official &= request.Method == HttpMethod.Get && request.Content is null &&
                !request.Headers.Any(header => header.Key is not ("Accept" or "User-Agent"));
            if (uri.Host == "api.github.com") return Reply(JsonContent.Create(Feed));
            var url = "https://github.com/JasonZcl/TermLume/releases/download/v" + VersionNumber + "/" + Installer;
            Downloads++;
            if (Mode == "offline") throw new HttpRequestException();
            if (Mode == "timeout") return WaitForTimeoutAsync(token);
            if (uri.AbsoluteUri == url + ".sha256")
            {
                var hash = Mode == "bad-hash" ? new string('0', 64) : Convert.ToHexString(SHA256.HashData(Content));
                var file = Mode == "wrong-name" ? "other.exe" : Installer;
                return Reply(new StringContent(Mode == "long-checksum" ? new string('0', 2048) : hash + "  " + file + "\r\n"));
            }
            if (uri.AbsoluteUri == url)
            {
                var redirect = new HttpResponseMessage(HttpStatusCode.Found);
                redirect.Headers.Location = new Uri(Mode == "redirect" ? "https://example.invalid/bad" : "https://release-assets.githubusercontent.com/fixture");
                return Task.FromResult(redirect);
            }
            Official &= uri.AbsoluteUri == "https://release-assets.githubusercontent.com/fixture";
            if (Mode == "cancel") { OnDownload?.Invoke(); token.ThrowIfCancellationRequested(); }
            var bytes = Content.ToArray();
            if (Mode == "wrong-body") bytes[10] = 1;
            return Reply(new ByteArrayContent(Mode == "wrong-size" ? bytes[..100] : bytes));
        }
        private static Task<HttpResponseMessage> Reply(HttpContent content) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = content });
        private static async Task<HttpResponseMessage> WaitForTimeoutAsync(CancellationToken token)
        {
            await Task.Delay(TimeSpan.FromSeconds(2), token);
            throw new Exception("Updater timeout did not cancel the request");
        }
    }
}
