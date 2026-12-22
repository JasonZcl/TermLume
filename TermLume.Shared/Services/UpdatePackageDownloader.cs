using System.Net;
using System.Security.Cryptography;
using System.Text;

namespace TermLume.Shared.Services;

internal sealed record VerifiedUpdate(string Path, string Version, string Sha256);
internal sealed class UpdatePackageDownloader(string directory, HttpClient client)
{
    internal const long MaxBytes = 512L * 1024 * 1024;
    internal bool Enabled { get; init; } = UpdatePackageTrust.Enabled;
    internal Func<string, bool> VerifySignature { get; init; } = UpdatePackageTrust.Verify;

    // 固定仓库、标签、资产名。只跟随 GitHub 的 HTTPS 附件跳转，不使用 JSON 内的下载地址或共享身份凭据。
    private async Task<HttpResponseMessage> OpenAsync(string tag, string asset, CancellationToken token)
    {
        var url = new Uri($"https://github.com/JasonZcl/TermLume/releases/download/{tag}/{asset}");
        for (var hop = 0; hop < 4; hop++)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, url);
            request.Headers.UserAgent.ParseAdd("TermLume-Desktop");
            var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token).ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.OK) return response;
            using (response)
            {
                if (response.StatusCode is not (HttpStatusCode.Redirect or HttpStatusCode.MovedPermanently or HttpStatusCode.SeeOther
                    or HttpStatusCode.TemporaryRedirect or HttpStatusCode.PermanentRedirect) ||
                    response.Headers.Location is not { IsAbsoluteUri: true, Scheme: "https", IsDefaultPort: true, UserInfo: "", Fragment: "" } next ||
                    next.IdnHost is not ("release-assets.githubusercontent.com" or "objects.githubusercontent.com" or "github-releases.githubusercontent.com"))
                    throw new HttpRequestException();
                url = next;
            }
        }
        throw new HttpRequestException();
    }

    private async Task<string> ChecksumAsync(DesktopRelease release, CancellationToken token)
    {
        using var response = await OpenAsync(release.Tag, release.Asset + ".sha256", token).ConfigureAwait(false);
        if (response.Content.Headers.ContentLength > 1024) throw new InvalidDataException();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(20));
        await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token).ConfigureAwait(false);
        var buffer = new byte[1025];
        var length = await stream.ReadAtLeastAsync(buffer, buffer.Length, false, timeout.Token).ConfigureAwait(false);
        if (length is < 64 or > 1024) throw new InvalidDataException();
        var text = Encoding.ASCII.GetString(buffer, 0, length).TrimEnd('\r', '\n');
        if (text.Length < 64 || !text[..64].All(Uri.IsHexDigit) ||
            (text.Length > 64 && text[64..] != "  " + release.Asset && text[64..] != " *" + release.Asset))
            throw new InvalidDataException();
        return text[..64].ToUpperInvariant();
    }

    internal async Task<VerifiedUpdate> FetchAsync(DesktopRelease release, IProgress<long> progress, CancellationToken token)
    {
        if (!Enabled || !release.HasChecksum || release.Size is <= 0 or > MaxBytes ||
            UpdateVersion.ParseTag(release.Tag)?.ToString() != release.Version) throw new InvalidDataException();
        var target = UpdatePackageTrust.InstallerPath(directory, release.Version);
        if (release.Asset != Path.GetFileName(target)) throw new InvalidDataException();
        var expected = await ChecksumAsync(release, token).ConfigureAwait(false);
        var cache = Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        if (cache.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw new InvalidDataException();
        // 上次安装前退出或取消确认后，仍需重取摘要，复用前再次验证文件和签名。
        if (File.Exists(target) && File.GetAttributes(target).HasFlag(FileAttributes.ReparsePoint))
            throw new InvalidDataException();
        var package = new VerifiedUpdate(target, release.Version, expected);
        if (File.Exists(target) && new FileInfo(target).Length == release.Size)
        {
            try
            {
                await using var held = await LockVerifiedAsync(package, token).ConfigureAwait(false);
                progress.Report(release.Size);
                return package;
            }
            catch (InvalidDataException) { /* 旧副本已变化，重新下载并独立验证。 */ }
        }
        var staging = cache.CreateSubdirectory(".partial-" + Guid.NewGuid().ToString("N"));
        var path = Path.Combine(staging.FullName, release.Asset);
        try
        {
            using var response = await OpenAsync(release.Tag, release.Asset, token).ConfigureAwait(false);
            if (response.Content.Headers.ContentLength is { } size && size != release.Size) throw new InvalidDataException();
            await using var source = await response.Content.ReadAsStreamAsync(token).ConfigureAwait(false);
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            await using (var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536, true))
            {
                var buffer = new byte[81920];
                long received = 0, lastPercent = -1;
                while (true)
                {
                    timeout.CancelAfter(TimeSpan.FromSeconds(30));
                    var count = await source.ReadAsync(buffer, timeout.Token).ConfigureAwait(false);
                    if (count == 0) break;
                    received += count;
                    if (received > release.Size) throw new InvalidDataException();
                    hash.AppendData(buffer, 0, count);
                    await output.WriteAsync(buffer.AsMemory(0, count), timeout.Token).ConfigureAwait(false);
                    var percent = received * 100 / release.Size;
                    if (percent != lastPercent) { progress.Report(received); lastPercent = percent; }
                }
                if (received != release.Size || Convert.ToHexString(hash.GetHashAndReset()) != expected) throw new InvalidDataException();
            }
            await using (var held = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                if (!await Task.Run(() => VerifySignature(path), token).ConfigureAwait(false)) throw new InvalidDataException();
            }
            token.ThrowIfCancellationRequested();
            File.Move(path, target, true);
            return package;
        }
        finally
        {
            try { File.Delete(path); staging.Delete(); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        }
    }

    internal void RemoveInstalledPackages(UpdateVersion current)
    {
        if (!Enabled) return;
        const string prefix = "TermLume-", suffix = "-win-x64-Setup.exe";
        var cache = new DirectoryInfo(Path.Combine(directory, "updates"));
        try
        {
            if (!cache.Exists || cache.Attributes.HasFlag(FileAttributes.ReparsePoint)) return;
            // 缓存目录也是用户可写目录。只移除已安装版本及更早版本的、同发布者的有效安装包。
            foreach (var file in cache.EnumerateFiles(prefix + "*" + suffix))
            {
                if (!file.Name.StartsWith(prefix, StringComparison.Ordinal) || !file.Name.EndsWith(suffix, StringComparison.Ordinal) ||
                    file.Name.Length <= prefix.Length + suffix.Length || file.Attributes.HasFlag(FileAttributes.ReparsePoint)) continue;
                var name = file.Name[prefix.Length..^suffix.Length];
                if (UpdateVersion.ParseTag(name) is not { } version || version.ToString() != name || version.CompareTo(current) > 0) continue;
                if (VerifySignature(file.FullName)) file.Delete();
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    // 校验与交接期间始终持有只读文件句柄，防止下载后被替换。
    internal async Task<FileStream> LockVerifiedAsync(VerifiedUpdate update, CancellationToken token)
    {
        var held = new FileStream(update.Path, FileMode.Open, FileAccess.Read, FileShare.Read, 65536, true);
        try
        {
            if (held.Length is <= 0 or > MaxBytes ||
                Convert.ToHexString(await SHA256.HashDataAsync(held, token).ConfigureAwait(false)) != update.Sha256 ||
                !await Task.Run(() => VerifySignature(update.Path), token).ConfigureAwait(false)) throw new InvalidDataException();
            token.ThrowIfCancellationRequested();
            return held;
        }
        catch { await held.DisposeAsync(); throw; }
    }
}
