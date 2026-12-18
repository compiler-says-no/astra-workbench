@echo off
chcp 65001 >nul
cd /d "%~dp0.."

echo 将构建 Windows 免安装版（zip）；如果已安装 NSIS，还会生成安装向导（setup.exe）。
where node >nul 2>nul
if errorlevel 1 (
  echo 没有找到 Node.js，请先安装 Node.js 18 或更高版本。
  pause
  exit /b 1
)
if not exist node_modules (
  echo 正在安装构建依赖 Electron...
  call npm install
  if errorlevel 1 (
    echo npm install 失败，请检查网络或代理。
    pause
    exit /b 1
  )
)
node scripts/build-desktop.js win
if errorlevel 1 (
  echo 构建失败。
  pause
  exit /b 1
)
echo 产物在 dist 目录中。
pause