@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

REM Windows 系统代理：清理继承的无效值，再读取经过 URI 校验的安全代理。
set "HTTP_PROXY="
set "HTTPS_PROXY="
set "ALL_PROXY="
set "NODE_USE_ENV_PROXY="
set "TULING_SAFE_PROXY="
for /f "usebackq delims=" %%P in (`powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\resolve-system-proxy.ps1"`) do set "TULING_SAFE_PROXY=%%P"
if defined TULING_SAFE_PROXY (
  set "HTTPS_PROXY=%TULING_SAFE_PROXY%"
  set "HTTP_PROXY=%TULING_SAFE_PROXY%"
  set "NODE_USE_ENV_PROXY=1"
)

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found.
  echo Install Node.js 22.13 or newer: https://nodejs.org/
  pause
  exit /b 1
)

node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)"
if errorlevel 1 (
  echo [ERROR] Node.js 22.13 or newer is required.
  echo Current version:
  node --version
  pause
  exit /b 1
)

if not exist "server\index.js" (
  echo [ERROR] server\index.js not found.
  echo Run this script from the Tuling project root.
  pause
  exit /b 1
)

for /f "usebackq delims=" %%V in (`node -p "require('./package.json').version"`) do set "APP_VERSION=%%V"

echo.
echo   Tuling v%APP_VERSION% starting...
echo   URL: http://127.0.0.1:3000
echo   Press Ctrl+C to stop.
echo.

start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://127.0.0.1:3000'"
node server\index.js

if errorlevel 1 (
  echo.
  echo Service exited with an error. If port 3000 is in use, change PORT in server\.env.
  pause
)
