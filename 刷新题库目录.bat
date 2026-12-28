@echo off
setlocal
cd /d "%~dp0" || exit /b 1

set "defaultMode=--local"
for %%A in (%*) do (
  if "%%~A"=="--local" set "defaultMode="
  if "%%~A"=="--official" set "defaultMode="
  if "%%~A"=="--all" set "defaultMode="
)
if defined defaultMode (
  echo Scanning banks\local\ for personal banks only. Official Git files stay unchanged.
  echo Pass --official to rebuild official banks, or --all to rebuild both.
) else (
  echo Rebuilding the selected bank source ...
)

where node >nul 2>nul
if errorlevel 1 goto fallback
if not exist "scripts\build-banks.mjs" goto fallback
node "scripts\build-banks.mjs" %defaultMode% %*
if errorlevel 1 goto failed
if exist "index.html" start "" "%~dp0index.html"
exit /b 0

:fallback
echo Falling back to PowerShell ...
powershell -NoProfile -ExecutionPolicy Bypass -File "assets\build-catalog.ps1" %defaultMode% %*
if not errorlevel 1 exit /b 0

:failed
echo Build failed.
if "%~1"=="" pause
exit /b 1
