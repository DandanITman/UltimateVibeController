# Vibe Controller setup. Run it from the project folder:
#
#   powershell -ExecutionPolicy Bypass -File .\install.ps1
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
#
# It makes the deck start when you log in, with no console window.
# It needs no admin rights: the task runs as you, only when you are logged in.
[CmdletBinding()]
param(
  [switch]$Uninstall,
  [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
$TaskName = 'VibeController'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Entry = Join-Path $Root 'src\main.js'

function Write-Step($msg) { Write-Host "  $msg" }

# Running `node src/main.js` from the project folder gives a command line with NO absolute
# path in it, so matching on the project name alone silently misses those and they pile up
# as stale decks fighting over the pad. Match both shapes.
function Get-DeckProcess {
  # Must actually be main.js. Matching the project name alone also catches other node
  # processes that merely mention this folder in their arguments, such as the user's
  # ~/.claude ntfy-notify hook, and killing those would be rude.
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object {
      $_.CommandLine -match '(^|[\\/\s"])main\.js("|\s|$)' -and
      ($_.CommandLine -match 'VibeController' -or $_.CommandLine -match 'src[\\/]main\.js')
    }
}

if ($Uninstall) {
  Write-Host "`nRemoving Vibe Controller autostart" -ForegroundColor Cyan
  try {
    Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Step "scheduled task removed"
  } catch { Write-Step "no scheduled task to remove" }
  foreach ($p in (Get-DeckProcess)) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Write-Step "stopped pid $($p.ProcessId)" }
  Write-Host "`nDone. The deck will not start at login any more.`n" -ForegroundColor Green
  return
}

Write-Host "`nInstalling Vibe Controller" -ForegroundColor Cyan

# --- checks -------------------------------------------------------------
if (-not (Test-Path $Entry)) { throw "src\main.js not found. Run this from the project folder." }

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw "Node.js is not on PATH. Install Node 20 or newer, then run this again." }
Write-Step "node: $node"

if (-not (Test-Path (Join-Path $Root 'node_modules\node-hid'))) {
  Write-Step "installing dependencies (npm install)"
  Push-Location $Root
  try { & npm install --no-audit --no-fund | Out-Null } finally { Pop-Location }
}

# The pad must be present, or there is nothing to drive.
$pad = Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -match 'VID_5548&PID_1002' -and $_.Status -eq 'OK' }
if ($pad) { Write-Step "pad found (USB 5548:1002)" }
else { Write-Host "  WARNING: the VSD N1 is not plugged in. Install will continue." -ForegroundColor Yellow }

# The Claude Code hook is what feeds the deck its session states.
$hook = Join-Path $env:USERPROFILE '.claude\hooks\claude-deck-hook.mjs'
$settings = Join-Path $env:USERPROFILE '.claude\settings.json'
if (Test-Path $hook) {
  $hooked = (Get-Content $settings -Raw -ErrorAction SilentlyContinue) -match 'claude-deck-hook'
  if ($hooked) { Write-Step "Claude Code hook is installed and registered" }
  else { Write-Host "  WARNING: the hook file exists but settings.json does not call it." -ForegroundColor Yellow }
} else {
  Write-Host "  WARNING: ~/.claude/hooks/claude-deck-hook.mjs is missing, so slots will have no live state." -ForegroundColor Yellow
}

# --- autostart ----------------------------------------------------------
# wscript + a one-line .vbs keeps the node console hidden. A scheduled task alone
# still flashes a window on some systems.
$launcher = Join-Path $Root 'start-hidden.vbs'
# Single-quoted here-string so PowerShell does not touch the quotes, then substitution.
# VBScript escapes a quote by DOUBLING it, and it rejects a UTF-8 BOM outright, so this
# must be written as plain ASCII. Set-Content -Encoding utf8 adds a BOM and breaks it.
$vbs = @'
' Starts the Vibe Controller with no console window.
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "__ROOT__"
sh.Run """__NODE__"" ""__ENTRY__""", 0, False
'@
$vbs = $vbs.Replace('__ROOT__', $Root).Replace('__NODE__', $node).Replace('__ENTRY__', $Entry)
[System.IO.File]::WriteAllText($launcher, $vbs, [System.Text.Encoding]::ASCII)
Write-Step "launcher written: start-hidden.vbs"

# A stale lock from a killed process would make the new instance refuse to start.
$lock = Join-Path $env:LOCALAPPDATA 'ClaudeDeck\deck.pid'
if (Test-Path $lock) { Remove-Item $lock -Force -ErrorAction SilentlyContinue }

try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop } catch {}

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$launcher`"" -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $set `
  -Description 'Claude Code control deck on the VSD N1' | Out-Null
Write-Step "scheduled task '$TaskName' registered (at logon)"

if (-not $NoStart) {
  Get-DeckProcess | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 800
  Start-ScheduledTask -TaskName $TaskName
  Start-Sleep -Seconds 3
  $up = Get-DeckProcess
  if ($up) { Write-Step "started (pid $($up.ProcessId))" }
  else { Write-Host "  WARNING: it did not stay up. Check the log." -ForegroundColor Yellow }
}

Write-Host "`nDone." -ForegroundColor Green
Write-Host "  log    : $env:LOCALAPPDATA\ClaudeDeck\deck.log"
Write-Host "  config : $env:LOCALAPPDATA\ClaudeDeck\config.json"
Write-Host "  remove : powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall`n"
