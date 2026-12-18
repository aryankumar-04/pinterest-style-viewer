@echo off
setlocal
cd /d "%~dp0"

powershell -NoProfile -Command "try { $r = Invoke-RestMethod -Uri 'http://127.0.0.1:4545/api/health' -TimeoutSec 2; if ($r.ok) { exit 0 } else { exit 1 } } catch { exit 1 }"
if %errorlevel% equ 0 (
  start "" "http://127.0.0.1:4545"
  exit /b 0
)

if not exist "node_modules\express" goto do_install
if not exist "node_modules\sharp" goto do_install
goto check_build

:do_install
echo Installing dependencies...
call npm install
if errorlevel 1 (
  echo Failed to install dependencies.
  exit /b 1
)

:check_build
powershell -NoProfile -Command "$dist = 'dist\index.html'; if (-not (Test-Path $dist)) { exit 1 }; $distTime = (Get-Item $dist).LastWriteTimeUtc; $newer = @(); if (Test-Path 'src') { $newer += Get-ChildItem -Path 'src' -Recurse -File | Where-Object { $_.LastWriteTimeUtc -gt $distTime } }; foreach ($f in @('index.html', 'package.json')) { if ((Test-Path $f) -and ((Get-Item $f).LastWriteTimeUtc -gt $distTime)) { $newer += Get-Item $f } }; if ($newer.Count -gt 0) { exit 1 } else { exit 0 }"
if errorlevel 1 (
  echo Building Mosaic...
  call npm run build
  if errorlevel 1 (
    echo Build failed.
    exit /b 1
  )
)

echo Starting Mosaic server at http://127.0.0.1:4545 ...
powershell -NoProfile -Command "Start-Process -FilePath 'node' -ArgumentList 'server/index.mjs' -WorkingDirectory '%CD%' -WindowStyle Hidden"

powershell -NoProfile -Command "for ($i = 0; $i -lt 60; $i++) { try { $r = Invoke-RestMethod -Uri 'http://127.0.0.1:4545/api/health' -TimeoutSec 1; if ($r.ok) { exit 0 } } catch {}; Start-Sleep -Milliseconds 250 }; exit 1"
if errorlevel 1 (
  echo Warning: Mosaic server did not respond on http://127.0.0.1:4545 in time.
  exit /b 1
)

start "" "http://127.0.0.1:4545"

endlocal
exit /b 0
