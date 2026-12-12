# Closes every running Trexpanda process before the installer replaces files.
# Run by build/installer.nsh. Exit code: 0 = nothing left running, 1 = still running.
#   -InstDir <folder>  also close anything running from the install folder
#   -Elevate           if something survives (it was started as administrator),
#                      re-run this script with admin rights (one Windows prompt)
# Writes what it did to %TEMP%\trexpanda-install.log (process names/ids only).
param([string]$InstDir = '', [switch]$Elevate)

$ErrorActionPreference = 'SilentlyContinue'
$log = Join-Path $env:TEMP 'trexpanda-install.log'
function Log([string]$m) { Add-Content -Path $log -Value ((Get-Date -Format s) + '  ' + $m) }

$dir = $InstDir.TrimEnd('\')
$parent = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId  # the installer

function Find-Trex {
  @(Get-CimInstance Win32_Process | Where-Object {
    $_.ProcessId -ne $PID -and $_.ProcessId -ne $parent -and (
      ($_.Name -like 'trexpanda*.exe' -and $_.Name -notlike '*setup*' -and $_.Name -notlike '*uninst*') -or
      ($dir -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir + '\', [StringComparison]::OrdinalIgnoreCase))
    )
  })
}

$found = Find-Trex
if ($found.Count -eq 0) { exit 0 }
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Log ("running: " + (($found | ForEach-Object { $_.Name + '#' + $_.ProcessId }) -join ', ') + $(if ($isAdmin) { ' (closing as admin)' } else { '' }))

foreach ($p in $found) {
  try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop }
  catch { Log ("could not close " + $p.Name + '#' + $p.ProcessId + ': ' + $_.Exception.Message) }
}
Start-Sleep -Milliseconds 800
$left = Find-Trex
if ($left.Count -eq 0) { Log 'all closed'; exit 0 }

if ($Elevate -and -not $isAdmin) {
  Log 'still running; asking Windows for permission to close it'
  try {
    $a = @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'))
    if ($dir) { $a += @('-InstDir', ('"' + $dir + '"')) }
    Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $a -Verb RunAs -WindowStyle Hidden -Wait
  } catch { Log ('permission refused: ' + $_.Exception.Message) }
  Start-Sleep -Milliseconds 500
  if ((Find-Trex).Count -eq 0) { Log 'all closed (with permission)'; exit 0 }
}
Log ("still running: " + (((Find-Trex) | ForEach-Object { $_.Name + '#' + $_.ProcessId }) -join ', '))
exit 1
