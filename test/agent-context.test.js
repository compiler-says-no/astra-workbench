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
ctx.bindHandle('Safari', { app: 'Safari' });
const r = await executeTool('agent_context', { action: 'inspect' });
ok(r.result && Array.isArray(r.result.handles) && r.result.recovery, 'inspect 返回句柄/坐标约定/恢复表');
const inv = await executeTool('agent_context', { action: 'release-handle', key: 'Safari' });
ok(!inv.error, 'release-handle 通过工具释放句柄');

console.log(`${passed} 项操作电脑规范层测试全部通过`);
})().catch((e) => { console.error(e); process.exit(1); });
