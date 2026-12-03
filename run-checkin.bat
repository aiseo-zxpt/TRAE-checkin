@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem ============================================================
rem  run-checkin.bat  -  portable wrapper that runs checkin.js
rem
rem  Portable: every path is derived from %~dp0, so the folder can
rem  live on any drive / any machine. Nothing is hard-coded.
rem
rem  Log:  <this folder>\checkin.log   (fallback: %ProgramData%\TraeCheckin)
rem  Rotation: when the log exceeds LOG_MAX_KB it is renamed to
rem            checkin.log.1 (.1 -> .2, oldest dropped). Two backups
rem            are kept, so the total never grows past ~3x LOG_MAX_KB.
rem
rem  Format:
rem    ----- 2026-11-30 00:05:12 start -----
rem    == Trae Work check-in ==
rem    ...
rem    ----- 2026-11-30 00:05:14 exit=0 -----
rem ============================================================

rem ---- tunables ----
set "LOG_MAX_KB=256"

set "OUT=%TEMP%\trae_checkin_out.txt"

rem ---- pick a writable log location ----
rem SYSTEM can write to Program Files, but a plain user cannot, and a
rem read-only share cannot be written by anyone. Fall back to ProgramData.
set "LOG=%~dp0checkin.log"
if exist "%~dp0.wtest" del /f /q "%~dp0.wtest" >nul 2>nul
2>nul echo x>"%~dp0.wtest"
if not exist "%~dp0.wtest" goto log_fallback
del /f /q "%~dp0.wtest" >nul 2>nul
goto log_ready

:log_fallback
set "LOG=%ProgramData%\TraeCheckin\checkin.log"
if not exist "%ProgramData%\TraeCheckin" mkdir "%ProgramData%\TraeCheckin" >nul 2>nul
if not exist "%ProgramData%\TraeCheckin" set "LOG=%TEMP%\trae_checkin.log"

:log_ready

rem ---- timestamp via node (locale independent) ----
set "TS="
for /f "delims=" %%T in ('node -e "const d=new Date(),p=n=>String(n).padStart(2,'0');console.log(d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds()))" 2^>nul') do set "TS=%%T"
if not defined TS set "TS=no-timestamp"

rem ---- rotate before appending (keeps the log from growing forever) ----
set /a LOG_MAX_BYTES=%LOG_MAX_KB%*1024
if exist "%LOG%" for %%F in ("%LOG%") do if %%~zF GEQ %LOG_MAX_BYTES% call :rotate

if not exist "%LOG%" 2>nul echo.>"%LOG%"
echo ----- %TS% start ----->>"%LOG%" 2>nul

rem ---- environment checks (their failures are logged too) ----
where node >nul 2>nul
if errorlevel 1 (
  rem PATH in a scheduled-task window can lag behind a fresh install
  if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
  if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "PATH=%ProgramFiles(x86)%\nodejs;%PATH%"
  if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"
)
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found in PATH.
  echo         Install Node.js 18 or later: https://nodejs.org/
  echo ----- %TS% exit=1 ^(node not found^) ----->>"%LOG%"
  exit /b 1
)

node -e "process.exit(typeof fetch==='function'&&typeof AbortSignal.timeout==='function'?0:1)" >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 18+ required ^(global fetch + AbortSignal.timeout^).
  node -v
  echo ----- %TS% exit=1 ^(node too old^) ----->>"%LOG%"
  exit /b 1
)

if not exist "%~dp0checkin.js" (
  echo [ERROR] checkin.js not found next to this file.
  echo ----- %TS% exit=1 ^(checkin.js missing^) ----->>"%LOG%"
  exit /b 1
)

rem ---- run ----
rem Optional manual override: a profile.txt next to this file forces the
rem Trae profile folder. Without it checkin.js auto-detects C:\Users\*.
set "PROFILE_ARG="
if exist "%~dp0profile.txt" for /f "usebackq delims=" %%P in ("%~dp0profile.txt") do set PROFILE_ARG=--home "%%P"

node "%~dp0checkin.js" %PROFILE_ARG% %* >"%OUT%" 2>&1
set "RC=%errorlevel%"

if exist "%OUT%" (
  type "%OUT%"
  type "%OUT%">>"%LOG%"
)
echo ----- %TS% exit=%RC% ----->>"%LOG%"

exit /b %RC%

rem ============================================================
:rotate
if exist "%LOG%.2" del /f /q "%LOG%.2" >nul 2>nul
if exist "%LOG%.1" move /y "%LOG%.1" "%LOG%.2" >nul 2>nul
move /y "%LOG%" "%LOG%.1" >nul 2>nul
goto :eof
