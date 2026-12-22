'use strict';
// 录制→技能导出闭环：事件归纳、内容块、产物校验、注册表条目、持久化与工具接入
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-record-test-'));
process.env.ASTRA_DATA_DIR = tmp;

const rf = require('../src/record-flow');
const core = require('../src/skills/index');
const { listTools, executeTool } = require('../src/tools');

// 录制流程是桌面操作技能（darwin/win32），Linux CI 下注册表按平台过滤，命中/回放断言在此跳过。
const DESKTOP = ['darwin', 'win32'].includes(process.platform);

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }

const sampleEvents = [
  { ts: 1, type: 'record_start' },
  { ts: 2, type: 'window_switch', app: 'Safari' },
  { ts: 3, type: 'click', x: 120, y: 80, clicks: 1 },
  { ts: 4, type: 'key', chars: 'h', mods: [] },
  { ts: 5, type: 'key', chars: 'e', mods: [] },
  { ts: 6, type: 'key', chars: 'l', mods: [] },
  { ts: 7, type: 'key', chars: 'l', mods: [] },
  { ts: 8, type: 'key', chars: 'o', mods: [] },
  { ts: 9, type: 'key', chars: '\n', mods: [] },
  { ts: 10, type: 'scroll', dx: 0, dy: -240 },
  { ts: 11, type: 'key', chars: 'p', mods: ['cmd'] },
];

(async () => {
  /* ---------- 步骤归纳 ---------- */
  const summed = rf.summarizeSteps(sampleEvents);
  ok(summed.steps.some((s) => s.action === 'switch_app' && s.app === 'Safari'), '窗口切换归为 switch_app 固定规则');
  ok(summed.steps.some((s) => s.action === 'click'), '点击保留为步骤');
  ok(summed.steps.some((s) => s.action === 'type' && /\{\{input_1\}\}/.test(s.text)), '连续输入抽取为可变参数占位');
  ok(summed.params.length === 1 && summed.params[0].default === 'hello', '参数默认值为演示输入文本');
  ok(summed.steps.some((s) => s.action === 'scroll' && s.direction === 'up'), '滚动方向按位移判定');
  ok(summed.fixedRules.some((r) => r.includes('快捷键')), '快捷键进入固定规则');

  /* ---------- 内容块 ---------- */
  const blocks = rf.buildBlocks(sampleEvents, { name: '打开网页', narration: '帮我打开常用网页并搜索关键词', durationMs: 12000 });
  ok(blocks.steps.length > 0 && blocks.params.length === 1, '内容块含步骤与参数');
  ok(blocks.narration.has === true && blocks.narration.source === 'asr', '口播证据已标注');
  ok(/打开常用网页/.test(blocks.goal || blocks.name), '意图从口播归整');
  const noNarration = rf.buildBlocks(sampleEvents, { name: '无名流程' });
  ok(noNarration.narration.has === false && /未在演示/.test(noNarration.expected), '缺口播时如实标注缺证据、不臆造预期');

  /* ---------- 产物校验 ---------- */
  const bad = rf.validateRecording({ events: [] });
  ok(!bad.ok && bad.issues.some((i) => i.includes('可执行操作')), '空录制被拦截');
  const noAudio = rf.validateRecording({ events: sampleEvents });
  ok(noAudio.ok === true, '无音频流程允许继续（不强制口播）');

  /* ---------- 注册表条目 ---------- */
  const def = rf.blocksToSkillDef(blocks);
  ok(/^record\./.test(def.name) && typeof def.match === 'function' && typeof def.run === 'function', '生成合法技能定义');
  assert.throws(() => rf.blocksToSkillDef({ name: '空', steps: [] }), /步骤/, '空流程不能注册为技能');
  if (DESKTOP) {
    core.registerSkill(def);
    const hit = core.matchSkill(blocks.name);
    ok(hit && hit.skill.name === def.name, '流程名可被语音检索命中');
    const runRes = await core.runSkill({ skill: def.name });
    ok(runRes.fallback === true && /交由 Skydive/.test(runRes.summary), '条目不固化坐标回放，run 交回操作通道');
    core.unregisterSkill(def.name);
  }

  /* ---------- 持久化 ---------- */
  rf.saveFlow(blocks);
  const loaded = rf.loadFlows();
  ok(loaded.length === 1 && loaded[0].name === blocks.name, '流程持久化到本机并可回读');
  if (DESKTOP) {
    const def2 = rf.blocksToSkillDef(loaded[0]);
    core.registerSkill(def2);
    ok(core.matchSkill(blocks.name) !== null, '重启后可从持久化重建条目');
    core.unregisterSkill(def2.name);
  }
  rf.removeFlow(blocks.name);
  ok(rf.loadFlows().length === 0, '删除流程后持久化清空');

  /* ---------- 工具接入 ---------- */
  const toolNames = listTools().map((t) => t.name);
  ok(['record_flow_blocks', 'record_flow_save', 'record_flow_list', 'record_flow_remove'].every((n) => toolNames.includes(n)), '四个录制流程工具已注册');

  const blk = await executeTool('record_flow_blocks', { events: sampleEvents, name: '工具流程' }, process.cwd());
  ok(blk.data && blk.data.blocks && blk.data.blocks.steps.length > 0, 'record_flow_blocks 经工具返回内容块');

  const saved = await executeTool('record_flow_save', { blocks: blk.data.blocks, export_markdown: true }, process.cwd());
  ok(saved.result && /已保存流程/.test(saved.result) && saved.data.markdown && saved.data.markdown.includes('操作步骤'), 'record_flow_save 注册+持久化+生成 SKILL.md');

  const listed = await executeTool('record_flow_list', {}, process.cwd());
  ok(listed.result.includes('工具流程'), 'record_flow_list 列出自存流程');

  const removed = await executeTool('record_flow_remove', { name: '工具流程' }, process.cwd());
  ok(/已删除/.test(removed.result), 'record_flow_remove 删除流程');

  console.log(`\n${passed} 项录制闭环测试全部通过`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
