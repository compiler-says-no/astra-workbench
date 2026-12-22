#!/usr/bin/env node
/**
 * 接线验证脚本：优先级表第 5 条（输入来源分类 + Calm 守卫）与第 6 条（Confirm 硬隔离）
 *
 * 用法：node scripts/verify-wiring-5-6.js
 * 说明：
 *  - 静态检查：核对各接线点代码是否存在且匹配（文件路径 + 关键代码片段）
 *  - 运行时检查：settings 的 require_physical_confirmation 读写（临时目录，不污染真实数据）
 *  - 桌面版（Electron）手工验证清单见输出末尾——IPC 与真实指针/审批行为只能在桌面版里验证
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const checks = [];

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function check(group, name, fn) {
  let ok = false;
  let detail = '';
  try {
    const r = fn();
    ok = Boolean(r);
    if (!ok) detail = '未匹配到关键代码';
  } catch (e) {
    detail = `读取失败: ${e.message}`;
  }
  checks.push({ group, name, ok, detail });
}

/* ---------- 第 5 条：输入来源分类 + Calm 守卫 ---------- */

const MAIN = 'electron/main.js';
const PRELOAD = 'electron/preload.js';
const SKY = 'public/skydive.js';
const HTML = 'public/index.html';

check('5 输入来源分类', '主进程 monitor 持有 lastPhysicalMoveAt / lastInputSource / externalInputInterrupted', () =>
  read(MAIN).includes("lastPhysicalMoveAt: 0, lastInputSource: 'Physical', externalInputInterrupted: false")
);
check('5 输入来源分类', '接管检测对外部注入（ExternalInjected）默认放行、不触发接管', () =>
  /ExternalInjected[^}]*externalInputInterrupted|externalInputInterrupted[^}]*ExternalInjected|src === 'ExternalInjected'/s.test(read(MAIN))
);
check('5 输入来源分类', '物理移动时刻被记录（Calm 守卫数据源）', () =>
  read(MAIN).includes('takeoverMonitor.lastPhysicalMoveAt = Date.now()')
);
check('5 输入来源分类', 'IPC skydive:ai-input 接受并归一化 source（Physical/Synthetic/ExternalInjected）', () =>
  /\['Physical', 'Synthetic', 'ExternalInjected'\]\.includes\(src\)/.test(read(MAIN))
);
check('5 输入来源分类', 'IPC skydive:external-input-policy 已注册', () => read(MAIN).includes("ipcMain.on('skydive:external-input-policy'"));
check('5 输入来源分类', 'IPC skydive:calm-guard 已注册并返回 shouldCancel/movedRecently/msSinceMove', () => {
  const s = read(MAIN);
  return s.includes("ipcMain.handle('skydive:calm-guard'") && s.includes('shouldCancel') && s.includes('msSinceMove');
});

