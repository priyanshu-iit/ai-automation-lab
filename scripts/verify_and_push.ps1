param(
    [Parameter(Mandatory = $true)]
    [string]$Message
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

Write-Host "Running TypeScript tests..."
npm test
if ($LASTEXITCODE -ne 0) {
    throw "TypeScript tests failed. Aborting commit."
}

$pyTests = Get-ChildItem -Path "$root\tools\python" -Filter "test_*.py" -Recurse -ErrorAction SilentlyContinue
if ($pyTests.Count -gt 0) {
    Write-Host "Running Python tests..."
    python -m unittest discover -s tools/python -p "test_*.py"
    if ($LASTEXITCODE -ne 0) {
        throw "Python tests failed. Aborting commit."
    }
}

$status = git status --porcelain
if (-not $status) {
    Write-Host "No changes to commit."
    exit 0
}

git add -A
git commit -m $Message
if ($LASTEXITCODE -ne 0) {
    throw "git commit failed."
}

$hasOrigin = (git remote) -contains "origin"
if ($hasOrigin) {
    Write-Host "Pushing to origin main..."
    git push origin main
    if ($LASTEXITCODE -ne 0) {
        throw "git push failed."
    }
} else {
    Write-Host "Committed locally. Add remote 'origin' (e.g. via gh repo create) to push."
}
