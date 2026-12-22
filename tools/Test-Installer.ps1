[CmdletBinding()]
param(
    [string]$IsccPath = "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
    [Parameter(Mandatory = $true)][string]$BuildDirectory,
    [switch]$UpgradeFrom012
)

$ErrorActionPreference = 'Stop'
$repository = Split-Path -Parent $PSScriptRoot
$project = [xml](Get-Content -LiteralPath (Join-Path $repository 'TermLume.Windows\TermLume.Windows.csproj') -Raw)
$version = [string]$project.Project.PropertyGroup.Version
$nextVersion = '{0}.{1}.{2}' -f ([version]$version).Major, ([version]$version).Minor, (([version]$version).Build + 1)
# 每次使用构建目录内的唯一测试目录及独立安装标识，不安装或卸载真实用户版本。
$qaDirectory = [System.IO.Path]::GetFullPath((Join-Path $BuildDirectory 'qa'))
$root = Join-Path $qaDirectory ("installer-" + [guid]::NewGuid().ToString('N'))
if (-not $root.StartsWith($qaDirectory + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Installer tests must be confined to the isolated build directory.'
}
$appId = '{' + [guid]::NewGuid().ToString().ToUpperInvariant() + '}'
$appDirectory = Join-Path $root 'App'
$dataDirectory = Join-Path $root 'UserData'
$externalDirectory = Join-Path $root 'ExternalFiles'
$payload = Join-Path $root 'Payload'
$buildInfo = Get-Content -LiteralPath (Join-Path $BuildDirectory 'build-info.json') -Raw | ConvertFrom-Json
$bootstrapper = $buildInfo.bootstrapper
$publishedExecutable = Join-Path $buildInfo.publish 'TermLume.exe'
if (-not (Test-Path -LiteralPath $publishedExecutable) -or -not (Test-Path -LiteralPath $bootstrapper)) {
    throw 'Run tools/Build-Installer.ps1 first.'
}
New-Item -ItemType Directory -Path $root, $payload, $dataDirectory, $externalDirectory -Force | Out-Null
Copy-Item -LiteralPath $publishedExecutable -Destination (Join-Path $payload 'TermLume.exe')
[System.IO.File]::WriteAllText((Join-Path $payload 'payload-marker.txt'), 'Installer-owned program file')
[System.IO.File]::WriteAllText((Join-Path $externalDirectory 'private-key'), 'Synthetic key outside app data')
[System.IO.File]::WriteAllText((Join-Path $externalDirectory 'download.txt'), 'Synthetic download outside app data')
$results = [System.Collections.Generic.List[string]]::new()

function Assert-Condition([bool]$Condition, [string]$Description) {
    if (-not $Condition) { throw "FAILED: $Description (QA root: $root)" }
    $results.Add($Description)
    Write-Host "PASS: $Description"
}

function Write-SyntheticData {
    New-Item -ItemType Directory -Path (Join-Path $dataDirectory 'WebView2\Cache') -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $dataDirectory 'workspace.json'), '{"marker":"Do not overwrite","preferences":{"language":"en"}}')
    [System.IO.File]::WriteAllText((Join-Path $dataDirectory 'activity-log.json'), '[{"marker":"Preserved log"}]')
    [System.IO.File]::WriteAllText((Join-Path $dataDirectory 'WebView2\Cache\marker'), 'Preserved browser cache')
}

function Assert-SyntheticData {
    Assert-Condition ((Get-Content -LiteralPath (Join-Path $dataDirectory 'workspace.json') -Raw) -ceq '{"marker":"Do not overwrite","preferences":{"language":"en"}}') 'Workspace is byte-for-byte unchanged'
    Assert-Condition ((Get-Content -LiteralPath (Join-Path $dataDirectory 'activity-log.json') -Raw) -ceq '[{"marker":"Preserved log"}]') 'Activity log is byte-for-byte unchanged'
    Assert-Condition ((Get-Content -LiteralPath (Join-Path $dataDirectory 'WebView2\Cache\marker') -Raw) -ceq 'Preserved browser cache') 'WebView2 cache is preserved'
}