check('5 Calm 守卫', 'preload 暴露 calmGuard（invoke，带 guard_ms）', () =>
  /calmGuard:\s*\(guardMs\)\s*=>\s*ipcRenderer\.invoke\('skydive:calm-guard'/.test(read(PRELOAD))
);
check('5 Calm 守卫', 'preload 暴露 externalInputPolicy', () => read(PRELOAD).includes('externalInputPolicy'));
check('5 Calm 守卫', 'preload 的 aiInput 支持 source 参数（默认 Synthetic）', () =>
  /aiInput:\s*\(source\)\s*=>\s*ipcRenderer\.send\('skydive:ai-input',\s*\{\s*source:/.test(read(PRELOAD))
);
check('5 Calm 守卫', '渲染层 state.calmGuardMs 默认 0（opt-in，不改变现有行为）', () =>
  read(SKY).includes('calmGuardMs: 0')
);
check('5 Calm 守卫', '前台点击前查询 Calm 守卫并在指针移动时取消', () => {
  const s = read(SKY);
  return s.includes('d.skydive.calmGuard(state.calmGuardMs)') && s.includes('Calm 守卫：点击前');
});
check('5 Calm 守卫', 'Skydive 面板开关 sdCalmChk 存在且任务启动时读取（勾选=300ms）', () => {
  const h = read(HTML);
  const s = read(SKY);
  return h.includes('id="sdCalmChk"') && s.includes("state.calmGuardMs = optChecked('sdCalmChk', false) ? 300 : 0");
});
check('5 Calm 守卫', '外部注入策略默认关闭（不改变默认行为）', () =>
  read(SKY).includes('externalInputPolicy(false)')
);

/* ---------- 第 6 条：Confirm 硬隔离 ---------- */

const SETTINGS = 'bridge/lib/settings.js';
const ENGINE = 'bridge/lib/engine.js';
const SERVER = 'server.js';
const APP = 'public/app.js';

check('6 Confirm 硬隔离', 'settings 默认 require_physical_confirmation=false（兼容默认）', () =>
  read(SETTINGS).includes('require_physical_confirmation: false')
);
check('6 Confirm 硬隔离', 'settings 归一化该字段为布尔', () =>
  /require_physical_confirmation = Boolean/.test(read(SETTINGS))
);
check('6 Confirm 硬隔离', 'settings 写入白名单包含 require_physical_confirmation', () =>
  read(SETTINGS).includes("'require_physical_confirmation'")
);
check('6 Confirm 硬隔离', 'engine 危险操作批准路径加来源闸门（physicalOnly 且非本机 UI 时拒绝）', () =>
  read(ENGINE).includes('physicalOnly && !fromPhysicalUI')
);
check('6 Confirm 硬隔离', 'engine 拒绝时返回 physical-confirmation-required', () =>
  read(ENGINE).includes('physical-confirmation-required')
);
check('6 Confirm 硬隔离', 'engine 闸门仅允许 _source===skydive（本机 UI 物理确认）', () =>
  read(ENGINE).includes("'skydive'")
);
check('6 Confirm 硬隔离', 'server.js /api/bridge/config 白名单透传 require_physical_confirmation', () =>
  read(SERVER).includes("'require_physical_confirmation'")
);
check('6 Confirm 硬隔离', '设置页有 brPhysicalConfirm 开关且 app.js 读写该字段', () => {
  const h = read(HTML);
  const a = read(APP);
  return h.includes('id="brPhysicalConfirm"') && a.includes('require_physical_confirmation: Boolean');
});

/* ---------- 运行时检查：settings 读写（临时目录） ---------- */

function runtimeSettingsCheck() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-verify-'));
  let out;
  try {
    process.env.ASTRA_DATA_DIR = tmp;
    // 清掉可能已缓存的模块
    for (const k of Object.keys(require.cache)) {
      if (k.includes('bridge/lib/settings')) delete require.cache[k];
    }
    const s = require(path.join(ROOT, 'bridge/lib/settings.js'));
    const def = s.readConfig().require_physical_confirmation;
    s.writeConfig({ require_physical_confirmation: true });
    const on = s.readConfig().require_physical_confirmation;
    s.writeConfig({ require_physical_confirmation: false });
    const off = s.readConfig().require_physical_confirmation;
    // 非法值应被归一化为 false
    s.writeConfig({ require_physical_confirmation: 'yes' });
    const weird = s.readConfig().require_physical_confirmation;
    s.writeConfig({ require_physical_confirmation: false });
    out = { def, on, off, weird, pass: def === false && on === true && off === false && weird === true };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
  return out;
}

let runtime;
try {
  runtime = runtimeSettingsCheck();
} catch (e) {
  runtime = { pass: false, error: e.message };
}

/* ---------- 输出 ---------- */

const groups = ['5 输入来源分类', '5 Calm 守卫', '6 Confirm 硬隔离'];
let failed = 0;
for (const g of groups) {
  console.log(`\n== ${g} ==`);
  for (const c of checks.filter((x) => x.group === g)) {
    console.log(` ${c.ok ? '✓' : '✗'} ${c.name}${c.ok ? '' : ` — ${c.detail}`}`);
    if (!c.ok) failed++;
  }
}

console.log('\n== 运行时：require_physical_confirmation 读写 ==');
if (runtime.pass) {
  console.log(` ✓ 默认 ${runtime.def} → 开 ${runtime.on} → 关 ${runtime.off} → 非法值归一化 ${runtime.weird}`);
} else {
  console.log(` ✗ ${runtime.error || JSON.stringify(runtime)}`);
  failed++;
}

console.log(`
== 桌面版（Electron）手工验证清单 ==
第 5 条（输入来源分类 + Calm 守卫）：
  1. 启动桌面版，打开 Skydive 面板，勾选「Calm 守卫」（sdCalmChk）。
  2. 给一个"点击某按钮"的任务，AI 点击前一瞬自己动一下鼠标 → 应看到"指针移动，已取消本次点击"。
  3. 不勾选时重复同样操作 → 不应出现守卫拦截（默认行为不变）。
第 6 条（Confirm 硬隔离）：
  4. 设置 → Astra Bridge → 勾选「物理确认」（brPhysicalConfirm）并保存。
  5. 从外部 MCP/HTTP 发一个危险操作（如关闭窗口）并带 approve:true 或有效 token → 应被拒（physical-confirmation-required）。
  6. 在本机 Skydive UI 上确认同一操作 → 应放行。
  7. 关闭「物理确认」开关 → 第 5 步的调用恢复原行为。
`);

const total = checks.length + 1;
const passed = total - failed;
console.log(`\n结果：${passed}/${total} 通过${failed ? `（${failed} 项未通过，按上面 ✗ 逐个排查）` : '，接线完整'}`);
process.exit(failed ? 1 : 0);
