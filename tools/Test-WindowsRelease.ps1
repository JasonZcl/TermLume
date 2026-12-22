# Offline release regression checks. Synthetic files and an in-memory GitHub transport only.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'WindowsRelease.ps1')

function Assert-TermLumeRejection([scriptblock]$Action, [string]$Expected) {
    try { & $Action | Out-Null }
    catch {
        if ($_.Exception.Message -notlike "*$Expected*") { throw }
        return
    }
    throw "Expected rejection: $Expected"
}

$baseVersion = '0.17.0'
foreach ($bad in @('v0.17.1', '0.17.0', "v0.17.0`n", 'v0.17.0-rc.0', 'v0.17.0-rc.01', 'v0.17.0-beta.1/invalid',
                   'v0.17.0-beta.1234567890', 'v0.17.0-preview.1', 'V0.17.0', 'v0.017.0')) {
    Assert-TermLumeRejection { Get-TermLumeRelease $bad $baseVersion } 'Expected v'
}
Assert-TermLumeRejection { Get-TermLumeSigningIdentity 'abc' } 'fingerprint'
$stable = Get-TermLumeRelease "v$baseVersion" $baseVersion
$beta = Get-TermLumeRelease "v$baseVersion-beta.2" $baseVersion
$rc = Get-TermLumeRelease "v$baseVersion-rc.1" $baseVersion
if ($stable.Prerelease -or -not $beta.Prerelease -or -not $rc.Prerelease -or
    $rc.Installer -cne 'TermLume-0.17.0-rc.1-win-x64-Setup.exe') { throw 'Unexpected channel or file name.' }

$root = Join-Path ([IO.Path]::GetTempPath()) ('TermLume-release-fixture-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
$testedCommit = 'a' * 40
try {
    foreach ($case in @('stable', 'rc', 'duplicate', 'interrupted', 'missing', 'digest', 'moved')) {
        $target = if ($case -eq 'stable') { $stable } else { $rc }
        $file = Join-Path $root $target.Installer
        [IO.File]::WriteAllText($file, 'inert installer fixture')
        [IO.File]::WriteAllText("$file.sha256", 'inert checksum fixture')
        Assert-TermLumeRejection { Assert-TermLumeSignature $file ('A' * 64) } 'Authenticode'
        $state = @{ published = $false; draft = $null; uploads = @() }
        $transport = {
            param($argsMap)
            if ($argsMap.Uri -match '/commits/') {
                $sha = if ($case -eq 'moved' -and $state.draft) { 'b' * 40 } else { $testedCommit }
                return @{ sha = $sha }
            }
            if ($argsMap.Uri -match '/releases\?') {
                if ($case -eq 'duplicate') { return @{ tag_name = $target.Tag } }
                return @()
            }
            if ($argsMap.Uri -match '/releases$' -and $argsMap.Method -eq 'Post') {
                $state.draft = $argsMap.Body | ConvertFrom-Json
                if (-not $state.draft.draft -or $state.draft.prerelease -ne $target.Prerelease) { throw 'Expected draft.' }
                return @{ id = 45; tag_name = $target.Tag; draft = $true }
            }
            if ($argsMap.Uri -match '^https://uploads.github.com/.+/45/assets\?name=' -and $argsMap.Method -eq 'Post') {
                $source = Get-Item -LiteralPath $argsMap.InFile
                $entry = @{
                    name = $source.Name
                    state = 'uploaded'
                    size = $source.Length
                    digest = 'sha256:' + (Get-FileHash $source.FullName).Hash.ToLowerInvariant()
                }
                if ($case -eq 'interrupted') { $entry.state = 'starter' }
                if ($case -eq 'digest') { $entry.digest = 'sha256:bad' }
                if ($case -ne 'missing') { $state.uploads += $entry }
                return $entry
            }
            if ($argsMap.Uri -notmatch '/releases/45$') { throw 'Unexpected GitHub request.' }
            if ($argsMap.Method -eq 'Patch') {
                $patch = $argsMap.Body | ConvertFrom-Json
                $state.published = $true
                return @{ tag_name = $target.Tag; draft = $patch.draft; prerelease = $patch.prerelease }
            }
            return @{ tag_name = $target.Tag; draft = $true; prerelease = $target.Prerelease; assets = $state.uploads }
        }
        $failure = @{ duplicate = 'already exists'; interrupted = 'Incomplete upload'; missing = 'attachment count'
                      digest = 'Remote verification failed'; moved = 'no longer points' }[$case]
        $run = { Publish-TermLumeDraft $target $root 'fixture' $testedCommit $transport 6>$null }
        if ($failure) { Assert-TermLumeRejection $run $failure } else { & $run }
        if ($state.published -eq [bool]$failure) { throw "Incorrect publication decision in $case." }
        Write-Host "PASS offline publication: $case"
    }
}
finally {
    foreach ($artifact in @($stable.Installer, $rc.Installer)) {
        foreach ($name in @($artifact, "$artifact.sha256")) {
            $path = Join-Path $root $name
            if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path }
        }
    }
    [IO.Directory]::Delete($root)
}
