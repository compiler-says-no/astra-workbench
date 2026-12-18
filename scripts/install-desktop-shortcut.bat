@echo off
chcp 65001 >nul
rem 在桌面创建「Astra 工作台」快捷方式；传入 autostart 参数时同时加入开机启动
set "ROOT=%~dp0.."
for %%I in ("%ROOT%") do set "ROOT=%%~fI"
set "VBS=%ROOT%\start-hidden.vbs"
if not exist "%VBS%" (
  echo 找不到 %VBS%
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ws = New-Object -ComObject WScript.Shell; $desk = [Environment]::GetFolderPath('Desktop'); $lnk = $ws.CreateShortcut((Join-Path $desk 'Astra 工作台.lnk')); $lnk.TargetPath = 'wscript.exe'; $lnk.Arguments = '\"' + '%VBS%' + '\"'; $lnk.WorkingDirectory = '%ROOT%'; $lnk.Description = 'Astra 工作台 - 本地 AI Agent'; $lnk.IconLocation = 'shell32.dll,220'; $lnk.Save(); Write-Output ('已创建桌面快捷方式：' + (Join-Path $desk 'Astra 工作台.lnk')); if ('%~1' -eq 'autostart') { $startup = [Environment]::GetFolderPath('Startup'); $l2 = $ws.CreateShortcut((Join-Path $startup 'Astra 工作台.lnk')); $l2.TargetPath = 'wscript.exe'; $l2.Arguments = '\"' + '%VBS%' + '\"'; $l2.WorkingDirectory = '%ROOT%'; $l2.WindowStyle = 7; $l2.Save(); Write-Output '已加入开机启动' }"
if errorlevel 1 (
  echo 创建快捷方式失败。
  pause
  exit /b 1
)
echo 提示：现在也可以打开 Edge / Chrome 访问 http://127.0.0.1:3210 ，在地址栏右侧点「安装 Astra 工作台」把它安装成独立桌面应用（PWA）。
pause