'use strict';
// AI 同传会话状态机：开启/追加原文/回写译文/更新设置/结束归档/记录查询/工具接入
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-itp-test-'));
process.env.ASTRA_DATA_DIR = tmp;

const itp = require('../src/interpretation');
const { listTools, executeTool } = require('../src/tools');

let passed = 0;
function ok(cond, name) { if (cond) { passed += 1; console.log('✓', name); } else { console.error('✗', name); process.exit(1); } }

(async () => {
  itp.reset();

  const s = itp.startSession({ sourceLang: 'zh-CN', targetLang: 'en-US', speakTranslation: true });
  ok(s.active && s.entryCount === 0 && s.targetLang === 'en-US', '会话开启，语言与播报默认值正确');

  const e1 = itp.addEntry(s.id, '今天天气不错');
  const e2 = itp.addEntry(s.id, '我们下午开会');
  ok(e1.index === 0 && e2.index === 1, '原文条目按序追加');

  const t1 = itp.setTranslation(s.id, 0, 'The weather is nice today');
  ok(t1.entry.translation === 'The weather is nice today', '译文回写会话内条目');

  const upd = itp.updateSession(s.id, { targetLang: 'ja-JP', speakTranslation: false });
  ok(upd.targetLang === 'ja-JP' && upd.speakTranslation === false, '会话设置可更新');

  const bad = itp.setTranslation(s.id, 99, 'x');
  ok(bad.error && /索引/.test(bad.error), '越界条目索引被拒绝');

  const stopped = itp.stopSession(s.id);
  ok(stopped.active === false && stopped.saved === true && stopped.entryCount === 2, '结束会话并标记归档');

  const rec = itp.getRecording(s.id);
  ok(rec.archived === true && rec.entries.length === 2 && rec.entries[0].translation === '', '归档只存原文，译文不持久化');
  ok(rec.entries[0].source === '今天天气不错', '归档原文可回读');

  const afterStop = itp.addEntry(s.id, '又说了一句');
  ok(afterStop.error && /已结束/.test(afterStop.error), '结束后不能再追加条目');

  const missing = itp.getRecording('itp-nope');
  ok(missing.error && /未找到/.test(missing.error), '不存在的记录如实报错');

  // 工具接入
  const names = listTools().map((t) => t.name);
  ok(['interpretation_start', 'interpretation_entry', 'interpretation_translate', 'interpretation_update', 'interpretation_stop', 'interpretation_recording', 'interpretation_list'].every((n) => names.includes(n)), '七个同传工具已注册');

  const started = await executeTool('interpretation_start', { source_lang: 'zh-CN', target_lang: 'en-US' }, process.cwd());
  ok(started.data && started.data.active === true, 'interpretation_start 经工具开启会话');
  const id = started.data.id;
  const en = await executeTool('interpretation_entry', { id, source: '工具链路测试' }, process.cwd());
  ok(en.data && en.data.index === 0, 'interpretation_entry 追加原文');
  const tr = await executeTool('interpretation_translate', { id, index: 0, translation: 'tool chain test' }, process.cwd());
  ok(tr.data.entry.translation === 'tool chain test', 'interpretation_translate 回写译文');
  const rec2 = await executeTool('interpretation_recording', { id }, process.cwd());
  ok(rec2.data && rec2.data.entryCount === 1, 'interpretation_recording 查询会话');
  await executeTool('interpretation_stop', { id }, process.cwd());
  const list = await executeTool('interpretation_list', {}, process.cwd());
  ok(/没有进行中/.test(list.result), 'interpretation_list 结束后为空');

  itp.reset();
  console.log(`\n${passed} 项同传会话测试全部通过`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
