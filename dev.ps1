$ErrorActionPreference = 'Stop'

$port = if ($env:PORT) { $env:PORT } else { '4789' }
$entry = Join-Path $PSScriptRoot 'sidecars\swarm_studio\main.mjs'

Write-Host "Starting Swarm Studio standalone preview on http://127.0.0.1:$port" -ForegroundColor Cyan
$env:PORT = $port
node $entry --standalone
