# This entry point is reserved for the protected GitHub Actions release job.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Directory,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9a-fA-F]{64}\z')][string]$SignerSha256
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'WindowsRelease.ps1')

if ($env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_REPOSITORY -cne 'JasonZcl/TermLume' -or
    $env:GITHUB_REF_TYPE -cne 'tag' -or $env:GITHUB_SHA -cnotmatch '\A[0-9a-f]{40}\z' -or -not $env:GH_TOKEN) {
    throw 'Publication requires a TermLume tag workflow with a release token.'
}
$repository = Split-Path -Parent $PSScriptRoot
$project = [xml](Get-Content -LiteralPath (Join-Path $repository 'TermLume.Windows\TermLume.Windows.csproj') -Raw)
$version = [string]$project.Project.PropertyGroup.Version
$release = Get-TermLumeRelease $env:GITHUB_REF_NAME $version
$tag = $release.Tag
$Directory = (Resolve-Path -LiteralPath $Directory).Path
Assert-TermLumeReleaseFiles $Directory $release $SignerSha256
$notes = [IO.File]::ReadAllText((Join-Path $repository "docs/releases/$version.md"))
if (-not $notes.Trim()) { throw 'Release notes are required.' }
$notes = $notes.Replace('](../', "](https://github.com/JasonZcl/TermLume/blob/$tag/docs/")
Publish-TermLumeDraft -Release $release -Directory $Directory -Notes $notes -Commit $env:GITHUB_SHA -Request {
    param($Parameters)
    $headers = @{ Authorization = "Bearer $env:GH_TOKEN"; Accept = 'application/vnd.github+json' }
    Invoke-RestMethod @Parameters -Headers $headers -MaximumRedirection 0 -TimeoutSec 180
}
