'use strict';
const assert = require('assert');
const Miner = require('../public/workflow-miner');

let store = Miner.createStore();
const run1 = {
  goal: '把下载目录里的发票文件重命名并归档',
  actions: [
    { action: 'open_app', name: 'Finder' },
    { action: 'click_text', text: '下载' },
    { action: 'click_text', text: '发票.pdf' },
    { action: 'key', keys: 'cmd+return' },
    { action: 'type', text: '2026-发票.pdf' },
    { action: 'key', keys: 'cmd+a' },
    { action: 'drag', from_x: 10, from_y: 10, to_x: 20, to_y: 20 },
  ],
  macroActions: [{ action: 'click', x: 1, y: 2 }],
  ok: true,
  at: 1000,
};
let r1 = Miner.recordRun(store, run1);
store = r1.store;
assert.strictEqual(r1.matched, false);
assert.strictEqual(Miner.suggestions(store).length, 0, '首次运行不生成建议');

const run2 = {
  goal: '帮我把下载文件夹的发票重命名一下，然后归档',
  actions: [
    { action: 'open_app', name: 'Finder' },
    { action: 'click_text', text: '下载' },
    { action: 'click_text', text: '发票.pdf' },
    { action: 'key', keys: 'cmd+return' },
    { action: 'type', text: '2026-发票.pdf' },
    { action: 'key', keys: 'cmd+a' },
    { action: 'drag', from_x: 300, from_y: 400, to_x: 500, to_y: 600 },
  ],
  macroActions: [{ action: 'click', x: 3, y: 4 }],
  ok: true,
  at: 2000,
};
let r2 = Miner.recordRun(store, run2);
store = r2.store;
assert.strictEqual(r2.matched, true, '不同措辞但动作序列相似应归为同一流程');
assert.strictEqual(r2.cluster.count, 2);
assert.strictEqual(r2.cluster.macroActions[0].x, 3, '保留最新一次可回放动作');
let sug = Miner.suggestions(store);
assert.strictEqual(sug.length, 1);
assert.strictEqual(sug[0].count, 2);
assert.strictEqual(sug[0].canSaveMacro, true);

// 动作序列明显不同不应合并
const r3 = Miner.recordRun(store, {
  goal: '打开计算器算 24 点',
  actions: [{ action: 'open_app', name: '计算器' }, { action: 'type', text: '6*4' }, { action: 'key', keys: 'Return' }],
  ok: true,
  at: 3000,
});
store = r3.store;
assert.strictEqual(r3.matched, false, '不同任务不应合并');
assert.strictEqual(store.clusters.length, 2);

// 忽略 / 保存后不再建议
store = Miner.dismiss(store, r2.cluster.id);
assert.strictEqual(Miner.suggestions(store).length, 0);
store = Miner.markSaved(store, store.clusters.find((c) => c.id === r2.cluster.id).id);
assert.ok(store.clusters.find((c) => c.id === r2.cluster.id).saved);

// 持久化
const mem = {};
const storage = { getItem: (k) => mem[k] || null, setItem: (k, v) => { mem[k] = v; } };
Miner.save(storage, store);
const loaded = Miner.load(storage);
assert.strictEqual(loaded.clusters.length, 2);

// 相同目标重复 3 次
let s2 = Miner.createStore();
for (let i = 0; i < 3; i++) s2 = Miner.recordRun(s2, { goal: '导出周报 PDF', actions: [{ action: 'click_text', text: '导出' }, { action: 'type', text: '周报' }], at: 4000 + i }).store;
assert.strictEqual(s2.clusters.length, 1);
assert.strictEqual(s2.clusters[0].count, 3);

console.log('✅ workflow-miner: 长期流程挖掘与重复建议 8 项通过');
