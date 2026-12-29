$ErrorActionPreference = 'Stop'
$manifest = Join-Path $PSScriptRoot 'rust\Cargo.toml'
Write-Host "Building Swarm Studio native Rust binary (release)..." -ForegroundColor Cyan
& cargo build --release --manifest-path $manifest
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$exe = Join-Path $PSScriptRoot 'rust\target\release\swarm-studio.exe'
if (Test-Path $exe) {
    $mb = [math]::Round((Get-Item $exe).Length / 1MB, 2)
    Write-Host "Built successfully: $exe ($mb MB)" -ForegroundColor Green
}
