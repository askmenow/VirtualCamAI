@echo off
REM Unregister Softcam x64 DLL from Windows Registry
REM This requires Administrator privileges

echo ========================================
echo Softcam x64 Unregistration
echo ========================================
echo.
echo This will unregister softcam.dll from the system registry.
echo.
echo Note: This requires Administrator privileges.
echo.

set "DLL_PATH=%~dp0..\..\resources\softcam\softcam.dll"

if not exist "%DLL_PATH%" (
    echo WARNING: softcam.dll not found at:
    echo %DLL_PATH%
    echo.
    echo Will try to unregister anyway using registry path...
    echo.
)

echo DLL Path: %DLL_PATH%
echo.
echo Unregistering...

regsvr32 /u /s "%DLL_PATH%"

if %ERRORLEVEL% EQU 0 (
    echo.
    echo SUCCESS: Softcam x64 unregistered successfully!
) else (
    echo.
    echo WARNING: Unregistration returned error code %ERRORLEVEL%
    echo The DLL may not have been registered, or already unregistered.
)

echo.
pause
