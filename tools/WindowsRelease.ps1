# Shared by the Windows installer builder and the release job. No network or signing on import.
function Get-TermLumeRelease([string]$Tag, [string]$ExpectedVersion) {
    if ($Tag -cnotmatch '\Av(?<base>(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))(?<suffix>-(?:beta|rc)\.[1-9][0-9]{0,8})?\z' -or
        $Matches.base -cne $ExpectedVersion) {
        throw "Expected v$ExpectedVersion, optionally followed by -beta.N or -rc.N."
    }
    [pscustomobject]@{
        Tag = $Tag
        Version = $Tag.Substring(1)
        Prerelease = [bool]$Matches.suffix
        Installer = "TermLume-$($Tag.Substring(1))-win-x64-Setup.exe"
    }
}

function Get-TermLumeSignerHash([Security.Cryptography.X509Certificates.X509Certificate2]$Certificate) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($Certificate.RawData)).Replace('-', '') }
    finally { $sha.Dispose() }
}

function Get-TermLumeSigningIdentity([string]$Pin) {
    if ($Pin -notmatch '\A[0-9a-fA-F]{64}\z') { throw 'A complete SHA256 signing certificate fingerprint is required.' }
    $identities = @(Get-ChildItem -Path Cert:\CurrentUser\My -CodeSigningCert | Where-Object {
        $_.HasPrivateKey -and $_.NotBefore -le (Get-Date) -and $_.NotAfter -gt (Get-Date) -and
        (Get-TermLumeSignerHash $_) -eq $Pin
    })
    if ($identities.Count -ne 1) { throw 'Expected one matching, unexpired code signing certificate with a private key in CurrentUser\My.' }
    return $identities[0]
}

function Assert-TermLumeSignature([string]$Path, [string]$Pin) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or
        -not $signature.TimeStamperCertificate -or (Get-TermLumeSignerHash $signature.SignerCertificate) -ne $Pin) {
        throw "Expected a valid, timestamped Authenticode signature matching the configured certificate on $Path."
    }
}

function Assert-TermLumeReleaseFiles([string]$Directory, $Release, [string]$Pin) {
    $installer = Join-Path $Directory $Release.Installer
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($installer)
    # Inno pads both strings in the Windows version resource with trailing spaces.
    if (([string]$info.ProductName).TrimEnd(' ') -cne 'TermLume' -or ([string]$info.ProductVersion).TrimEnd(' ') -cne $Release.Version) {
        throw 'Installer product metadata differs from release tag.'
    }
    Assert-TermLumeSignature $installer $Pin
    $hash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
    if ([IO.File]::ReadAllText("$installer.sha256") -cne "$hash  $($Release.Installer)`n") {
        throw 'Installer checksum or expected file name does not match.'
    }
}

# Keep the draft private while uploading. Only the protected release job supplies the token.
function Publish-TermLumeDraft($Release, [string]$Directory, [string]$Notes, [string]$Commit, [scriptblock]$Request) {
    $tag = $Release.Tag
    $api = 'https://api.github.com/repos/JasonZcl/TermLume'
    $upload = 'https://uploads.github.com/repos/JasonZcl/TermLume/releases'
    function Assert-TermLumeTag {
        $resolved = & $Request @{ Uri = "$api/commits/$tag" }
        if ($resolved.sha -cne $Commit) { throw 'The release tag no longer points to the tested commit.' }
    }

    Assert-TermLumeTag
    $existing = & $Request @{ Uri = "$api/releases?per_page=100" }
    if ($existing.tag_name -ccontains $tag) { throw 'A release or draft already exists for this tag. Review it on GitHub.' }
    $body = @{
        tag_name = $tag
        target_commitish = $Commit
        name = "TermLume $tag"
        body = $Notes
        draft = $true
        prerelease = $Release.Prerelease
    } | ConvertTo-Json -Compress
    $json = 'application/json; charset=utf-8'
    $draft = & $Request @{ Method = 'Post'; Uri = "$api/releases"; ContentType = $json; Body = $body }
    $id = [long]$draft.id
    if ($id -le 0 -or $draft.draft -ne $true -or $draft.tag_name -cne $tag) { throw 'Expected a new draft release.' }
    Write-Host "Uploading verified attachments to draft $id. A failed upload leaves a draft for review."
    $files = @($Release.Installer, "$($Release.Installer).sha256")
    foreach ($name in $files) {
        $path = Join-Path $Directory $name
        $result = & $Request @{ Method = 'Post'; Uri = "$upload/$id/assets?name=$name"; ContentType = 'application/octet-stream'; InFile = $path }
        if ($result.state -cne 'uploaded' -or $result.name -cne $name) { throw "Incomplete upload of $name." }
    }

    # Re-read the draft from GitHub. No public release until both SHA-256 digests match.
    $ready = & $Request @{ Uri = "$api/releases/$id" }
    if ($ready.draft -ne $true -or $ready.tag_name -cne $tag -or $ready.prerelease -ne $Release.Prerelease -or
        $ready.assets.Count -ne $files.Count) { throw 'Draft or attachment count changed during upload.' }
    foreach ($name in $files) {
        $path = Join-Path $Directory $name
        $asset = @($ready.assets | Where-Object name -CEQ $name)
        $digest = 'sha256:' + (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($asset.Count -ne 1 -or $asset[0].state -cne 'uploaded' -or $asset[0].size -ne (Get-Item -LiteralPath $path).Length -or
            $asset[0].digest -cne $digest) { throw "Remote verification failed for $name." }
    }
    Assert-TermLumeTag
    $body = @{ draft = $false; prerelease = $Release.Prerelease } | ConvertTo-Json -Compress
    $published = & $Request @{ Method = 'Patch'; Uri = "$api/releases/$id"; ContentType = $json; Body = $body }
    if ($published.draft -ne $false -or $published.tag_name -cne $tag -or $published.prerelease -ne $Release.Prerelease) {
        throw 'Release status could not be confirmed. Check GitHub before retrying.'
    }
    Write-Host "Published https://github.com/JasonZcl/TermLume/releases/tag/$tag"
}
