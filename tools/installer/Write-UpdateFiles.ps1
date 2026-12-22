[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$PublishDirectory)

$ErrorActionPreference = 'Stop'
$folder = (Get-Item -LiteralPath $PublishDirectory -ErrorAction Stop).FullName.TrimEnd('\')
# Match the Inno [Files] exclusions so the update can back up every file it will replace.
$files = Get-ChildItem -LiteralPath $folder -File -Recurse -Force |
    Where-Object { $_.Extension -notin @('.xml', '.pdb') -and $_.Name -ne 'update-files.txt' } |
    ForEach-Object {
        $name = $_.FullName.Substring($folder.Length + 1)
        if ($name -match '[\r\n]' -or ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Unsafe entry in update payload.'
        }
        $name
    }
if ('TermLume.exe' -notin $files) { throw 'The update payload has no TermLume executable.' }
[IO.File]::WriteAllLines((Join-Path $folder 'update-files.txt'), [string[]]$files, [Text.Encoding]::UTF8)

