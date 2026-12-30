@echo off
setlocal DisableDelayedExpansion
set "LOGDIR=C:\SFTP\logs"
if not exist "%LOGDIR%" mkdir "%LOGDIR%"

REM Prune old logs first, so it still happens on days the sync fails.
REM Detailed logs: keep 7 days. Transfer records (.xml, ~300 bytes each): keep 1 year.
forfiles /p "%LOGDIR%" /m "sftp-sync-*.log" /d -7 /c "cmd /c del /q @path" >nul 2>&1
forfiles /p "%LOGDIR%" /m "sftp-transfer-*.xml" /d -365 /c "cmd /c del /q @path" >nul 2>&1

REM Each invocation gets its own log and valid XML document.
set "STAMP="
for /f %%I in ('powershell.exe -NoProfile -NonInteractive -Command "Get-Date -Format yyyyMMdd-HHmmss-fff"') do set "STAMP=%%I"
if not defined STAMP exit /b 1
set "RUN=%STAMP%-%RANDOM%"
set "XML=%LOGDIR%\sftp-transfer-%RUN%.xml"
"C:\Program Files (x86)\WinSCP\WinSCP.com" ^
  /ini=nul /nointeractiveinput ^
  /script="C:\SFTP\t1-sftp-sync - 29-12.txt" ^
  /log="%LOGDIR%\sftp-sync-%RUN%.log" ^
  /xmllog="%XML%"
if errorlevel 1 exit /b 1
REM Count successful downloads in this run, independent of console language.
powershell.exe -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; $doc=New-Object System.Xml.XmlDocument; $doc.Load($env:XML); $count=@($doc.GetElementsByTagName('download') | Where-Object { $_.result.success -eq 'true' }).Count; Write-Output ('FILES_SYNCED=' + $count)"
if errorlevel 1 exit /b 1
exit /b 0