# 固定 v0.12.0 源码和 QA 脚本，历史安装包本身会注册真实产品，不能直接在开发机执行。
function Build-LegacyQaInstaller {
    $commit = 'c0344736b9354d8b2c313d1722a1f4f0031624b5'
    $archive = Join-Path $root 'legacy.zip'
    $legacy = Join-Path $root 'legacy'
    & git -C $repository -c core.autocrlf=false archive --format=zip "--output=$archive" $commit -- tools/installer/TermLume.iss tools/installer/Languages/ChineseSimplified.isl TermLume.Windows/Assets/TermLume.ico
    if ($LASTEXITCODE -ne 0) { throw 'UpgradeFrom012 requires the v0.12.0 commit in local Git history.' }
    Expand-Archive -LiteralPath $archive -DestinationPath $legacy
    $source = Join-Path $legacy 'tools\installer\TermLume.iss'
    $blob = & git -C $repository hash-object --no-filters -- $source
    if ($LASTEXITCODE -ne 0 -or $blob -cne '4c616b82252d741873d13535d63d6bd585c83181') { throw 'Unexpected legacy installer source.' }
    & $IsccPath '/Q' "/DPublishDir=$payload" "/DWebViewBootstrapper=$bootstrapper" "/DOutputDir=$root" '/DQaMode=1' "/DQaRoot=$root" "/DQaAppId=$appId" $source
    if ($LASTEXITCODE -ne 0) { throw 'Isolated legacy installer compilation failed.' }
    return Join-Path $root 'TermLume-QA-0.12.0.exe'
}

function Build-QaInstaller([string]$QaVersion) {
    & (Join-Path $PSScriptRoot 'installer\Write-UpdateFiles.ps1') -PublishDirectory $payload
    $numericVersion = $QaVersion.Split('-')[0]
    & $IsccPath '/Q' "/DAppVersion=$numericVersion" "/DReleaseVersion=$QaVersion" "/DPublishDir=$payload" "/DWebViewBootstrapper=$bootstrapper" "/DOutputDir=$root" '/DQaMode=1' "/DQaRoot=$root" "/DQaAppId=$appId" (Join-Path $PSScriptRoot 'installer\TermLume.iss')
    if ($LASTEXITCODE -ne 0) { throw 'Isolated installer compilation failed.' }
    return Join-Path $root "TermLume-QA-$QaVersion.exe"
}

# 执行前限定 EXE 必须来自本次测试根目录，避免误启动正式安装器或卸载器。
function Invoke-QaProcess([string]$Executable, [string]$Arguments, [bool]$ExpectSuccess = $true) {
    $resolved = (Resolve-Path -LiteralPath $Executable).Path
    if (-not $resolved.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Refusing to execute an installer outside the isolated QA directory.'
    }
    $process = Start-Process -FilePath $resolved -ArgumentList $Arguments -WindowStyle Hidden -PassThru -Wait
    if ($ExpectSuccess -and $process.ExitCode -ne 0) {
        throw "QA installer failed with exit code $($process.ExitCode). Root: $root"
    }
    if (-not $ExpectSuccess -and $process.ExitCode -eq 0) {
        throw "QA installer unexpectedly succeeded. Root: $root"
    }
}

function Install-Qa([string]$Setup, [string]$Name, [bool]$ExpectSuccess = $true, [string]$Target = $appDirectory, [string]$Options = '') {
    Invoke-QaProcess $Setup "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /NOICONS /LANG=english /DIR=`"$Target`" /LOG=`"$root\$Name.log`" $Options" $ExpectSuccess
}

