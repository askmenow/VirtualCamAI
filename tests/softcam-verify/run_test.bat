@echo off
REM Quick start script for Softcam verification test

echo ========================================
echo Softcam Verification Test
echo ========================================
echo.

REM Check if running as admin
net session >nul 2>&1
if %errorLevel% NEQ 0 (
    echo WARNING: Not running as Administrator
    echo.
    echo If Softcam is not registered yet, you need to:
    echo   1. Right-click register_softcam.bat
    echo   2. Select "Run as administrator"
    echo.
    echo Press any key to continue anyway, or Ctrl+C to exit...
    pause >nul
    echo.
)

REM Check if DLL is registered
reg query "HKEY_CLASSES_ROOT\CLSID\{4A245510-7C6A-4121-9A6F-57F7F5B5FAB2}" >nul 2>&1
if %errorLevel% EQU 0 (
    echo [OK] Softcam x64 is registered
) else (
    echo [!!] Softcam x64 is NOT registered
    echo.
    echo Please run register_softcam.bat as Administrator first!
    echo.
    pause
    exit /b 1
)

echo.
echo Starting test...
echo.

REM Run Python test
cd /d "%~dp0..\.."
.venv\Scripts\python.exe tests\softcam-verify\test_basic.py

echo.
pause
