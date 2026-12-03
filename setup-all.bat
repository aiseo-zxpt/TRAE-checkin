@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ============================================
echo   Trae Daily Check-in - All in One Setup
echo ============================================
echo.

rem ---- portable check: a network share cannot host SYSTEM tasks ----
echo %~dp0 | findstr /b "\\\\" >nul
if not errorlevel 1 (
  echo [WARN] This folder is on a network share: %~dp0
  echo        Scheduled tasks running as SYSTEM cannot reach a share.
  echo        Copy the folder to a local drive first, e.g. D:\trae-checkin\
  echo.
  choice /C YN /M "Continue anyway"
  if errorlevel 2 exit /b 1
)

rem ---- admin check: schtasks needs it on most machines ----
net session >nul 2>&1
if errorlevel 1 (
  echo [INFO] Administrator rights are required to register the daily task.
  echo        A UAC prompt will appear - click "Yes"; the setup continues there.
  echo        To run the check-in only, without registering anything, use run-checkin.bat.
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

rem ---- [1/4] files ----
echo [1/4] Checking files ...
for %%F in (checkin.js run-checkin.bat install-task.bat task.xml) do (
  if not exist "%~dp0%%F" (
    echo [ERROR] %%F is missing. Put all files in the same folder.
    pause
    exit /b 1
  )
)
echo       OK: checkin.js, run-checkin.bat, install-task.bat, task.xml

rem ---- [2/4] node ----
echo.
echo [2/4] Checking Node.js ...
call :ensure_node
if errorlevel 1 (
  echo.
  echo [ERROR] Node.js is not usable.
  echo         Install Node.js 18+ manually: https://nodejs.org/
  echo         Then run setup-all.bat again.
  pause
  exit /b 1
)

rem ---- [3/4] test run ----
echo.
echo [3/4] Running one check-in to verify ...
echo.
call "%~dp0run-checkin.bat"
set "RC=%errorlevel%"
echo.
if "%RC%"=="0" goto testok
echo [WARN] Check-in returned exit code %RC%.
echo        Registering the tasks anyway means they will fail every time.
echo.
choice /C YN /M "Register the scheduled tasks anyway"
if errorlevel 2 (
  echo [SKIP] Tasks not registered. Fix the output above and run again.
  pause
  exit /b 1
)
goto register

:testok
echo [OK] Check-in succeeded (exit 0).

rem ---- [4/4] register ----
:register
echo.
echo [4/4] Registering scheduled tasks ...
echo.
call "%~dp0install-task.bat" /nopause
if errorlevel 1 (
  echo [WARN] Task registration did not complete. See the messages above.
  pause
  exit /b 1
)

echo.
echo ============================================
echo   Done.
echo   Folder   : %~dp0
echo   Log      : %~dp0checkin.log
echo              (%ProgramData%\TraeCheckin\checkin.log if the folder is read-only)
echo              rotates at 256 KB, keeps checkin.log.1 and .2
echo   Task     : TraeDailyCheckin  SYSTEM
echo              00:05 / 04:05 / 08:05 / 12:05 / 16:05 / 20:05
echo              + at logon of any user ^(30s delay^)
echo              + at workstation unlock ^(10s delay^)
echo ============================================
echo.
echo   This folder is portable: copy it to any Windows machine and run
echo   setup-all.bat once. Trae must be installed and logged in there.
echo.
pause
exit /b 0

rem ============================================================
rem  :ensure_node  -  make sure node 18+ is visible in THIS window
rem  Returns 0 on success, 1 on failure.
rem ============================================================
:ensure_node
where node >nul 2>nul
if not errorlevel 1 goto :node_version

echo       Node.js not found. Trying winget ...
where winget >nul 2>nul
if errorlevel 1 (
  echo       winget is not available, using the official MSI instead ...
  call :install_node_msi
  if errorlevel 1 exit /b 1
  goto :node_pickup
)
winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
if errorlevel 1 (
  echo       winget failed, using the official MSI instead ...
  call :install_node_msi
  if errorlevel 1 exit /b 1
)

:node_pickup
echo.
echo       Picking up the new Node.js installation in this window ...
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "PATH=%ProgramFiles(x86)%\nodejs;%PATH%"
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"

where node >nul 2>nul
if errorlevel 1 (
  echo [NOTE] Node.js is installed, but this window still cannot see it.
  echo        Close this window completely, then run setup-all.bat again.
  exit /b 1
)

:node_version
for /f "delims=" %%v in ('node -v') do echo       Node.js %%v
node -e "process.exit(typeof fetch==='function'&&typeof AbortSignal.timeout==='function'?0:1)" >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 18+ required ^(global fetch + AbortSignal.timeout^).
  echo         Current version:
  node -v
  exit /b 1
)
exit /b 0

rem ============================================================
rem  :install_node_msi  -  no winget? download the LTS MSI ourselves.
rem  Works on machines without the Microsoft Store / App Installer.
rem ============================================================
:install_node_msi
set "NODE_ARCH=x64"
if /i not "%PROCESSOR_ARCHITECTURE%"=="AMD64" if /i not "%PROCESSOR_ARCHITECTURE%"=="x86_64" set "NODE_ARCH=x86"
set "MSI=%TEMP%\node-lts-%RANDOM%.msi"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue';try{$j=Invoke-RestMethod 'https://nodejs.org/dist/index.json' -UseBasicParsing; $v=($j | Where-Object {$_.lts} | Select-Object -First 1).version; if(-not $v){exit 1}; $u='https://nodejs.org/dist/'+$v+'/node-'+$v+'-%NODE_ARCH%.msi'; Invoke-WebRequest $u -OutFile '%MSI%' -UseBasicParsing}catch{exit 1}"
if errorlevel 1 (
  echo [ERROR] Could not download Node.js. Check the network or a proxy.
  exit /b 1
)
echo       Installing %MSI% silently ...
start /wait "" msiexec /i "%MSI%" /qn /norestart
set "MSI_RC=%errorlevel%"
del /f /q "%MSI%" >nul 2>nul
if not "%MSI_RC%"=="0" if not "%MSI_RC%"=="3010" (
  echo [ERROR] msiexec failed with code %MSI_RC%.
  exit /b 1
)
exit /b 0
