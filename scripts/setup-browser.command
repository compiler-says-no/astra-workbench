#!/bin/zsh
# 为 Astra 工作台安装可选的浏览器自动化（Playwright + Chromium）
cd "$(dirname "$0")/.." || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
echo "正在安装可选的浏览器自动化（Playwright + Chromium，需要联网下载约 150MB）..."
npm install playwright || { echo "安装 playwright 失败，请检查网络设置"; exit 1; }
npx playwright install chromium || { echo "下载 Chromium 失败，请检查网络后重试"; exit 1; }
echo "安装完成！重启工作台后，设置里会显示「浏览器自动化：已启用」。"
read -r "?按回车键关闭窗口..."