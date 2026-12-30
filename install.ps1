$ErrorActionPreference = 'Stop'

$targetDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\swarm-studio'
if (-not (Test-Path $targetDir)) {
    New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
}

foreach ($item in @('plugin.json', 'README.md')) {
    $src = Join-Path $PSScriptRoot $item
    if (Test-Path $src) {
        Copy-Item -Path $src -Destination (Join-Path $targetDir $item) -Force
    }
}

foreach ($dirName in @('assets', 'sidecars')) {
    $src = Join-Path $PSScriptRoot $dirName
    $dst = Join-Path $targetDir $dirName
    if (Test-Path $src) {
        if (-not (Test-Path $dst)) {
            New-Item -ItemType Directory -Path $dst -Force | Out-Null
        }
        Copy-Item -Path (Join-Path $src '*') -Destination $dst -Recurse -Force
    }
}

Write-Host "Swarm Studio installed/updated successfully at: $targetDir" -ForegroundColor Green
Get-ChildItem -Path $targetDir -Recurse -File | ForEach-Object {
    Write-Host ("  - " + $_.FullName.Substring($targetDir.Length + 1))
}
