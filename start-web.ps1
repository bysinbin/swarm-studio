param(
  [int]$Port = 4789,
  [switch]$Lan,
  [string]$Token = "",
  [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'
$entry = Join-Path $PSScriptRoot 'sidecars\swarm_studio\main.mjs'
$argsList = @($entry, '--web', '--port', "$Port")
if ($Lan) { $argsList += '--lan' }
if ($Token) { $argsList += @('--token', $Token) }
if (-not $NoOpen -and -not $Lan) { $argsList += '--open' }

Write-Host "Starting Swarm Studio Web App on port $Port..." -ForegroundColor Cyan
& node @argsList
