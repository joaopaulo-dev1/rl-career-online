# Prints the full path of "RL Career Hub.exe" on this PC, or nothing if it is not found.
# Used by Aplicar-Online.bat and Remover-Online.bat. Only reads: the installer's registry
# entry, the Start menu and Desktop shortcuts, an open Hub window and the usual folders.
$ErrorActionPreference = 'SilentlyContinue'
$exeName = 'RL Career Hub.exe'
$found = New-Object System.Collections.Generic.List[string]
function Add-Dir($dir) { if ($dir) { $found.Add((Join-Path $dir.Trim('"', ' ') $exeName)) } }
function Add-Exe($exe) { if ($exe) { $found.Add($exe.Trim('"', ' ')) } }

# 1. The installer's uninstall entry (per user or for all users).
$keys = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
foreach ($e in (Get-ItemProperty $keys | Where-Object { $_.DisplayName -like 'RL Career Hub*' })) {
  Add-Dir $e.InstallLocation
  if ($e.DisplayIcon) { Add-Exe ($e.DisplayIcon -replace ',\s*-?\d+$', '') }
  if ($e.UninstallString -match '^"?(.+?\\)[^\\]+\.exe') { Add-Dir $Matches[1] }
}

# 2. A Hub that is open right now.
foreach ($p in (Get-Process -Name 'RL Career Hub')) { Add-Exe $p.Path }

# 3. Shortcuts in the Start menu and on the Desktop.
$shell = New-Object -ComObject WScript.Shell
$places = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs", "$env:ProgramData\Microsoft\Windows\Start Menu\Programs",
          [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory')
foreach ($lnk in (Get-ChildItem $places -Filter 'RL Career Hub*.lnk' -Recurse)) { Add-Exe $shell.CreateShortcut($lnk.FullName).TargetPath }

# 4. The usual install folders.
Add-Dir "$env:LOCALAPPDATA\Programs\RL Career Hub"
Add-Dir "$env:ProgramFiles\RL Career Hub"
Add-Dir "${env:ProgramFiles(x86)}\RL Career Hub"

foreach ($exe in $found) {
  if ((Split-Path $exe -Leaf) -eq $exeName -and (Test-Path -LiteralPath $exe) -and
      (Test-Path -LiteralPath (Join-Path (Split-Path $exe) 'resources\app.asar'))) { $exe; exit 0 }
}
exit 1
