@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
REM ============================================================================
REM Smart Screen OCR 桌面版 - Windows 一鍵啟動腳本（強制使用 Windows CRLF 換行）
REM 功能說明：
REM   1. 預設優先啟動 dist\ 下已打包之免安裝可攜版 .exe（免重裝 562MB node_modules）
REM   2. 若傳入 --dev 參數（start-win.bat --dev）或無已打包檔，則以 Electron 開發模式啟動
REM ============================================================================
cd /d "%~dp0"

set "FORCE_DEV=0"
set "DRY_CHECK=0"
if /i "%~1"=="--dev" set "FORCE_DEV=1"
if /i "%~1"=="--check" set "DRY_CHECK=1"

REM 優先尋找並啟動 dist\ 內已打包的 Windows 免安裝可攜版執行檔
if "%FORCE_DEV%"=="0" (
    set "PORTABLE_EXE="
    for %%F in ("dist\*Portable*.exe") do (
        if not defined PORTABLE_EXE set "PORTABLE_EXE=%%~fF"
    )
    if defined PORTABLE_EXE (
        echo [Smart Screen OCR] 啟動免安裝可攜版：!PORTABLE_EXE!
        if "%DRY_CHECK%"=="1" (
            echo START_WIN_CHECK_OK_PORTABLE
            exit /b 0
        )
        start "" "!PORTABLE_EXE!"
        exit /b 0
    )
)

REM 開發模式：檢查 Node.js / npm 並於缺少 node_modules 時自動補裝
echo ==================================================
echo   Smart Screen OCR 桌面版 - Windows 開發模式啟動
echo ==================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
    echo [錯誤] 找不到 Node.js，請先安裝 Node.js 22 LTS：https://nodejs.org/
    pause
    exit /b 1
)

where npm >nul 2>&1
if errorlevel 1 (
    echo [錯誤] 找不到 npm 指令，請確認已加入系統 PATH。
    pause
    exit /b 1
)

if "%DRY_CHECK%"=="1" (
    echo START_WIN_CHECK_OK_DEV
    exit /b 0
)

if not exist "node_modules" (
    echo [資訊] 偵測到尚未安裝相依套件，正在自動還原套件...
    if exist "package-lock.json" (
        call npm ci
    ) else (
        call npm install
    )
    if errorlevel 1 (
        echo [錯誤] 相依套件安裝失敗，請檢查網路連線或錯誤訊息。
        pause
        exit /b 1
    )
)

echo [啟動] 正在以開發模式開啟 Smart Screen OCR...
call npm start
if errorlevel 1 (
    echo [錯誤] 應用程式異常結束，錯誤碼：%errorlevel%
    pause
    exit /b %errorlevel%
)
