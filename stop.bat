@echo off
setlocal
cd /d "%~dp0"

powershell -NoProfile -Command "try { Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4545/api/shutdown' -TimeoutSec 3 | Out-Null } catch {}"

powershell -NoProfile -Command "for ($i = 0; $i -lt 20; $i++) { $c = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 4545 -State Listen -ErrorAction SilentlyContinue; if (-not $c) { exit 0 }; Start-Sleep -Milliseconds 150 }; exit 1"
if %errorlevel% equ 0 (
  echo Mosaic server stopped.
  exit /b 0
)

powershell -NoProfile -Command "$pidFile = Join-Path $env:APPDATA 'Mosaic\server.pid'; if (Test-Path $pidFile) { $p = (Get-Content $pidFile -Raw).Trim(); if ($p -match '^\d+$') { Stop-Process -Id ([int]$p) -Force -ErrorAction SilentlyContinue }; Remove-Item $pidFile -Force -ErrorAction SilentlyContinue }; $conns = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 4545 -State Listen -ErrorAction SilentlyContinue; foreach ($c in $conns) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue }"

echo Mosaic server stopped.
endlocal
exit /b 0
