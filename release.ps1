# Publishes a new version of the Online mode for friends (and for the Hubs' automatic update).
#   1. Raise "version" in client/online/config.json (e.g. 1.1.0 -> 1.2.0).
#   2. .\release.ps1 -Notes "what changed"
# Builds RL-Career-Online-Amigo.zip from client/ and publishes it as release v<version> in the
# public downloads repo, which every patched Hub checks when it starts.
param([Parameter(Mandatory = $true)][string]$Notes)
$ErrorActionPreference = 'Stop'
$repo = 'joaopaulo-dev1/rl-career-online-releases'
$ghExe = 'C:\Program Files\GitHub CLI\gh.exe'
# gh writes progress to stderr, which Windows PowerShell would turn into an error under 'Stop'.
function gh { $ErrorActionPreference = 'Continue'; & $ghExe @args 2>&1 | ForEach-Object { "$_" } }
$root = $PSScriptRoot
$version = (Get-Content -Raw "$root\client\online\config.json" | ConvertFrom-Json).version
if (-not $version) { throw 'client/online/config.json has no "version".' }
$tag = "v$version"
$null = gh release view $tag --repo $repo
if ($LASTEXITCODE -eq 0) { throw "$tag already exists in $repo. Raise the version in client/online/config.json first." }

# The zip: client/ (minus the installer's log) under RL-Career-Online/, with / separators.
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$zip = "$root\RL-Career-Online-Amigo.zip"
if (Test-Path $zip) { [IO.File]::Delete($zip) }
$archive = [IO.Compression.ZipFile]::Open($zip, 'Create')
try {
  $base = (Resolve-Path "$root\client").Path
  foreach ($f in Get-ChildItem $base -Recurse -File | Where-Object Name -ne 'resultado.txt') {
    $rel = $f.FullName.Substring($base.Length + 1) -replace '\\', '/'
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $f.FullName, "RL-Career-Online/$rel")
  }
} finally { $archive.Dispose() }

$body = "$Notes`n`n**Primeira vez:** baixe RL-Career-Online-Amigo.zip, extraia, feche o RL Career Hub e rode RL-Career-Online\Aplicar-Online.bat.`nQuem já tem a versão 1.1.0 ou mais nova recebe esta pelo próprio Hub (botão `"Reiniciar e atualizar`")."
# Windows PowerShell breaks quotes inside native arguments, so the notes go in a file.
$notesFile = Join-Path $env:TEMP "rlo-release-notes.md"
[IO.File]::WriteAllText($notesFile, $body)
# version.json: what the Hubs read to know there is a new version (online/update.js).
$verFile = Join-Path $root "version.json"
[IO.File]::WriteAllText($verFile, (@{ version = $version } | ConvertTo-Json -Compress))
gh release create $tag $zip $verFile --repo $repo --title "RL Career Online $tag" --notes-file $notesFile
if ($LASTEXITCODE -ne 0) { throw 'gh release create failed.' }
[IO.File]::Delete($verFile)
Write-Host "Published $tag"
