#!/bin/bash
# 一键启动 Astra Bridge（OpenSkydive 风格的多 Agent 电脑操作 MCP 服务）
# 说明：启动 Astra 工作台 App 时也会自动启动 Bridge；如果 Bridge 已在运行，本脚本直接提示并退出。
cd "$(dirname "$0")" || exit 1
PORT="${ASTRA_BRIDGE_PORT:-18791}"

if curl -fsS --max-time 1 "http://127.0.0.1:${PORT}/health" 2>/dev/null | grep -q '"name":"astra-bridge"'; then
  echo "Astra Bridge 已在运行：http://127.0.0.1:${PORT}/mcp"
  exit 0
fi

NODE_BIN="${ASTRA_NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then
  for c in node /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if command -v "$c" >/dev/null 2>&1; then NODE_BIN="$c"; break; fi
  done
fi
if [ -z "$NODE_BIN" ]; then
  echo "未找到 Node.js（需要 >= 18）。"
  echo "请先安装 Node.js，或直接打开「Astra 工作台」App（会自动启动 Astra Bridge）。"
  read -r -p "按回车退出…" _ || true
  exit 1
fi

echo "启动 Astra Bridge：http://127.0.0.1:${PORT}/mcp"
echo "（保持本窗口打开；按 Ctrl+C 停止。启动 Astra 工作台 App 时也会自动启动）"
exec "$NODE_BIN" bridge/bin/astra-bridge.js serve --port "$PORT"
