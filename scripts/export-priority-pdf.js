#!/usr/bin/env node
/**
 * 导出优先级表 PDF：node_modules 自带 Electron 渲染，无需 LibreOffice/Chrome。
 * 用法：node scripts/export-priority-pdf.js
 * 产物：Astra借鉴DeskDive优先级表.pdf（横向 A4）
 */
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'Astra借鉴DeskDive优先级表.pdf');

// 与 Excel（sheet 000001）当前内容一致，含最新状态列
const ROWS = [
  [1, '数据边界矩阵与显式披露', '安全与可信', '第一批·低风险高收益', '低', '高', '3', 'README + public/index.html 设置页', '加一张按运行模式列出"外发字段/去向"的表；覆盖 doctor/本地Ollama/回合制API/Copilot/Bridge/同传', '无', '已完成'],
  [2, '成本账本与录屏约束', '安全与可信', '第一批·低风险高收益', '低', '中', '2', 'data/usage.jsonl、record_flow', '成本估算按天落盘成历史账本；录屏/导出限定 human-initiated，不进 MCP 工具表', '无', '已完成'],
  [3, '精简 MCP 核心档', '接口与生态', '第一批·低风险高收益', '低', '高', '3', 'bridge/ 工具表、mcp/config', '保留 61 工具为高级档，另出核心 6 工具 profile（observe/act/overlay/status/resume/stop），SDK 默认接核心档', '无', '已完成'],
  [4, '五角色配置收敛', '平台与架构底座', '第一批·低风险高收益', '低', '高', '3', 'public/app.js、src/skills/、settings', '把决策模型复核/按难度路由/技能注册表收敛成显式角色路由表；默认路径不烧 token', '无', '已完成'],
  [5, '输入来源分类 + Calm 守卫', '安全与可信', '第二批·中等工程', '中', '高', '1.5', 'src/tools.js、skydive.js', '每个动作打 source 标签（Physical/Synthetic/ExternalInjected）；仅 Physical 触发接管/急停；加点击前 300ms 守卫', '无', '已完成'],
  [6, 'Confirm 硬隔离', '安全与可信', '第二批·中等工程', '中', '高', '1.5', 'electron/main.js、IPC 通道', '审批收敛到主进程本地物理确认入口；MCP/HTTP 只提交待批请求、不持有批准能力', '第5条', '已完成'],
  [7, 'ACP 权限回流', '接口与生态', '第二批·中等工程', '中', '中', '1', 'delegate_agent、确认卡', 'delegate_agent 走 ACP 协议而非裸 CLI；外部 Agent 审批请求接入本地确认卡', '第5、6条', '已完成'],
  [8, 'CLI(--json) 入口', '接口与生态', '第二批·中等工程', '中', '中', '1', 'server.js /api/*、新 bin', '给工作台 API 包一层 thin CLI，复用同一 handler，输出 JSON；TUI 优先级低', '无', '已完成'],
  [9, '多语言 i18n', '接口与生态', '第二批·中等工程', '低', '低', '1', 'src/i18n/catalog.js', '先集中散在 HTML/JS 的文案，再让用户可选语言（当前仅中英按系统切换）', '无', '已完成'],
  [10, 'Linux X11 后端', '平台与架构底座', '第三批·大工程', '高', '高', '1', 'src/screen.js', '抽统一后端接口（capture/input/monitor/window），先接 X11；Wayland 只做 observe、fail-closed', '无', '已完成'],
  [11, '常驻 helper 去 spawn', '平台与架构底座', '第三批·大工程', '高', '高', '1', 'Swift helper、IPC socket', 'Swift 小工具改常驻进程 + 0700 socket 长连接，去掉每步 spawn；保留按哈希缓存（当前已完成常驻 helper 底座 src/helper-daemon.js + /api/helper/status，5 个 Swift 工具迁移待真机验证）', '无', '实施中'],
  [12, '单文件分发', '平台与架构底座', '第三批·大工程', '高', '中', '0.67', 'build 脚本、server.js', '提供 node server.js headless 分发 + 打包单文件目标；Electron 保留作高级档', '第11条', '已完成'],
];

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const statusCls = (s) => (s === '已完成' ? 'done' : 'doing');

