# Install (or remove) the two lane-health scheduled tasks.
#
#   OpenCode-LaneWatch  every 5 minutes  lane-watch.py --interrupt --quiet
#   OpenCode-LaneDaily  daily at 07:00    lane-daily-check.py
#
# Both run through cmd.exe so the log redirection works, and both append to
# state/lane/*.log in the OpenCode config dir. Re-running is safe: an existing
# task is replaced, never duplicated.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-lane-tasks.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-lane-tasks.ps1 -Remove
#
# Python is resolved from `py -3` first, then `python`, then the known
# per-user install path. When no Python is found nothing is created and the
# script still exits 0 with a warning.

[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$ConfigDir = $(if ($env:OPENCODE_CONFIG_DIR) { $env:OPENCODE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.config\opencode' }),
  [switch]$Remove,
  [switch]$SkipWatch
)

$ErrorActionPreference = 'Stop'

$tasks = @(
  [pscustomobject]@{ Name = 'OpenCode-LaneWatch'; Script = 'lane-watch.py'; Args = '--interrupt --quiet'; Log = 'watch.log'; Every5Minutes = $true },
  [pscustomobject]@{ Name = 'OpenCode-LaneDaily'; Script = 'lane-daily-check.py'; Args = ''; Log = 'daily.log'; Every5Minutes = $false; At = '07:00' },
  # Before the 09:00 digest: what models are new, kept in state/model-watch.json
  # (deduped) and curator/inbox.jsonl, so Kraken knows them without re-reading.
  [pscustomobject]@{ Name = 'OpenCode-ModelWatch'; Script = 'model-watch.py'; Args = ''; Log = 'model-watch.log'; Every5Minutes = $false; At = '08:50' }
)

if (-not (Get-Command Register-ScheduledTask -ErrorAction SilentlyContinue)) {
  Write-Warning 'Task Scheduler cmdlets are unavailable; no lane tasks were changed.'
  exit 0
}

if ($Remove) {
  foreach ($t in $tasks) {
    if (Get-ScheduledTask -TaskName $t.Name -ErrorAction SilentlyContinue) {
      Unregister-ScheduledTask -TaskName $t.Name -Confirm:$false
      Write-Host "removed $($t.Name)"
    } else {
      Write-Host "$($t.Name) is not installed"
    }
  }
  exit 0
}

function Resolve-Python {
  if (Get-Command py -ErrorAction SilentlyContinue) {
    try {
      $exe = (& py -3 -c "import sys; print(sys.executable)" 2>$null | Select-Object -First 1)
      if ($LASTEXITCODE -eq 0 -and $exe -and (Test-Path -LiteralPath "$exe".Trim())) { return "$exe".Trim() }
    } catch { }
  }
  $python = Get-Command python -ErrorAction SilentlyContinue
  if ($python) { return $python.Source }
  $known = Join-Path $env:USERPROFILE 'AppData\Local\Programs\Python\Python314\python.exe'
  if (Test-Path -LiteralPath $known) { return $known }
  return $null
}

$python = Resolve-Python
if (-not $python) {
  Write-Warning 'python not found (tried py -3, python and the known per-user install path); no lane tasks were created.'
  exit 0
}

foreach ($t in $tasks) {
  if ($t.Every5Minutes -and $SkipWatch) {
    Write-Host "skipped $($t.Name) (-SkipWatch: no every-5-minute task wanted)"
    continue
  }
  $scriptPath = Join-Path $ConfigDir ('scripts\' + $t.Script)
  $logPath = Join-Path $ConfigDir ('state\lane\' + $t.Log)
  $extra = if ($t.Args) { "$($t.Args)" } else { '' }
  # wscript + lane-hidden.vbs: no console window. A task that calls cmd.exe
  # directly flashes a black window every time it fires, which is unusable.
  $hidden = Join-Path $ConfigDir 'scripts\lane-hidden.vbs'
  if (-not (Test-Path -LiteralPath $hidden)) {
    throw "lane-hidden.vbs missing next to the scripts; reinstall the harness files."
  }
  $command = '//B //Nologo "{0}" "{1}" "{2}" "{3}" "{4}"' -f $hidden, $python, $scriptPath, $extra, $logPath
  $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument $command
  if ($t.Every5Minutes) {
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
    $schedule = 'every 5 minutes'
  } else {
    $at = if ($t.At) { $t.At } else { '07:00' }
    $trigger = New-ScheduledTaskTrigger -Daily -At $at
    $schedule = "daily at $at"
  }
  if ($PSCmdlet.ShouldProcess($t.Name, 'Register scheduled task')) {
    Register-ScheduledTask -TaskName $t.Name -Action $action -Trigger $trigger -Force | Out-Null
    Write-Host "registered $($t.Name) ($schedule)"
  }
  Write-Host "  $command"
}
