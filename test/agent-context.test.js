'use strict';
// 操作电脑规范层：句柄复用、AX 缓存、坐标归一、错误恢复表
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-ctx-test-'));
process.env.ASTRA_DATA_DIR = tmp;

const ctx = require('../src/agent-context');
const { listTools, executeTool } = require('../src/tools');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }

(async () => {
ctx.reset();

// 句柄绑定与复用
const h = ctx.bindHandle('Safari', { app: 'Safari', windowId: 42 });
ok(h.key === 'safari' && h.windowId === 42, '句柄归一化 key 并保存窗口');
const reused = ctx.getHandle('Safari');
ok(reused && reused.windowId === 42, '同应用句柄可复用');
ok(ctx.listHandles().length === 1, '句柄列表只含已绑定项');
ctx.releaseHandle('safari');
ok(ctx.getHandle('Safari') === null, '释放后句柄不可再取');

// 句柄失效标记
ctx.bindHandle('微信', { app: '微信' });
ctx.markHandleStale('微信', '失焦');
ok(ctx.getHandle('微信') === null, '过期句柄取不到');

// AX 缓存：写入后命中，清空后失效
const tree = { app: 'Safari', window: { x: 0, y: 0, w: 1200, h: 800 }, elements: [1, 2, 3] };
ctx.cacheAx('front', tree);
ok(ctx.getCachedAx('front') !== null, 'AX 树短 TTL 内可复用');
ctx.invalidateAx('front');
ok(ctx.getCachedAx('front') === null, '主动失效后缓存为空');

// 签名随窗口/元素数变化
const sig1 = ctx.axSignature(tree);
const sig2 = ctx.axSignature({ app: 'Safari', window: { x: 0, y: 0, w: 1300, h: 800 }, elements: [1, 2] });
ok(sig1 !== sig2, '窗口矩形或元素数变化时签名不同');

// 坐标归一：互转往返 + clamp
const n = ctx.toNormalized(600, 400, 1200, 800);
ok(n.nx === 500 && n.ny === 500, '中点归一为 500/500');
const p = ctx.fromNormalized(500, 500, 1200, 800);
ok(p.x === 600 && p.y === 400, '归一坐标还原为物理像素');
const edge = ctx.fromNormalized(1500, -500, 1200, 800);
ok(edge.x === 1200 && edge.y === 0, '越界坐标被 clamp 到屏幕内');

// 错误分类
ok(ctx.classifyError('辅助功能未授权') === 'permission', '授权问题归类 permission');
ok(ctx.classifyError('目标窗口失焦') === 'lost-focus', '失焦归类 lost-focus');
ok(ctx.classifyError('存在多个同名进程') === 'ambiguous-app', '歧义归类 ambiguous-app');
ok(ctx.classifyError('句柄绑定失效') === 'missing-handle', '句柄失效归类 missing-handle');
ok(ctx.classifyError('控件找不到') === 'not-found', '未命中归类 not-found');
ok(ctx.classifyError('别的错') === 'unknown', '无法归类为 unknown');

// 恢复策略：可重试类与不可重试类区分
ok(ctx.recoveryFor('stale-tree').retry === 1, '过期树允许刷新重试');
ok(ctx.recoveryFor('ambiguous-app').retry === 0, '歧义不自动重试');
ok(ctx.recoveryFor('permission').retry === 0, '权限不足不自动重试');

// 工具接入：agent_context 只读上下文
const tool = listTools().find((t) => t.name === 'agent_context');
ok(tool && tool.risky === false, 'agent_context 已登记为只读工具');
ok(tool.parameters.properties.action.enum.includes('follow-modal') && tool.parameters.properties.action.enum.includes('migrate-display') && tool.parameters.properties.action.enum.includes('recover'), '模态跟随/跨显示器/恢复闭环三个动作已登记');
ctx.bindHandle('Safari', { app: 'Safari' });
const r = await executeTool('agent_context', { action: 'inspect' });
ok(r.result && Array.isArray(r.result.handles) && r.result.recovery, 'inspect 返回句柄/坐标约定/恢复表');
const inv = await executeTool('agent_context', { action: 'release-handle', key: 'Safari' });
ok(!inv.error, 'release-handle 通过工具释放句柄');

// 模态弹窗主动跟随：打开模态自动切绑定，关闭后自动切回
ctx.reset();
ctx.bindHandle('备忘录', { app: '备忘录', windowId: 1, title: '主窗口' });
const winList = [
  { id: 1, title: '主窗口', app: '备忘录' },
  { id: 2, title: '保存对话框', app: '备忘录', role: 'AXDialog', isModal: true, focused: true },
];
const fm1 = ctx.followModal('备忘录', winList);
ok(fm1.followed === true && fm1.windowId === 2 && fm1.previousWindowId === 1 && fm1.reason === 'modal-opened', '模态弹出后绑定自动切到弹窗');
const fm2 = ctx.followModal('备忘录', winList);
ok(fm2.followed === false && fm2.reason === 'already-on-modal', '已在模态上时不重复切换');
const fm3 = ctx.followModal('备忘录', [{ id: 1, title: '主窗口', app: '备忘录' }]);
ok(fm3.followed === true && fm3.windowId === 1 && fm3.reason === 'modal-closed', '模态关闭后自动切回主窗口');
const fm4 = ctx.followModal('备忘录', [{ id: 9, title: '别的窗口', app: '备忘录' }]);
ok(fm4.stale === true && fm4.reason === 'window-gone', '绑定的主窗消失时如实标记 stale 而不是乱猜');
const fm5 = (() => { ctx.bindHandle('备忘录', { app: '备忘录', windowId: 1 }); return ctx.followModal('备忘录', []); })();
ok(fm5.followed === false && fm5.reason === 'no-modal', '窗口列表为空时不妄下结论');
const noFollow = (() => { ctx.bindHandle('终端', { app: '终端', windowId: 5, followModal: false }); return ctx.followModal('终端', [{ id: 6, app: '终端', isModal: true }]); })();
ok(noFollow.followed === false && noFollow.reason === 'follow-disabled', '关闭 followModal 的句柄不跟随');

// 多显示器句柄迁移：窗口挪到副屏后 displayId 迁移，坐标基准跟随
ctx.reset();
const displays = [
  { id: 'd1', x: 0, y: 0, w: 1440, h: 900, primary: true },
  { id: 'd2', x: 1440, y: 0, w: 1920, h: 1080 },
];
ctx.bindHandle('Finder', { app: 'Finder', windowId: 7 });
const mg1 = ctx.migrateDisplay('Finder', displays, { x: 100, y: 100, w: 400, h: 300 });
ok(mg1.migrated === false && mg1.displayId === 'd1' && mg1.reason === 'first-bind', '首绑记录所在显示器');
ok(ctx.displayOfPoint(displays, 2000, 500).id === 'd2', '点落副屏判定正确');
const mg2 = ctx.migrateDisplay('Finder', displays, { x: 1600, y: 100, w: 400, h: 300 });
ok(mg2.migrated === true && mg2.displayId === 'd2' && mg2.previousDisplayId === 'd1' && mg2.reason === 'cross-display', '窗口挪到副屏后句柄迁移并保留原屏记录');
ok(ctx.getHandle('Finder').display.w === 1920, '迁移后坐标基准使用新屏尺寸');
const mg3 = ctx.migrateDisplay('Finder', displays, { x: 1700, y: 200, w: 400, h: 300 });
ok(mg3.migrated === false && mg3.reason === 'same-display', '同屏移动不触发迁移');
const normD2 = ctx.fromNormalized(500, 500, mg2.display.w, mg2.display.h);
ok(normD2.x === 960 && normD2.y === 540, '归一坐标按新屏尺寸还原');

// 恢复表执行闭环：自动重试 / 列候选 / 如实终止
ctx.reset();
let axRefreshed = 0;
const rec1 = await ctx.runWithRecovery(
  async (attempt) => (attempt === 0 ? { error: '控件树已过期' } : { result: 'ok' }),
  { hooks: { 'refresh-ax': async () => { axRefreshed++; } } }
);
ok(rec1.ok === true && rec1.attempts === 2 && axRefreshed === 1, 'stale-tree 自动刷新控件树后重试成功');
const rec2 = await ctx.runWithRecovery(
  async () => ({ error: '存在多个同名进程' }),
  { hooks: { 'list-candidates': async () => [{ pid: 100, name: '微信' }, { pid: 200, name: '微信' }] } }
);
ok(rec2.ok === false && rec2.needsChoice === true && Array.isArray(rec2.candidates) && rec2.candidates.length === 2 && rec2.attempts === 1, '歧义失败列候选交选择、不自动猜');
const rec3 = await ctx.runWithRecovery(async () => ({ error: '辅助功能未授权' }), {});
ok(rec3.ok === false && rec3.kind === 'permission' && rec3.action === 'request-permission' && rec3.attempts === 1, '权限失败不重试并如实终止');
let focused = 0;
const rec4 = await ctx.runWithRecovery(
  async () => (focused < 2 ? { error: '目标窗口失焦' } : { result: 'done' }),
  { hooks: { refocus: async () => { focused++; } }, maxRetry: 3 }
);
ok(rec4.ok === true && rec4.attempts === 3 && focused === 2, 'lost-focus 按自定义重试上限重新聚焦后成功');
const rec5 = await ctx.runWithRecovery(async () => ({ error: '完全没见过的错' }), {});
ok(rec5.ok === false && rec5.kind === 'unknown' && rec5.action === 'abort', '未归类错误直接终止');

// 工具面：recover 动作可执行并回传闭环结构
ctx.bindHandle('备忘录', { app: '备忘录', windowId: 1 });
const recTool = await executeTool('agent_context', { action: 'recover', key: '备忘录', operation: { tool: 'key_press', args: { keys: 'cmd+s' } } });
ok(recTool.result && typeof recTool.result === 'object', 'recover 工具面返回闭环结构（真实屏幕调用取决于环境）');
const recBad = await executeTool('agent_context', { action: 'recover', key: '备忘录', operation: { tool: '不存在的' } });
ok(recBad.error && recBad.error.includes('recover 需要可执行的操作'), 'recover 拒绝未知操作并给出可选项');

console.log(`${passed} 项操作电脑规范层测试全部通过`);
})().catch((e) => { console.error(e); process.exit(1); });