const rowsHtml = ROWS.map((r) => `
  <tr>
    <td class="c">${r[0]}</td>
    <td class="b">${esc(r[1])}</td>
    <td>${esc(r[2])}</td>
    <td>${esc(r[3])}</td>
    <td class="c">${esc(r[4])}</td>
    <td class="c">${esc(r[5])}</td>
    <td class="c">${esc(r[6])}</td>
    <td class="mono">${esc(r[7])}</td>
    <td>${esc(r[8])}</td>
    <td class="c">${esc(r[9])}</td>
    <td class="c"><span class="pill ${statusCls(r[10])}">${esc(r[10])}</span></td>
  </tr>`).join('');

const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; color: #1e293b; font-size: 11px; padding: 18px 22px; }
  h1 { font-size: 18px; margin-bottom: 4px; color: #0f172a; }
  .meta { font-size: 11px; color: #64748b; margin-bottom: 14px; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  th, td { border: 1px solid #cbd5e1; padding: 6px 7px; text-align: left; vertical-align: top; line-height: 1.5; word-break: break-word; }
  th { background: #0e7490; color: #fff; font-weight: 600; font-size: 11px; }
  td.c { text-align: center; }
  td.b { font-weight: 600; color: #0f172a; }
  td.mono { font-family: "SF Mono", Menlo, monospace; font-size: 10px; color: #334155; }
  col.w1 { width: 4%; } col.w2 { width: 11%; } col.w3 { width: 8%; } col.w4 { width: 10%; }
  col.w5 { width: 5%; } col.w6 { width: 5%; } col.w7 { width: 5%; } col.w8 { width: 13%; }
  col.w9 { width: 26%; } col.w10 { width: 6%; } col.w11 { width: 7%; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 9px; font-size: 10px; font-weight: 600; }
  .pill.done { background: #dcfce7; color: #15803d; }
  .pill.doing { background: #fef3c7; color: #b45309; }
  .summary { margin-top: 14px; font-size: 11px; color: #475569; line-height: 1.7; }
  .summary b { color: #0f172a; }
  @page { size: A4 landscape; margin: 10mm; }
</style></head><body>
  <h1>Astra 借鉴 DeskDive — 12 条方向与实施优先级</h1>
  <div class="meta">按执行序排列 · 生成于 ${new Date().toLocaleString('zh-CN', { hour12: false })} · 状态：11 条已完成，1 条实施中</div>
  <table>
    <colgroup>
      <col class="w1"><col class="w2"><col class="w3"><col class="w4"><col class="w5"><col class="w6"><col class="w7"><col class="w8"><col class="w9"><col class="w10"><col class="w11">
    </colgroup>
    <thead><tr>
      <th class="c">#</th><th>方向</th><th>分层</th><th>批次</th><th class="c">改动成本</th><th class="c">收益</th><th class="c">性价比</th><th>目标文件/模块</th><th>具体动作</th><th class="c">依赖</th><th class="c">状态</th>
    </tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <div class="summary">
    <b>批次说明</b>：第一批·低风险高收益（#1–4，不动核心执行链）→ 第二批·中等工程（#5–9，涉及权限模型与接口层）→ 第三批·大工程（#10–12，动底层、需对应环境真机验证）。<br>
    <b>遗留事项</b>：#11 常驻 helper 底座（src/helper-daemon.js，0700 socket RPC）已就绪，5 个 Swift 工具迁移需真机逐个验证；#5、#6 的 IPC 与物理审批行为需桌面版实机确认（验证脚本：node scripts/verify-wiring-5-6.js）。
  </div>
</body></html>`;

const tmpHtml = path.join(os_tmpdir_safe(), 'astra-priority-print.html');
function os_tmpdir_safe() {
  return require('os').tmpdir();
}

// 无头打印场景：禁用 Chromium 沙箱/GPU，避免沙箱化环境（CI、受限终端）下启动失败
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-software-rasterizer');

app.whenReady().then(async () => {
  fs.writeFileSync(tmpHtml, html);
  const win = new BrowserWindow({ show: false, width: 1600, height: 900, webPreferences: { offscreen: true } });
  await win.loadFile(tmpHtml);
  const pdf = await win.webContents.printToPDF({
    landscape: true,
    printBackground: true,
    pageSize: 'A4',
    margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 },
  });
  fs.writeFileSync(OUT, pdf);
  const kb = (fs.statSync(OUT).size / 1024).toFixed(1);
  console.log(`PDF 已生成：${OUT}（${kb} KB）`);
  app.quit();
}).catch((e) => {
  console.error('导出失败：', e.message);
  app.exit(1);
});
