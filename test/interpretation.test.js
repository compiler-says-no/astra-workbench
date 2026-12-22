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

  // ---------- 长会话检查点：每 20 条自动落盘，崩溃可恢复 ----------
  itp.reset();
  const long = itp.startSession({ sourceLang: 'zh-CN', targetLang: 'en-US' });
  for (let i = 1; i <= itp.CHECKPOINT_EVERY; i++) itp.addEntry(long.id, '第' + i + '句');
  const cpFile = itp.archiveFile(long.id);
  ok(fs.existsSync(cpFile), '达到检查点阈值后自动落盘快照');
  const cp = JSON.parse(fs.readFileSync(cpFile, 'utf8'));
  ok(cp.active === true && cp.entries.length === itp.CHECKPOINT_EVERY, '检查点快照含进行中标记与全部条目');
  const manual = itp.checkpointSession(long.id);
  ok(manual.ok === true && manual.entries === itp.CHECKPOINT_EVERY, '手动检查点可用');
  const r0 = itp.addEntry(long.id, '');
  ok(r0.error === '原文为空' && !fs.existsSync(path.join(tmp, 'interpretations', long.id + '-minutes.json')), '空原文不触发任何写入');

  // ---------- 纪要导出：进行中/归档、md/json ----------
  itp.setTranslation(long.id, 0, 'Sentence one');
  const expActive = itp.exportMinutes(long.id, { format: 'md' });
  ok(expActive.ok === true && expActive.format === 'md' && fs.existsSync(expActive.path), '进行中会话可导出阶段性纪要');
  const md = fs.readFileSync(expActive.path, 'utf8');
  ok(md.includes('同传纪要') && md.includes('进行中') && md.includes('第1句') && md.includes('Sentence one'), '纪要含标题/进行中标注/原文与译文');
  const stopped2 = itp.stopSession(long.id);
  ok(stopped2.saved === true, '结束会话正常归档');
  const expArch = itp.exportMinutes(long.id, { format: 'json' });
  ok(expArch.ok === true && expArch.format === 'json', '归档会话可导出 JSON 纪要');
  const jj = JSON.parse(fs.readFileSync(expArch.path, 'utf8'));
  ok(jj.id === long.id && jj.entries.length === itp.CHECKPOINT_EVERY, 'JSON 纪要含全部归档条目');
  ok(itp.exportMinutes('itp-nothing').error.includes('未找到'), '不存在会话导出报错');

  // ---------- 历史回览：归档目录列表（排除纪要文件） ----------
  const hist = itp.listHistory(50);
  const histItem = hist.find((x) => x.id === long.id);
  ok(hist.length >= 1 && histItem && histItem.entryCount === itp.CHECKPOINT_EVERY && !hist.some((x) => x.id.includes('-minutes')), '历史列表含归档会话且排除纪要文件');
  ok(histItem.active === false && histItem.preview.includes('第'), '历史项含预览与归档标记');
  ok(hist[0].stoppedAt >= (hist[hist.length - 1].stoppedAt || hist[hist.length - 1].checkpointAt || 0), '历史按时间倒序');

  // ---------- 工具面：历史与纪要 ----------
  const h = await executeTool('interpretation_history', { limit: 10 });
  ok(h.result && h.data && Array.isArray(h.data.history) && h.data.history.length >= 1, 'interpretation_history 返回历史列表');
  const m = await executeTool('interpretation_minutes', { id: long.id, format: 'md' });
  ok(m.result.includes('纪要已导出') && m.data.path.endsWith('.md'), 'interpretation_minutes 导出并返回路径');

  itp.reset();
  console.log(`\n${passed} 项同传会话测试全部通过`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
