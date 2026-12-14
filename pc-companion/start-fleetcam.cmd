@echo off
REM FleetCam launcher — double-click this (or a shortcut to it) to start the
REM gateway. It opens the native window; there is no URL to remember.
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Node.js 20 or newer is required.
  echo   Install it from https://nodejs.org  then run this again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo   First run: installing dependencies...
  call npm install --omit=dev
  if errorlevel 1 ( echo   npm install failed. & pause & exit /b 1 )
)

if not exist "bin\mediamtx.exe" (
  echo   Fetching MediaMTX and ffmpeg...
  call npm run provision
)

echo   Starting FleetCam...
call npm start
if errorlevel 1 pause
