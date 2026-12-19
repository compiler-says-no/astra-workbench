@echo off
chcp 65001 >nul
cd /d "%~dp0"
if "%ASTRA_BRIDGE_PORT%"=="" (set BRIDGE_PORT=18791) else (set BRIDGE_PORT=%ASTRA_BRIDGE_PORT%)

curl -fsS --max-time 1 "http://127.0.0.1:%BRIDGE_PORT%/health" 2>nul | findstr /C:"\"name\":\"astra-bridge\"" >nul
if not errorlevel 1 (
  echo Astra Bridge 已在运行：http://127.0.0.1:%BRIDGE_PORT%/mcp
  pause
  exit /b 0
)

where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js（需要 ^>= 18）。
  echo 请先安装 Node.js，或直接打开「Astra 工作台」App（会自动启动 Astra Bridge）。
  pause
  exit /b 1
)

echo 启动 Astra Bridge：http://127.0.0.1:%BRIDGE_PORT%/mcp
echo （保持本窗口打开；按 Ctrl+C 停止。启动 Astra 工作台 App 时也会自动启动）
node bridge\bin\astra-bridge.js serve --port %BRIDGE_PORT%
pause