function Get-QaUninstaller {
    $command = (Get-ItemProperty -LiteralPath $registryPath).UninstallString
    if ($command -notmatch '^"([^"\r\n]+\\unins[0-9]{3}\.exe)"(?: /LOG)?$') { throw 'Unexpected QA uninstall command.' }
    $executable = [System.IO.Path]::GetFullPath($Matches[1])
    if (-not $executable.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'QA uninstall command escapes the isolated directory.' }
    return $executable
}

function Uninstall-Qa([string]$Name, [bool]$DeleteData = $false, [bool]$ExpectSuccess = $true, [bool]$KeepData = $false) {
    $arguments = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG=`"$root\$Name.log`""
    if ($DeleteData) { $arguments += ' /DELETEUSERDATA' }
    if ($KeepData) { $arguments += ' /KEEPUSERDATA' }
    Invoke-QaProcess (Get-QaUninstaller) $arguments $ExpectSuccess
}

[System.IO.File]::WriteAllText((Join-Path $payload 'obsolete-program-file.txt'), 'Owned only by the previous version')
$setup = Build-QaInstaller $version
Remove-Item -LiteralPath (Join-Path $payload 'obsolete-program-file.txt')
$upgrade = Build-QaInstaller $nextVersion
[System.IO.File]::WriteAllText((Join-Path $payload 'payload-marker.txt'), 'Release candidate file')
$candidate = Build-QaInstaller "$nextVersion-rc.1"
Assert-Condition ((Get-Item -LiteralPath $candidate).VersionInfo.ProductVersion.TrimEnd(' ') -ceq "$nextVersion-rc.1") 'Setup metadata identifies the complete prerelease version'
$registryPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\${appId}_is1"
if ($UpgradeFrom012) {
    $legacySetup = Build-LegacyQaInstaller
    Install-Qa $legacySetup 'legacy-012'
    Assert-Condition ((Get-ItemProperty -LiteralPath $registryPath).DisplayVersion -eq '0.12.0') 'Historical 0.12.0 installer registers the isolated QA product'
    Write-SyntheticData
    $scope = Join-Path $dataDirectory 'accounts\synthetic\workspaces\upgrade'
    New-Item -ItemType Directory -Path $scope -Force | Out-Null
    $file = Join-Path $scope 'workspace.json'
    Copy-Item -LiteralPath (Join-Path $repository 'tests\fixtures\workspace-0.12.0.json') -Destination $file
    $original = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
    Install-Qa $setup 'upgrade-from-012'
    Assert-Condition ((Get-ItemProperty -LiteralPath $registryPath).DisplayVersion -eq $version) "Direct 0.12.0 to $version upgrade preserves the QA product ID"
    Assert-Condition ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ceq $original) 'Legacy nested workspace with hosts, snippets, fingerprints and preferences survives the direct upgrade'
    Assert-SyntheticData
    Uninstall-Qa 'remove-after-upgrade' -KeepData $true
    Assert-Condition (-not (Test-Path -LiteralPath $registryPath)) 'Historical upgrade leaves no installer registration after uninstall'
}
Write-SyntheticData
Install-Qa $setup 'first-install'
Assert-Condition (Test-Path -LiteralPath (Join-Path $appDirectory 'TermLume.exe')) 'Application files install into the isolated folder'
Assert-Condition (Test-Path -LiteralPath (Join-Path $appDirectory 'unins000.exe')) 'Uninstaller is present in the installed software folder'
Assert-Condition (Test-Path -LiteralPath $registryPath) 'Only the unique QA product is registered for this user'
Assert-SyntheticData
Install-Qa $setup 'reinstall'
Assert-SyntheticData
Assert-Condition ((Get-Content -LiteralPath (Join-Path $root 'reinstall.log') -Raw) -match 'Previous TermLume version uninstalled; personal data retained') 'Same-version reinstall automatically uninstalls the previous program without deleting data'
Install-Qa $candidate 'in-app-redirect-blocked' $false (Join-Path $root 'WrongFolder') '/TERMLUMEUPDATE=1'
Assert-Condition (-not (Test-Path -LiteralPath (Join-Path $root 'WrongFolder\TermLume.exe'))) 'An in-app upgrade cannot be redirected to another location'
$null = New-Item -Path (Join-Path $dataDirectory 'updates') -ItemType Directory -Force
$pending = Join-Path $dataDirectory 'updates\installation.pending'
[System.IO.File]::WriteAllText($pending, '')
$lock = [System.IO.File]::Open((Join-Path $appDirectory 'TermLume.exe'), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try {
    Install-Qa $candidate 'in-app-cancelled' $false $appDirectory '/TERMLUMEUPDATE=1'
}
finally { $lock.Dispose() }
$rollback = Get-Content -LiteralPath (Join-Path $root 'in-app-cancelled.log') -Raw
Assert-Condition ($rollback -match '(?s)Dest filename: .*payload-marker.txt.*Successfully installed the file' -and $rollback -match 'In-app update rolled back' -and $rollback -match 'QA would restart installed app') 'Interrupted in-app upgrade restores the app before restarting it'
Assert-Condition ((Get-Content -LiteralPath (Join-Path $appDirectory 'payload-marker.txt') -Raw) -ceq 'Installer-owned program file') 'An overwritten application file is restored byte-for-byte'
Assert-Condition (((Get-ItemProperty -LiteralPath $registryPath).DisplayVersion -eq $version) -and (Test-Path -LiteralPath $pending)) 'An interrupted update retains its original registration and retry notification'
Assert-SyntheticData
Install-Qa $candidate 'in-app-retry' $true $appDirectory '/TERMLUMEUPDATE=1'
$retried = Get-Content -LiteralPath (Join-Path $root 'in-app-retry.log') -Raw
Assert-Condition ($retried -match 'In-app update committed' -and $retried -match 'QA would restart installed app' -and $retried -notmatch 'Automatically uninstalling previous') 'A retry upgrades in place and requests restart without uninstalling first'
Assert-Condition (((Get-ItemProperty -LiteralPath $registryPath).DisplayVersion -eq "$nextVersion-rc.1") -and (-not (Test-Path -LiteralPath $pending))) 'A completed update registers the full prerelease and clears the pending marker'
Assert-Condition ((Get-Content -LiteralPath (Join-Path $appDirectory 'payload-marker.txt') -Raw) -ceq 'Release candidate file') 'An in-app update replaces the old application payload'
Assert-SyntheticData
Install-Qa $upgrade 'upgrade'
Assert-SyntheticData
Assert-Condition (-not (Test-Path -LiteralPath (Join-Path $appDirectory 'obsolete-program-file.txt'))) 'Automatic upgrade removes obsolete installer-owned program files'
Assert-Condition ((Get-Content -LiteralPath (Join-Path $root 'upgrade.log') -Raw) -match 'Previous TermLume version uninstalled; personal data retained') 'Upgrade waits for successful automatic removal of the previous version'
Assert-Condition ((Get-ItemProperty -LiteralPath $registryPath).DisplayVersion -eq $nextVersion) 'Upgrade reuses the product identity and updates the version'
Install-Qa $candidate 'prerelease-downgrade-blocked' $false
Assert-Condition ((Get-ItemProperty -LiteralPath $registryPath).DisplayVersion -eq $nextVersion) 'A release candidate cannot overwrite the same stable release'
Install-Qa $setup 'downgrade-blocked' $false
Assert-Condition ((Get-Content -LiteralPath (Join-Path $root 'downgrade-blocked.log') -Raw) -match 'A newer version') 'Older installer is rejected without overwriting data'
Install-Qa $setup 'downgrade-relocation-blocked' $false (Join-Path $root 'OlderVersionFolder')
Assert-Condition ((Get-ItemProperty -LiteralPath $registryPath).DisplayVersion -eq $nextVersion) 'Changing installation folder cannot bypass downgrade protection or uninstall the newer version'
Install-Qa $upgrade 'data-path-blocked' $false $dataDirectory
Assert-Condition ((Get-Content -LiteralPath (Join-Path $root 'data-path-blocked.log') -Raw) -match 'Choose a separate program folder') 'Installing over the data directory is rejected'
$appLink = Join-Path $root 'LinkedInstallFolder'
New-Item -ItemType Junction -Path $appLink -Value $externalDirectory | Out-Null
Install-Qa $upgrade 'linked-path-blocked' $false $appLink
Assert-Condition (-not (Test-Path -LiteralPath (Join-Path $externalDirectory 'TermLume.exe'))) 'Program installation does not follow directory junctions'

$originalUninstallCommand = (Get-ItemProperty -LiteralPath $registryPath).UninstallString
try {
    Set-ItemProperty -LiteralPath $registryPath -Name UninstallString -Value ('"' + (Join-Path $externalDirectory 'unexpected.exe') + '"')
    Install-Qa $upgrade 'invalid-uninstaller-blocked' $false
    Assert-Condition (Test-Path -LiteralPath (Join-Path $appDirectory 'TermLume.exe')) 'An unexpected registered uninstall command is rejected without removing the existing program'
}
finally { Set-ItemProperty -LiteralPath $registryPath -Name UninstallString -Value $originalUninstallCommand }

$uninstaller = Get-QaUninstaller
$savedUninstaller = $uninstaller + '.saved'
if (-not ([System.IO.Path]::GetFullPath($savedUninstaller)).StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe QA uninstaller move.' }
Move-Item -LiteralPath $uninstaller -Destination $savedUninstaller
try {
    Install-Qa $upgrade 'missing-uninstaller-blocked' $false
    Assert-Condition ((Test-Path -LiteralPath (Join-Path $appDirectory 'TermLume.exe')) -and ((Get-ItemProperty -LiteralPath $registryPath).DisplayVersion -eq $nextVersion)) 'A missing old uninstaller stops installation without overwriting the old version'
}
finally { Move-Item -LiteralPath $savedUninstaller -Destination $uninstaller }

$uninstallData = [System.IO.Path]::ChangeExtension((Get-QaUninstaller), '.dat')
$savedUninstallData = $uninstallData + '.saved'
if (-not ([System.IO.Path]::GetFullPath($savedUninstallData)).StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe QA uninstall data move.' }
Move-Item -LiteralPath $uninstallData -Destination $savedUninstallData
try {
    Install-Qa $upgrade 'failed-uninstaller-blocked' $false
    Assert-Condition ((Test-Path -LiteralPath (Join-Path $appDirectory 'TermLume.exe')) -and ((Get-Content -LiteralPath (Join-Path $root 'failed-uninstaller-blocked.log') -Raw) -match 'previous program could not be completely uninstalled')) 'Old uninstaller failure stops installation rather than mixing program versions'
    Assert-SyntheticData
}
finally { Move-Item -LiteralPath $savedUninstallData -Destination $uninstallData }

$previousAppDirectory = $appDirectory
$relocatedDirectory = Join-Path $root 'RelocatedApp'
[System.IO.File]::WriteAllText((Join-Path $previousAppDirectory 'keep-user-file.txt'), 'Not managed by the installer')
Install-Qa $upgrade 'relocated-upgrade' $true $relocatedDirectory
Assert-Condition ((-not (Test-Path -LiteralPath (Join-Path $previousAppDirectory 'TermLume.exe'))) -and (Test-Path -LiteralPath (Join-Path $relocatedDirectory 'TermLume.exe'))) 'Changing installation folder uninstalls the previous program from its registered directory'
Assert-Condition (Test-Path -LiteralPath (Join-Path $previousAppDirectory 'keep-user-file.txt')) 'Automatic upgrade keeps unknown files in the previous program directory'
$appDirectory = $relocatedDirectory
Assert-SyntheticData

$createdMutex = $false
$mutex = [System.Threading.Mutex]::new($true, 'Local\TermLume.InstallerQA', [ref]$createdMutex)
try {
    if (-not $createdMutex) { throw 'Another isolated installer test is running.' }
    Install-Qa $upgrade 'running-install-blocked' $false
    Uninstall-Qa 'running-uninstall-blocked' $false $false
    Assert-Condition (Test-Path -LiteralPath (Join-Path $appDirectory 'TermLume.exe')) 'A running instance blocks installation and uninstallation without forced termination'
}
finally {
    if ($createdMutex) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}

[System.IO.File]::WriteAllText((Join-Path $appDirectory 'user-added.txt'), 'Not owned by the installer')
Uninstall-Qa 'uninstall-keep'
Assert-Condition (-not (Test-Path -LiteralPath (Join-Path $appDirectory 'TermLume.exe'))) 'Retain-data uninstall removes installed application files'
Assert-Condition (Test-Path -LiteralPath (Join-Path $appDirectory 'user-added.txt')) 'Uninstall does not recursively delete unknown program-folder files'
Assert-Condition (-not (Test-Path -LiteralPath $registryPath)) 'Uninstall removes only the QA product registration'
Assert-SyntheticData
Install-Qa $upgrade 'reinstall-after-retain'
Assert-SyntheticData
Uninstall-Qa 'uninstall-delete' $true
Assert-Condition (-not (Test-Path -LiteralPath $dataDirectory)) 'Explicit delete-data uninstall removes the whole ordinary application data tree'

Write-SyntheticData
Install-Qa $upgrade 'keep-data-override-install'
Uninstall-Qa 'keep-data-override-uninstall' $true $true $true
Assert-SyntheticData
Assert-Condition (Test-Path -LiteralPath $dataDirectory) 'KEEPUSERDATA overrides conflicting delete-data flags during automatic removal'

Write-SyntheticData
New-Item -ItemType Junction -Path (Join-Path $dataDirectory 'external-link') -Value $externalDirectory | Out-Null
Install-Qa $upgrade 'nested-link-install'
Uninstall-Qa 'nested-link-uninstall' $true
Assert-Condition (Test-Path -LiteralPath (Join-Path $dataDirectory 'external-link')) 'Cleanup retains directory links rather than traversing them'
Assert-Condition ((Get-Content -LiteralPath (Join-Path $root 'nested-link-uninstall.log') -Raw) -match 'some personal data remains') 'Incomplete link-safe cleanup is recorded'
Assert-Condition (-not (Test-Path -LiteralPath (Join-Path $dataDirectory 'workspace.json'))) 'Ordinary files are cleaned even when a link must be retained'
$linkToRemove = [System.IO.Path]::GetFullPath((Join-Path $dataDirectory 'external-link'))
if (-not $linkToRemove.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe QA link removal.' }
([System.IO.DirectoryInfo]::new($linkToRemove)).Delete()
([System.IO.DirectoryInfo]::new($dataDirectory)).Delete()
New-Item -ItemType Junction -Path $dataDirectory -Value $externalDirectory | Out-Null
Install-Qa $upgrade 'root-link-install'
Uninstall-Qa 'root-link-uninstall' $true
Assert-Condition ((Get-Content -LiteralPath (Join-Path $root 'root-link-uninstall.log') -Raw) -match 'some personal data remains') 'A linked data root is refused without traversing its target'
Assert-Condition ((Get-Content -LiteralPath (Join-Path $externalDirectory 'private-key') -Raw) -ceq 'Synthetic key outside app data') 'Private key outside application data survives every operation'
Assert-Condition ((Get-Content -LiteralPath (Join-Path $externalDirectory 'download.txt') -Raw) -ceq 'Synthetic download outside app data') 'SFTP download outside application data survives every operation'
Assert-Condition (-not (Test-Path -LiteralPath $registryPath)) 'All isolated QA installation registration is removed'
$summary = [ordered]@{ passed = $results.Count; root = $root; productId = $appId; assertions = $results }
$summary | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $root 'results.json') -Encoding utf8
Write-Host "All $($results.Count) assertions passed. Logs and synthetic files: $root"
