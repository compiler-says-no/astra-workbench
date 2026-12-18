#!/bin/zsh
# 在桌面创建「Astra 工作台.app」；传入 autostart 参数时同时安装登录自启（LaunchAgent）
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$HOME/Desktop/Astra 工作台.app"
mkdir -p "$APP/Contents/MacOS"
cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Astra 工作台</string>
  <key>CFBundleIdentifier</key><string>local.astra.workbench</string>
  <key>CFBundleVersion</key><string>0.5.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>run</string>
</dict></plist>
PLIST
cat > "$APP/Contents/MacOS/run" <<EOF
#!/bin/zsh
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
cd "$ROOT" || exit 1
exec node server.js >> "$ROOT/data-server.log" 2>&1
EOF
chmod +x "$APP/Contents/MacOS/run"
echo "已创建：$APP"

if [[ "$1" == "autostart" ]]; then
  PLIST="$HOME/Library/LaunchAgents/local.astra.workbench.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.astra.workbench</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string>
    <string>$ROOT/server.js</string>
  </array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key><dict><key>ASTRA_NO_OPEN</key><string>1</string></dict>
  <key>RunAtLoad</key><true/>
</dict></plist>
EOF
  echo "已安装登录自启：$PLIST"
fi
echo "提示：也可以打开 Chrome / Edge 访问 http://127.0.0.1:3210 ，在地址栏右侧点「安装 Astra 工作台」安装为独立应用（PWA）。"