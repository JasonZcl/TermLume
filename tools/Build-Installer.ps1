[CmdletBinding()]
param(
    [string]$IsccPath,
    [string]$BuildDirectory,
    [ValidateNotNullOrEmpty()][string]$ReleaseTag,
    [ValidatePattern('\A[0-9a-fA-F]{64}\z')][string]$SignerSha256
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'WindowsRelease.ps1')
$repository = Split-Path -Parent $PSScriptRoot
$projectPath = Join-Path $repository 'TermLume.Windows\TermLume.Windows.csproj'
$project = [xml](Get-Content -LiteralPath $projectPath -Raw -Encoding UTF8)
$version = [string]$project.Project.PropertyGroup.Version
if ($version -notmatch '^\d+\.\d+\.\d+$') {
    throw "Expected a three-part app version, got: $version"
}
if (-not $ReleaseTag) { $ReleaseTag = "v$version" }
$release = Get-TermLumeRelease $ReleaseTag $version
$setupName = [IO.Path]::GetFileNameWithoutExtension($release.Installer)
$innoSigning = @()
if ($PSBoundParameters.ContainsKey('SignerSha256')) {
    $SignerSha256 = $SignerSha256.ToUpperInvariant()
    $certificate = Get-TermLumeSigningIdentity $SignerSha256
    $sdk = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
    $signTool = Get-ChildItem -Path "$sdk\10.*\x64\signtool.exe" -File |
        Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1 -ExpandProperty FullName
    if (-not $signTool) { throw 'Install the Windows SDK including x64 SignTool.' }
    $toolSignature = Get-AuthenticodeSignature -LiteralPath $signTool
    if ($toolSignature.Status -ne 'Valid' -or $toolSignature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation(?:,|$)') {
        throw 'SignTool must have a valid Microsoft signature.'
    }
    # /sha1 selects the exact certificate in the Windows store. Both content and timestamp use SHA256.
    $signArguments = @('sign', '/sha1', $certificate.Thumbprint, '/fd', 'SHA256', '/tr', 'http://timestamp.digicert.com', '/td', 'SHA256')
    $innoSigning = @('/DSignToolName=TermLumeOfficial', ('/STermLumeOfficial=$q' + $signTool + '$q ' + ($signArguments -join ' ') + ' $f'))
}
else {
    Write-Warning 'Unsigned local build. In-app installation and automated release publishing are disabled.'
}
# The API has its own release cycle; only desktop components share the installer version.
foreach ($name in @('TermLume.Shared','TermLume.DesktopBackend')) {
    $metadata = [xml](Get-Content -LiteralPath (Join-Path $repository ($name + '/' + $name + '.csproj')) -Raw -Encoding UTF8)
    if ([string]$metadata.Project.PropertyGroup.Version -ne $version) { throw "Version mismatch in $name." }
}
$desktopMetadata = Get-Content -LiteralPath (Join-Path $repository 'desktop/package.json') -Raw | ConvertFrom-Json
if ($desktopMetadata.version -ne $version) { throw 'Electron package version must match the Windows installer.' }
$runtimeVersion = [version]$project.Project.PropertyGroup.TermLumeRuntimeVersion
if ($runtimeVersion -lt [version]'11.0.1') { throw 'The self-contained runtime must meet the .NET 11.0.1 security baseline.' }

if (-not $IsccPath) {
    $compiler = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($compiler) { $IsccPath = $compiler.Source }
    else {
        $candidates = @(
            "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
            "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
            "$env:ProgramFiles\Inno Setup 6\ISCC.exe"
        )
        $IsccPath = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    }
}
if (-not $IsccPath -or -not (Test-Path -LiteralPath $IsccPath -PathType Leaf)) {
    throw 'Install Inno Setup 6.5 or newer, or specify -IsccPath.'
}

# Keep real LocalAppData files separate from the release payload.
$artifacts = Join-Path $repository 'artifacts'
if (-not $BuildDirectory) {
    $BuildDirectory = Join-Path ([IO.Path]::GetTempPath()) ('TermLume-installer-' + [guid]::NewGuid().ToString('N'))
}
$BuildDirectory = [IO.Path]::GetFullPath($BuildDirectory)
if ($BuildDirectory.StartsWith($artifacts + '\', [StringComparison]::OrdinalIgnoreCase) -or $BuildDirectory -eq $artifacts) {
    throw 'Keep build intermediates outside artifacts; this folder is reserved for installers.'
}
$publishDirectory = Join-Path $BuildDirectory 'publish'
if (Test-Path -LiteralPath $publishDirectory) { throw 'Use a fresh BuildDirectory to avoid packaging stale program files.' }
$staging = Join-Path $BuildDirectory 'installer'
New-Item -ItemType Directory -Path $staging | Out-Null
$prerequisites = Join-Path $BuildDirectory 'installer-prerequisites'
$bootstrapper = Join-Path $prerequisites 'MicrosoftEdgeWebview2Setup.exe'
New-Item -ItemType Directory -Path $artifacts, $prerequisites -Force | Out-Null

if (-not (Test-Path -LiteralPath $bootstrapper -PathType Leaf)) {
    Invoke-WebRequest -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $bootstrapper
}
# The official WebView2 installer must be signed by Microsoft.
$signature = Get-AuthenticodeSignature -LiteralPath $bootstrapper
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation(?:,|$)') {
    throw "The WebView2 bootstrapper must have a valid Microsoft Authenticode signature. Status: $($signature.Status)"
}

