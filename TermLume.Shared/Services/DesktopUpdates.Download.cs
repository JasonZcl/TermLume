namespace TermLume.Shared.Services;

public sealed partial class DesktopUpdates
{
    private CancellationTokenSource? download;
    private VerifiedUpdate? verified;
    private string? downloadResult;
    internal TimeSpan DownloadTimeout { get; init; } = TimeSpan.FromMinutes(8);

    private string Delivery => available is null || platform != "win-x64" ? "browser" :
        !Packages.Enabled ? "unsigned" : !available.HasChecksum || available.Size > UpdatePackageDownloader.MaxBytes ? "checksum" :
        download is not null ? "busy" : verified is not null ? "ready" : downloadResult ?? "download";

    private void ResetDownload()
    {
        verified = null;
        downloadResult = null;
    }

    public void CancelDownload() => download?.Cancel();

    internal async Task<UpdateStatus> DownloadAsync(string? version, IProgress<long> progress, CancellationToken token)
    {
        var release = RequireRelease(version);
        if (checking || Delivery is not ("download" or "failed" or "invalid" or "cancelled"))
            throw new InvalidOperationException("请重新检查更新。");
        using var user = new CancellationTokenSource();
        using var active = CancellationTokenSource.CreateLinkedTokenSource(user.Token, token);
        active.CancelAfter(DownloadTimeout);
        download = user;
        ResetDownload();
        try
        {
            var package = await Packages.FetchAsync(release, progress, active.Token);
            active.Token.ThrowIfCancellationRequested();
            verified = package;
        }
        catch (InvalidDataException) { downloadResult = "invalid"; }
        catch (OperationCanceledException) when (user.IsCancellationRequested)
        { downloadResult = "cancelled"; }
        catch (Exception error) when (error is HttpRequestException or IOException or UnauthorizedAccessException or OperationCanceledException)
        { downloadResult = "failed"; }
        finally { download = null; }
        token.ThrowIfCancellationRequested();
        return Snapshot();
    }

    internal async Task<UpdateStatus> InstallAsync(string? version, Func<VerifiedUpdate, Task> launch, CancellationToken token)
    {
        if (checking || Delivery != "ready" || verified is not { } package || RequireRelease(version).Version != package.Version)
            throw new InvalidOperationException("请重新检查更新。");
        FileStream held;
        try { held = await Packages.LockVerifiedAsync(package, token); }
        catch (Exception error) when (error is InvalidDataException or UnauthorizedAccessException or IOException)
        {
            verified = null;
            downloadResult = "invalid";
            return Snapshot();
        }
        await using (held)
        {
            token.ThrowIfCancellationRequested();
            if (verified != package || checking || available?.Version != version)
                throw new InvalidOperationException("请重新检查更新。");
            await launch(package);
        }
        return Snapshot();
    }
}
