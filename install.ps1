$ErrorActionPreference = 'Stop'

$targetDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\swarm-studio'
if (-not (Test-Path $targetDir)) {
    New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
}

foreach ($item in @('plugin.json', 'README.md', 'assets', 'sidecars')) {
    $src = Join-Path $PSScriptRoot $item
    if (Test-Path $src) {
        Copy-Item -Path $src -Destination $targetDir -Recurse -Force
    }
}

Write-Host "Swarm Studio installed/updated successfully at: $targetDir" -ForegroundColor Green
Get-ChildItem -Path $targetDir -Recurse -File | ForEach-Object {
    Write-Host ("  - " + $_.FullName.Substring($targetDir.Length + 1))
}
