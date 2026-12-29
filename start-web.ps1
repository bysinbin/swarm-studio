param(
  [int]$Port = 4789,
  [switch]$Lan,
  [string]$Token = "",
  [switch]$NoOpen,
  [switch]$NoTray,
  [switch]$UseNode
)

$ErrorActionPreference = 'Stop'
$rustExe = Join-Path $PSScriptRoot 'rust\target\release\swarm-studio.exe'

if (-not $UseNode -and (Test-Path $rustExe)) {
  $argsList = @('--port', "$Port")
  if ($Lan) { $argsList += '--lan' }
  if ($Token) { $argsList += @('--token', $Token) }
  if ($NoOpen -or $Lan) { $argsList += '--no-open' }
  if ($NoTray) { $argsList += '--no-tray' }
  Write-Host "Starting Swarm Studio (Native Rust + Tray + agy ConPTY) on port $Port..." -ForegroundColor Cyan
  & $rustExe @argsList
  exit $LASTEXITCODE
}

$entry = Join-Path $PSScriptRoot 'sidecars\swarm_studio\main.mjs'
$argsList = @($entry, '--web', '--port', "$Port")
if ($Lan) { $argsList += '--lan' }
if ($Token) { $argsList += @('--token', $Token) }
if (-not $NoOpen -and -not $Lan) { $argsList += '--open' }

Write-Host "Starting Swarm Studio Web App (Node.js fallback) on port $Port..." -ForegroundColor Cyan
& node @argsList
