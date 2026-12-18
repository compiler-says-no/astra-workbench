@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem 用法：
rem   双击运行            默认个人订阅（Copilot Pro+ / Max）
rem   start-copilot.bat business    公司 Copilot Business
rem   start-copilot.bat enterprise  公司 Copilot Enterprise

set "PATH=%APPDATA%\npm;%PATH%"
set "ACCOUNT=%~1"
if "%ACCOUNT%"=="" set "ACCOUNT=individual"
set "PORT=4141"

where node >nul 2>nul
if errorlevel 1 (
  echo 未检测到 Node.js，请先安装 Node.js 18 或更高版本：https://nodejs.org/
  echo 安装完成后重新打开本窗口再运行本脚本。
  pause
  exit /b 1
)

where copilot-api >nul 2>nul
if errorlevel 1 (
  echo 未检测到 copilot-api，正在全局安装（npm install -g copilot-api）...
  call npm install -g copilot-api
  if errorlevel 1 (
    echo.
    echo 安装失败：请检查网络或公司 npm 代理设置后重试。
    pause
    exit /b 1
  )
)

echo 正在启动 GitHub Copilot 本地代理（账号类型：%ACCOUNT%，端口：%PORT%）
echo 首次运行会显示一个设备码：请用浏览器打开 https://github.com/login/device 并输入该码完成授权。
echo 保持本窗口不要关闭；授权完成后，回到 Astra 工作台选择「GitHub Copilot」即可。
echo.
call copilot-api start --account-type "%ACCOUNT%" --port %PORT%
if errorlevel 1 pause