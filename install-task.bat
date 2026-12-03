@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem ============================================================
rem  install-task.bat
rem
rem  Registers ONE task: TraeDailyCheckin
rem    trigger 1  daily 00:05, repeat every 4h for 20h
rem               -> 00:05 / 04:05 / 08:05 / 12:05 / 16:05 / 20:05
rem    trigger 2  at logon of any user, 30s delay
rem    trigger 3  at workstation unlock, 10s delay
rem    principal  SYSTEM (runs with nobody logged in)
rem
rem  The task definition lives in task.xml; this script only fills
rem  in the paths, so you can open task.xml and read exactly what
rem  gets registered.
rem
rem  Everything from earlier versions (TraeDailyCheckinBoot,
rem  TraeDailyCheckinLogon, Startup shortcut, profile.txt) is
rem  removed, so you end up with a single task.
rem ============================================================

set "TASK=TraeDailyCheckin"
set "BAT=%~dp0run-checkin.bat"
set "XMLSRC=%~dp0task.xml"
set "XMLTMP=%TEMP%\TraeDailyCheckin.xml"

net session >nul 2>&1
if errorlevel 1 (
  echo [INFO] Administrator rights are required to register the task.
  echo        A UAC prompt will appear - please click "Yes".
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList '%*' -Verb RunAs"
  exit /b 0
)

if not exist "%BAT%" (
  echo [ERROR] run-checkin.bat not found next to this file.
  if /i not "%~1"=="/nopause" pause
  exit /b 1
)
if not exist "%XMLSRC%" (
  echo [ERROR] task.xml not found next to this file.
  if /i not "%~1"=="/nopause" pause
  exit /b 1
)

echo.
echo [1/4] Removing the old extra hooks ...
schtasks /Delete /TN "TraeDailyCheckinBoot" /F >nul 2>nul
if not errorlevel 1 echo       removed TraeDailyCheckinBoot
schtasks /Delete /TN "TraeDailyCheckinLogon" /F >nul 2>nul
if not errorlevel 1 echo       removed TraeDailyCheckinLogon
powershell -NoProfile -Command "$p=[IO.Path]::Combine([Environment]::GetFolderPath('CommonStartup'),'TraeDailyCheckin.lnk'); if(Test-Path $p){Remove-Item $p -Force; '       removed startup shortcut'}" 2>nul
if exist "%~dp0profile.txt" (
  del /f /q "%~dp0profile.txt" >nul 2>nul
  echo       removed old profile.txt
)

echo.
echo [2/4] Building the task definition ...
powershell -NoProfile -Command "$x=Get-Content -LiteralPath '%~dp0task.xml' -Raw; $x=$x.Replace('__COMMAND__',[System.Security.SecurityElement]::Escape('%~dp0run-checkin.bat')); $x=$x.Replace('__WORKDIR__',[System.Security.SecurityElement]::Escape('%~dp0')); [IO.File]::WriteAllText('%XMLTMP%',$x,[Text.Encoding]::Unicode)"
if errorlevel 1 (
  echo [ERROR] Could not build the XML from task.xml.
  if /i not "%~1"=="/nopause" pause
  exit /b 1
)
echo       OK

echo.
echo [3/4] Registering "%TASK%" ...
schtasks /Create /TN "%TASK%" /XML "%XMLTMP%" /F
if errorlevel 1 goto create_failed

echo.
echo [4/4] Self test: running it once now ...
schtasks /Run /TN "%TASK%" >nul 2>&1
if errorlevel 1 echo       WARN: could not start the task.
powershell -NoProfile -Command "Start-Sleep -Seconds 12" >nul 2>nul
echo.
echo Last lines of the log:
echo ---------------------------------------------
powershell -NoProfile -Command "if(Test-Path '%~dp0checkin.log'){Get-Content -LiteralPath '%~dp0checkin.log' -Tail 8}else{'no log yet'}"
echo ---------------------------------------------
echo A block ending with exit=0 above means the whole chain works.

echo.
echo [OK] Single task registered.
echo      Task      : %TASK%
echo      Runs      : 00:05 / 04:05 / 08:05 / 12:05 / 16:05 / 20:05
echo                  + at logon of any user (30s delay)
echo                  + at workstation unlock (10s delay)
echo      Principal : SYSTEM  (no login needed, no window)
echo      Log       : %~dp0checkin.log
echo.
echo Inspect it with:
echo   schtasks /Query /TN "%TASK%" /V /FO LIST
if /i not "%~1"=="/nopause" pause
exit /b 0

:create_failed
echo.
echo [ERROR] Task registration failed.
echo         Common causes: security software (360 / Huorong) blocking
echo         schtasks, or a company policy forbidding SYSTEM tasks.
echo         Try again; if it still fails, whitelist this folder.
if /i not "%~1"=="/nopause" pause
exit /b 1
