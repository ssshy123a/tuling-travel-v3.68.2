# 途灵本地启动脚本（PowerShell）
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

Remove-Item Env:HTTP_PROXY, Env:HTTPS_PROXY, Env:ALL_PROXY, Env:NODE_USE_ENV_PROXY -ErrorAction SilentlyContinue
$safeProxy = & (Join-Path $PSScriptRoot 'scripts\resolve-system-proxy.ps1')
if ($safeProxy) {
  $env:HTTPS_PROXY = [string]$safeProxy
  $env:HTTP_PROXY = [string]$safeProxy
  $env:NODE_USE_ENV_PROXY = '1'
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "[ERROR] Node.js not found. Install Node.js 22.13 or newer: https://nodejs.org/" -ForegroundColor Red
  Read-Host "Press Enter to exit"
  exit 1
}

& node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)"
if ($LASTEXITCODE -ne 0) {
  Write-Host "[ERROR] Node.js 22.13 or newer is required." -ForegroundColor Red
  Write-Host "Current version: $(& node --version)" -ForegroundColor Red
  Read-Host "Press Enter to exit"
  exit 1
}

if (-not (Test-Path "server\index.js")) {
  Write-Host "[ERROR] server\index.js not found. Run this script from the Tuling project root." -ForegroundColor Red
  Read-Host "Press Enter to exit"
  exit 1
}

$appVersion = (Get-Content (Join-Path $PSScriptRoot 'package.json') -Raw | ConvertFrom-Json).version
Write-Host ""
Write-Host " Tuling v$appVersion starting..." -ForegroundColor Cyan
Write-Host " URL: http://127.0.0.1:3000" -ForegroundColor Cyan
Write-Host " Press Ctrl+C to stop." -ForegroundColor DarkGray
Write-Host ""

Start-Process powershell -WindowStyle Hidden -ArgumentList "-NoProfile", "-Command", "Start-Sleep -Seconds 2; Start-Process 'http://127.0.0.1:3000'"
node server/index.js
