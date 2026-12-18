#!/bin/zsh
# 启动 GitHub Copilot 本地代理（copilot-api），把 Copilot 订阅变成 OpenAI 兼容接口
# 用法：
#   ./start-copilot.command               # 个人订阅（Copilot Pro+ / Max）
#   ./start-copilot.command business      # 公司 Copilot Business
#   ./start-copilot.command enterprise    # 公司 Copilot Enterprise
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

ACCOUNT="${1:-${COPILOT_ACCOUNT_TYPE:-individual}}"
PORT="${COPILOT_PORT:-4141}"

if ! command -v copilot-api >/dev/null 2>&1; then
  echo "未找到 copilot-api，先安装：npm install -g copilot-api"
  exit 1
fi

echo "正在启动 GitHub Copilot 本地代理（账号类型：$ACCOUNT，端口：$PORT）"
echo "首次运行会显示一个设备码：请用浏览器打开 https://github.com/login/device 并输入该码完成授权。"
echo "保持本窗口不要关闭；授权完成后，回到 Astra 工作台选择「GitHub Copilot」即可。"
echo
exec copilot-api start --account-type "$ACCOUNT" --port "$PORT"