& dotnet publish $projectPath -c Release -r win-x64 --self-contained true -p:PublishSingleFile=false -p:PublishTrimmed=false `
    "-p:TermLumeUpdateSignerSha256=$SignerSha256" "-p:TermLumeReleaseTag=$ReleaseTag" -o $publishDirectory
if ($LASTEXITCODE -ne 0) { throw 'Self-contained publish failed.' }
Copy-Item -LiteralPath (Join-Path $repository 'README.md') -Destination $publishDirectory
$runtimeConfig = Get-Content -LiteralPath (Join-Path $publishDirectory 'TermLume.runtimeconfig.json') -Raw | ConvertFrom-Json
foreach ($frameworkName in @('Microsoft.NETCore.App', 'Microsoft.WindowsDesktop.App')) {
    $framework = @($runtimeConfig.runtimeOptions.includedFrameworks | Where-Object name -eq $frameworkName)
    if ($framework.Count -ne 1 -or [version]$framework[0].version -ne $runtimeVersion) {
        throw "Published $frameworkName does not match the pinned security runtime $runtimeVersion."
    }
}
$iamPath = Join-Path $publishDirectory 'aegis-iam.json'
if (-not (Test-Path -LiteralPath $iamPath -PathType Leaf) -or
    (Get-FileHash -LiteralPath $iamPath).Hash -ne (Get-FileHash -LiteralPath (Join-Path $repository 'aegis-iam.json')).Hash) {
    throw 'Published Aegis-IAM configuration is missing or differs from the repository configuration.'
}
$iam = Get-Content -LiteralPath $iamPath -Raw | ConvertFrom-Json
$workspaceApiPath = Join-Path $publishDirectory 'workspace-api.json'
if (-not (Test-Path -LiteralPath $workspaceApiPath -PathType Leaf) -or
    (Get-FileHash -LiteralPath $workspaceApiPath).Hash -ne (Get-FileHash -LiteralPath (Join-Path $repository 'workspace-api.json')).Hash) {
    throw 'Published workspace API configuration is missing or differs from the repository configuration.'
}
$workspaceApi = Get-Content -LiteralPath $workspaceApiPath -Raw | ConvertFrom-Json
@{ version = $version; releaseTag = $ReleaseTag; signerSha256 = $SignerSha256; runtimeVersion = $runtimeVersion.ToString(); publish = $publishDirectory; bootstrapper = $bootstrapper; iam = $iam; workspaceApi = $workspaceApi; installer = (Join-Path $artifacts "$setupName.exe") } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $BuildDirectory 'build-info.json')

# Refuse to distribute user settings, logs or browser profiles.
$unexpectedData = Get-ChildItem -LiteralPath $publishDirectory -Recurse -Force | Where-Object {
    $_.Name -in @('workspace.json', 'activity-log.json', 'WebView2', '.local', 'database.local.json', 'api-settings.local.json', 'migration-settings.local.json', 'pending-changes.json', 'selected-workspace.json', 'device-id.json', 'device-preferences.json', 'activity-synced.json', 'connection-settings.json', 'connection-routes.json', 'terminal-layout.json', 'workspace-display.json', 'sftp-places.json', 'sftp-checkpoints.bin', 'forwarding-templates.json', 'desktop-updates.json', 'local-protection.json', 'clipboard-settings.json', 'ssh-credentials.json')
}
if ($unexpectedData) { throw 'User data must never be included in the installer payload.' }
if (-not (Test-Path -LiteralPath (Join-Path $publishDirectory 'coreclr.dll'))) {
    throw 'The publish output is not self-contained.'
}

if ($SignerSha256) {
    foreach ($name in @('TermLume.exe', 'TermLume.dll', 'TermLume.Shared.dll')) {
        $binary = Join-Path $publishDirectory $name
        & $signTool @signArguments $binary
        if ($LASTEXITCODE -ne 0) { throw "Failed to sign $name." }
        Assert-TermLumeSignature $binary $SignerSha256
    }
}
& (Join-Path $PSScriptRoot 'installer\Write-UpdateFiles.ps1') -PublishDirectory $publishDirectory
& $IsccPath '/Qp' "/F$setupName" "/DAppVersion=$version" "/DReleaseVersion=$($release.Version)" "/DPublishDir=$publishDirectory" "/DWebViewBootstrapper=$bootstrapper" "/DOutputDir=$staging" @innoSigning (Join-Path $PSScriptRoot 'installer\TermLume.iss')
if ($LASTEXITCODE -ne 0) { throw 'Installer compilation failed.' }

$stagedInstaller = Join-Path $staging $release.Installer
$checksum = (Get-FileHash -LiteralPath $stagedInstaller -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText(($stagedInstaller + '.sha256'), "$checksum  $setupName.exe`n", [Text.UTF8Encoding]::new($false))
if ($SignerSha256) {
    Assert-TermLumeReleaseFiles $staging $release $SignerSha256
    & dotnet run --file (Join-Path $PSScriptRoot 'Verify-WindowsRelease.cs') -- $publishDirectory $ReleaseTag $SignerSha256 $stagedInstaller
    if ($LASTEXITCODE -ne 0) { throw 'The packaged updater rejected its own release or signing identity.' }
}
$installer = Join-Path $artifacts $release.Installer
Copy-Item -LiteralPath $stagedInstaller, "$stagedInstaller.sha256" -Destination $artifacts -Force
Write-Host "Build directory: $BuildDirectory"
Write-Host "Installer: $installer"
Write-Host "SHA256: $checksum"
