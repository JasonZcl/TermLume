#Requires -Version 7.2
# Windows developer check. Use a fresh process for isolated synthetic credentials.
param([switch]$Upgrade, [switch]$VerifyBackup)
if (-not $IsWindows) { throw 'Run this Windows integration test using pwsh on Windows.' }
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$name = 'termlume-api-test-' + [Guid]::NewGuid().ToString('N')
$tempBase = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
$work = Join-Path $tempBase $name
$bin = Join-Path $work 'api'
$migrate = Join-Path $work 'migration-settings.json'
$app = Join-Path $work 'api-settings.json'
$exe = Join-Path $bin 'TermLume.Api.exe'
$enc = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = $enc
function Invoke-TestSql ([string]$Sql, [string]$Database = 'termlume') {
    $Sql | docker exec -i $name psql -qAt -X -U postgres -d $Database -v ON_ERROR_STOP=1
    if ($LASTEXITCODE) { throw 'Failed PostgreSQL fixture SQL' }
}
function New-SyntheticPassword { return [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N') }
$runtime = New-SyntheticPassword
$owner = New-SyntheticPassword
$created = $false
$originalEnv = @{}
foreach ($var in Get-ChildItem Env:) {
    if ($var.Name -like 'TERMLUME*' -or $var.Name -eq 'POSTGRES_PASSWORD') { $originalEnv[$var.Name] = $var.Value }
}
New-Item -ItemType Directory -Path $work | Out-Null
Push-Location $repo
try {
    # Keep the test backend and intermediate builds private to this run.
    dotnet publish TermLume.DesktopBackend/TermLume.DesktopBackend.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true --artifacts-path "$work/build" -o "$work/desktop" --nologo -v:q
    if ($LASTEXITCODE) { throw 'Desktop backend build failed' }
    dotnet publish TermLume.Api/TermLume.Api.csproj -c Release --artifacts-path "$work/build" -o $bin --nologo -v:q
    if ($LASTEXITCODE) { throw 'dotnet publish failed' }
    foreach ($var in Get-ChildItem Env:TERMLUME*) { Remove-Item -LiteralPath ('Env:' + $var.Name) }
    $env:POSTGRES_PASSWORD = New-SyntheticPassword
    docker run --rm --detach --name $name --publish 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD postgres:17.12-alpine | Out-Null
    if ($LASTEXITCODE) { throw 'Docker fixture creation failed' }
    $created = $true
    Remove-Item Env:POSTGRES_PASSWORD
    $port = (docker port $name 5432/tcp) -replace '^127\.0\.0\.1:',''
    if ($port -notmatch '^\d+$') { throw 'Invalid localhost port' }
    for ($i=0; $i -lt 80; $i++) {
        docker exec $name pg_isready -h 127.0.0.1 -U postgres -d postgres -q
        if (!$LASTEXITCODE) { break }
        Start-Sleep -Milliseconds 250
    }
    if ($LASTEXITCODE) { throw 'PostgreSQL fixture not ready' }
    # Use the same grants, owners and restrictions as a first-time deployment.
    $init = Get-Content 'docker/production/init-database.sql' -Encoding utf8 -Raw
    Invoke-TestSql "\set app_password '$runtime'`n\set owner_password '$owner'`n$init" 'postgres'
    $base = "Host=127.0.0.1;Port=$port;Database=termlume;SSL Mode=Disable;Maximum Pool Size=5;GSS Encryption Mode=Disable;"
    [IO.File]::WriteAllText($migrate, (@{ConnectionStrings=@{Workspace=$base+"Username=termlume_owner;Password=$owner"}} | ConvertTo-Json), $enc)
    [IO.File]::WriteAllText($app, (@{ConnectionStrings=@{Workspace=$base+"Username=termlume_app;Password=$runtime"}} | ConvertTo-Json), $enc)
    if ($Upgrade) {
        $fixture = @('BEGIN; SET LOCAL ROLE termlume_owner; CREATE TABLE public.termlume_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());')
        foreach ($file in Get-ChildItem 'TermLume.Api/Migrations/00[1-6]*.sql' | Sort-Object Name) {
            $content = [System.IO.File]::ReadAllText($file.FullName).Replace([string]([char]13) + [char]10,[string]([char]10))
            $checksum = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($enc.GetBytes($content)))
            $fixture += $content
            $fixture += "INSERT INTO public.termlume_migrations(version,checksum) VALUES('TermLume.Api.Migrations.$($file.Name)','$checksum');"
        }
        $fixture += "INSERT INTO termlume.app_users(id,issuer,subject) VALUES(gen_random_uuid(),'upgrade-fixture','legacy');
        INSERT INTO termlume.workspaces(id,owner_id) SELECT gen_random_uuid(),id FROM termlume.app_users;
        INSERT INTO termlume.workspace_members(workspace_id,user_id,role) SELECT id,owner_id,'owner' FROM termlume.workspaces;
        INSERT INTO termlume.snippets(id,workspace_id,name,command,sort_order) SELECT gen_random_uuid(),id,'legacy','legacy',0 FROM termlume.workspaces;
        COMMIT;"
        Invoke-TestSql ($fixture -join [char]10)
    }
    1..2 | ForEach-Object {
        & $exe --settings $migrate --migrate
        if ($LASTEXITCODE) { throw 'Migration failure' }
    }
    if ((Invoke-TestSql 'SELECT count(*) FROM public.termlume_migrations;') -ne '8') { throw 'Migration count' }
    if ($Upgrade -and (Invoke-TestSql "SELECT count(*) FROM termlume.snippets WHERE command='legacy' AND group_name='';") -ne '1') { throw 'Upgrade data mismatch' }
    $env:TERMLUME_TEST_API_SETTINGS = $app
    $env:TERMLUME_TEST_API_EXECUTABLE = $exe
    $env:TERMLUME_TEST_POSTGRES_CONTAINER = $name
    $env:TERMLUME_TEST_DATABASE = 'termlume'
    node --test --test-concurrency=1 tests/workspace-api.integration.cjs tests/workspace-devices.integration.cjs
    if ($LASTEXITCODE) { throw 'Workspace API integration failed' }
    if ($VerifyBackup) {
        $backupPassword = New-SyntheticPassword
        $passwordFile = Join-Path $work 'backup.password'
        [IO.File]::WriteAllText($passwordFile, "$backupPassword`n", $enc)
        Invoke-TestSql (Get-Content 'docker/production/backup-role.sql' -Encoding utf8 -Raw)
        Invoke-TestSql "ALTER ROLE termlume_backup PASSWORD '$backupPassword';"
        python tools/database_backup.py --directory "$work/backups" backup --container $name --password-file $passwordFile
        if ($LASTEXITCODE) { throw 'Backup failed' }
        python tools/database_backup.py --directory "$work/backups" status
        if ($LASTEXITCODE) { throw 'Backup status failed' }
        python tools/database_backup.py --directory "$work/backups" drill
        if ($LASTEXITCODE) { throw 'Restore rehearsal failed' }
    }
} finally {
    Pop-Location
    foreach ($var in Get-ChildItem Env:) {
        if ($var.Name -like 'TERMLUME*' -or $var.Name -eq 'POSTGRES_PASSWORD') { Remove-Item -LiteralPath ('Env:' + $var.Name) }
    }
    foreach ($key in $originalEnv.Keys) { Set-Item -LiteralPath ('Env:' + $key) -Value $originalEnv[$key] }
    if ($created) { docker rm -f $name | Out-Null }
    $target = (Resolve-Path -LiteralPath $work).Path
    if ($target -eq [IO.Path]::GetFullPath((Join-Path $tempBase $name)) -and $name -match '^termlume-api-test-[0-9a-f]{32}$') {
        Remove-Item -Recurse -Force -LiteralPath $target
    }
}
