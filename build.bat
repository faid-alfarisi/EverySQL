@echo off
rem Builds EverySQL for Windows and copies the results to release\
rem
rem   build.bat            portable exe + installers (MSI and setup.exe)
rem   build.bat portable   portable exe only (faster, no installer tools needed)
rem
rem Needs Node.js 18+ and Rust (https://rustup.rs). WebView2 ships with Windows 10/11.

setlocal enabledelayedexpansion
cd /d "%~dp0"

if exist "%USERPROFILE%\.cargo\bin" set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"

where node >nul 2>nul || (echo [!] Node.js not found. Install it from https://nodejs.org & exit /b 1)
where cargo >nul 2>nul || (echo [!] Rust not found. Install it from https://rustup.rs & exit /b 1)

if not exist node_modules (
  echo === Installing npm packages ===
  call npm ci || exit /b 1
)

set "BUNDLE="
if /i "%~1"=="portable" set "BUNDLE=--no-bundle"

echo === Building EverySQL (release) ===
call npx tauri build %BUNDLE% || (echo [!] Build failed. & exit /b 1)

set "OUT=release"
if exist "%OUT%" rmdir /s /q "%OUT%"
mkdir "%OUT%"

set "T=src-tauri\target\release"
copy /y "%T%\everysql.exe" "%OUT%\EverySQL.exe" >nul || exit /b 1
if exist "%T%\bundle\msi"  copy /y "%T%\bundle\msi\*.msi"  "%OUT%\" >nul
if exist "%T%\bundle\nsis" copy /y "%T%\bundle\nsis\*.exe" "%OUT%\" >nul

echo.
echo === Done. Files in %OUT%\ ===
dir /b "%OUT%"
echo.
echo EverySQL.exe is portable: it keeps EverySQL.json next to itself, whatever the exe is called.
endlocal
