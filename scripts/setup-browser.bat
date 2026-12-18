@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo 正在为 Astra 工作台安装可选的浏览器自动化（Playwright）...
echo 需要联网下载约 150MB，请耐心等待。
call npm install playwright
if errorlevel 1 (
  echo 安装 playwright 失败，请检查网络或 npm 代理设置。
  pause
  exit /b 1
)
call npx playwright install chromium
if errorlevel 1 (
  echo 下载 Chromium 失败，请检查网络后重试。
  pause
  exit /b 1
)
echo.
echo 安装完成！重新启动工作台（start.bat）后，设置里会显示「浏览器自动化：已启用」。
pause