@echo off
setlocal
cd /d "%~dp0"
if not exist "%~dp0config.json" (
    echo Extrae TODOS los archivos del ZIP antes de iniciar el notificador.
    pause
    exit /b 1
)
start "" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "%~dp0notificador.ps1"
endlocal
