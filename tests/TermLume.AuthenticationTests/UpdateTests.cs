using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using TermLume.Shared.Services;

internal static class UpdateTests
{
    public static async Task RunAsync(string root, Action<bool, string> check)
    {
        const string windows = "TermLume-0.10.0-win-x64-Setup.exe";
        static object Release(string tag, string file, bool draft = false, bool prerelease = false,
            string state = "uploaded", long size = 1024) => new
        {
            tag_name = tag, draft, prerelease,
            body = "<img src=x onerror=alert(1)>", html_url = "https://example.invalid/ignored",
            assets = new[] { new { name = file, state, size, browser_download_url = "https://example.invalid/untrusted" } }
        };
        var handler = new FeedHandler
        {
            Releases =
            [
                Release("v0.9.99", "TermLume-0.9.99-win-x64-Setup.exe"),
                Release("v0.10.0", windows),
                Release("v0.15.0", "TermLume-0.15.0-win-x64-Setup.exe", draft: true),
                Release("0.16.0", "TermLume-0.16.0-win-x64-Setup.exe", prerelease: true),
                Release("v0.17.0", "TermLume-0.17.0-win-x64-Setup.exe.sha256"),
                Release("v0.18.0", "TermLume-0.18.0-win-x64-Setup.exe", state: "starter"),
                Release("v0.19.0", "TermLume-0.19.0-win-x64-Setup.exe", size: 0),
                Release("0.20.0", "TermLume-0.20.0-macOS-arm64.dmg"),
                Release("0.21.0", "TermLume-0.21.0-macOS-x64.zip")
            ]
        };
        using var client = new HttpClient(handler);
        var clock = new UpdateClock();
        DesktopUpdates Create(string platform = "win-x64", string version = "0.9.3") =>
            new(root, Version.Parse(version), platform, client, clock);
        var updates = Create();
        var result = await updates.CheckAsync(false, default);
        check(result is { Checked: true, Status: "available", Available: { Tag: "v0.10.0", Version: "0.10.0", Asset: windows } },
            "Only a stable and uploaded installer for this platform is offered, 0.10 is newer than 0.9");
        check(handler.OfficialOnly && !JsonSerializer.Serialize(result).Contains("example.invalid"),
            "Update checks use only the public feed, with no credentials or external download links");
        check(!new[] { null, "v0.10.0-rc.1", "1.00.0", "v1.1", "1.2.3.4", "1.2.3/", "v1.2.3%2f", "1.2.3\n",
            "https://example.invalid" }.Any(DesktopUpdates.IsReleaseTag), "Release tags cannot contain alternate URLs or suffixes");
        try { updates.RequireRelease("1.2.3"); throw new Exception("Unseen version accepted"); }
        catch (InvalidOperationException) { check(true, "The client cannot choose a release not returned by the check"); }
        updates.Skip("0.10.0");
        updates = Create();
        check(await updates.CheckAsync(false, default) is { Checked: false, SkippedVersion: "0.10.0" } && handler.Count == 1,
            "Restarts preserve the skipped version and the daily throttle");
        check((await updates.CheckAsync(true, default)).Available?.Version == "0.10.0" && handler.Count == 2,
            "Manual checks can still show a skipped version");
        updates.SetAutomatic(false);
        clock.AdvanceDays(2);
        updates = Create();
        check(await updates.CheckAsync(false, default) is { Automatic: false, Checked: false } && handler.Count == 2,
            "A disabled automatic check stays offline after restarting");
        check((await updates.CheckAsync(true, default)).Checked && handler.Count == 3,
            "Users can check manually when automatic checks are off");
        updates.SetAutomatic(true);
        check(await Create(version: "0.10.0").CheckAsync(true, default) is
            { Status: "missing", UnavailableVersion: "0.21.0", Available: null },
            "Newer releases for other platforms do not imply that Windows is up to date");
        check(await Create(version: "1.0.0").CheckAsync(true, default) is
            { Status: "current", UnavailableVersion: null, Available: null }, "Downgrades are never offered");
        check((await Create("macOS-arm64").CheckAsync(true, default)).Available?.Version == "0.20.0" &&
            (await Create("macOS-x64").CheckAsync(true, default)).Available?.Version == "0.21.0",
            "macOS releases select matching DMG or ZIP assets for the running architecture");
        var installed = Release("v0.15.0", "TermLume-0.15.0-win-x64-Setup.exe");
        var emptyRelease = new { tag_name = "v0.16.0", draft = false, prerelease = false, assets = Array.Empty<object>() };
        var desktop = Create(version: "0.15.0");
        handler.Releases = [installed, Release("v1.0.0", windows, draft: true), Release("v2.0.0", windows, prerelease: true)];
        check(await desktop.CheckAsync(true, default) is { Status: "current", UnavailableVersion: null, Available: null },
            "Drafts and prereleases do not change current status");
        handler.Releases = [emptyRelease, installed];
        check(await desktop.CheckAsync(true, default) is { Status: "missing", UnavailableVersion: "0.16.0", Available: null },
            "A public v0.16.0 release with no assets is not mistaken for v0.15.0 being current");
        try { desktop.RequireRelease("0.16.0"); throw new Exception("Empty release was downloadable"); }
        catch (InvalidOperationException) { check(true, "An empty release has no download action"); }
        handler.Status = HttpStatusCode.ServiceUnavailable;
        check(await desktop.CheckAsync(true, default) is { Status: "failed", UnavailableVersion: null, Available: null },
            "Failed checks clear the previous unavailable version");
        handler.Status = HttpStatusCode.OK;
        handler.Releases = [installed, Release("v0.16.0", "TermLume-0.16.0-win-x64-Setup.exe.sha256")];
        check(await desktop.CheckAsync(true, default) is { Status: "missing", UnavailableVersion: "0.16.0", Available: null },
            "Uploading only the checksum cannot make a release downloadable");
        handler.Releases = [installed, Release("v0.16.0", "TermLume-0.16.0-win-x64-Setup.exe")];
        check(await desktop.CheckAsync(true, default) is { Status: "available", UnavailableVersion: null, Available.Version: "0.16.0" },
            "A manual recheck immediately offers the installer once it has been uploaded");
        handler.Status = HttpStatusCode.ServiceUnavailable;
        clock.AdvanceDays(1);
        var count = handler.Count;
        check(await updates.CheckAsync(false, default) is { Status: "failed", Available: null } &&
            !(await Create().CheckAsync(false, default)).Checked && handler.Count == count + 1,
            "Failed background checks do not repeat on restart");
        handler.Status = HttpStatusCode.OK;
        clock.AdvanceDays(2);
        using (var switching = new CancellationTokenSource())
        {
            handler.OnRequest = switching.Cancel;
            try { await updates.CheckAsync(false, switching.Token); throw new Exception("Expected a cancelled check"); }
            catch (OperationCanceledException) when (switching.IsCancellationRequested) { }
            handler.OnRequest = null;
            check((await Create().CheckAsync(false, default)).Checked,
                "An update request cancelled by a workspace switch can retry in the next workspace");
        }
        // 旧稳定版只应收到正式渠道的完整安装包，升级后不能回退到 0.x 或同版本 RC。
        const string firstStable = "TermLume-1.0.0-win-x64-Setup.exe";
        handler.Releases = [
            Release("v1.0.0-rc.1", "TermLume-1.0.0-rc.1-win-x64-Setup.exe", prerelease: true),
            Release("v1.0.0", firstStable),
            Release("v0.18.0", "TermLume-0.18.0-win-x64-Setup.exe")
        ];
        check(await Create(version: "0.18.0").CheckAsync(true, default) is
              { Status: "available", Available: { Version: "1.0.0", Asset: firstStable } },
              "0.18.0 can discover the stable 1.0.0 Windows installer");
        check(await Create(version: "1.0.0").CheckAsync(true, default) is
              { Status: "current", Available: null },
              "1.0.0 never offers the previous major version or an earlier preview");
        handler.Releases = [];
        check((await updates.CheckAsync(true, default)).Status == "missing", "An empty release feed does not claim the app is current");
        File.WriteAllText(Path.Combine(root, "desktop-updates.json"), "not JSON");
        count = handler.Count;
        check(!(await Create().CheckAsync(false, default)).Automatic && handler.Count == count,
            "Damaged device settings cannot silently re-enable automatic checks");
    }

    private sealed class UpdateClock : TimeProvider
    {
        private DateTimeOffset now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => now;
        public void AdvanceDays(int days) => now = now.AddDays(days);
    }

    private sealed class FeedHandler : HttpMessageHandler
    {
        public object[] Releases { get; set; } = [];
        public HttpStatusCode Status { get; set; } = HttpStatusCode.OK;
        public int Count { get; private set; }
        public Action? OnRequest { get; set; }
        public bool OfficialOnly { get; private set; } = true;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Count++;
            OnRequest?.Invoke();
            cancellationToken.ThrowIfCancellationRequested();
            OfficialOnly &= request.Method == HttpMethod.Get && request.Content is null &&
                request.RequestUri?.AbsoluteUri == "https://api.github.com/repos/JasonZcl/TermLume/releases?per_page=100" &&
                !request.Headers.Any(header => header.Key is not ("Accept" or "User-Agent"));
            return Task.FromResult(new HttpResponseMessage(Status) { Content = JsonContent.Create(Releases) });
        }
    }
}
