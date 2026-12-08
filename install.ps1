#Requires -Version 5.1
<#
.SYNOPSIS
  Kraken installer bootstrap for Windows.
.DESCRIPTION
  Finds Node.js (>= 20), optionally installs it via winget, refreshes PATH from
  the machine + user environment, then hands off to tui\index.mjs.
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 --dry-run
.EXAMPLE
  .\install.ps1 -InstallNode
#>
$ErrorActionPreference = 'Stop'

function Show-Help {
  @'
Kraken installer (Windows bootstrap)

Usage:
  .\install.ps1 [installer options]

Bootstrap options:
  -InstallNode     install Node.js LTS with winget when node is missing
  -Help            show this help

Every other option is forwarded to tui\index.mjs:
  --dry-run, --yes, --home <dir>, --config-dir <dir>, --report <path>,
  --verify-manifest, --rollback [--force], --doctor, --print-plan,
  --no-color, --bridge-webhook <route>, --version, --help
'@ | Write-Host
}

function Update-Path {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $parts = @($machine, $user) | Where-Object { $_ }
  $env:Path = ($parts -join ';')
}

$installNode = $false
$forward = New-Object System.Collections.Generic.List[string]
foreach ($a in $args) {
  if ($a -in @('-InstallNode', '--install-node')) { $installNode = $true }
  elseif ($a -in @('-Help', '--help', '-h', '/?')) { Show-Help; exit 0 }
  else { $forward.Add($a) }
}

Update-Path
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Host '[!!] Node.js is not installed (Node >= 20 is required).'
  Write-Host '     Install it with: winget install --id OpenJS.NodeJS.LTS -e'
  if ($installNode) {
    Write-Host '[>>] installing Node.js LTS via winget...'
    & winget install --id OpenJS.NodeJS.LTS -e --silent
    Update-Path
    $node = Get-Command node -ErrorAction SilentlyContinue
  }
  if (-not $node) {
    Write-Host '[!!] Still no node on PATH. Install Node >= 20 and re-run.'
    exit 1
  }
}

$entry = Join-Path $PSScriptRoot 'tui\index.mjs'
if (-not (Test-Path $entry)) {
  Write-Host "[!!] missing $entry"
  exit 1
}

& node $entry @forward
exit $LASTEXITCODE
