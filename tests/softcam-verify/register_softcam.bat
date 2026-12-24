@echo off
REM Register Softcam x64 DLL to Windows Registry
REM This requires Administrator privileges

echo ========================================
echo Softcam x64 Registration
echo ========================================
echo.
echo This will register softcam.dll to the system registry
echo so that camera applications can detect it.
echo.
echo Note: This requires Administrator privileges.
echo.

set "DLL_PATH=%~dp0..\..\resources\softcam\softcam.dll"

if not exist "%DLL_PATH%" (
    echo ERROR: softcam.dll not found at:
    echo %DLL_PATH%
    echo.
    pause
    exit /b 1
)

echo DLL Path: %DLL_PATH%
echo.
echo Registering...

regsvr32 /s "%DLL_PATH%"

if %ERRORLEVEL% EQU 0 (
    echo.
    echo SUCCESS: Softcam x64 registered successfully!
    echo.
    echo You can now use 'DirectShow Softcam' in camera applications.
) else (
    echo.
    echo ERROR: Registration failed with error code %ERRORLEVEL%
    echo.
    echo Make sure you are running this script as Administrator.
)

echo.
pause
