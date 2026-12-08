@echo off
rem Kraken installer - Windows one-click launcher.
rem Double-click this file, or run it from a terminal with extra options:
rem   install.cmd --dry-run
rem   install.cmd --home C:\tmp\kh --yes
rem All arguments are forwarded to install.ps1, which finds Node >= 20 and
rem hands off to the TUI in tui\index.mjs.
setlocal
set "HERE=%~dp0"
if not exist "%HERE%install.ps1" (
  echo [X] install.ps1 not found next to install.cmd.
  echo     Extract the whole release zip, then run install.cmd from that folder.
  exit /b 1
)
where powershell >nul 2>&1
if errorlevel 1 (
  echo [X] PowerShell not found. Windows 10+ ships it as powershell.exe.
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%HERE%install.ps1" %*
set "CODE=%ERRORLEVEL%"
rem Keep the window open only when launched by double-click (no arguments).
echo.
if "%CODE%"=="0" (echo Done.) else (echo Failed with exit code %CODE%.)
if "%~1"=="" pause >nul
exit /b %CODE%
