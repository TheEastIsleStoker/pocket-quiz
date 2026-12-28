@echo off
setlocal
cd /d "%~dp0" || exit /b 1

rem Pocket Quiz V2.0 - local hard-disk persistence mode (Windows)
rem Prefer Node (scripts\local-server.mjs); otherwise Python 3 (scripts\local-server.py).

if exist "scripts\local-server.mjs" (
  node --version >nul 2>nul
  if not errorlevel 1 (
    node "scripts\local-server.mjs" %*
    exit /b %errorlevel%
  )
)

if exist "scripts\local-server.py" (
  python --version >nul 2>nul
  if not errorlevel 1 (
    python "scripts\local-server.py" %*
    exit /b %errorlevel%
  )
  py -3 --version >nul 2>nul
  if not errorlevel 1 (
    py -3 "scripts\local-server.py" %*
    exit /b %errorlevel%
  )
)

echo Node.js / Python 3 not found. Opening index.html in browser-storage mode...
if exist "index.html" start "" "%~dp0index.html"
exit /b 0
