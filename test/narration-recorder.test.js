'use strict';
// 口播旁白长录音：分块循环 / 实时字幕 / 并行会话 / 连续失败收束 / 手动停止收尾
const assert = require('assert');

const { createNarrationRecorder } = require('../src/narration-recorder');
const { listTools } = require('../src/tools');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitStopped(mgr, id, timeoutMs = 3000) {
  const t0 = Date.now();
  for (;;) {
    const s = mgr.get(id);
    if (!s || s.state === 'stopped') return s;
    if (Date.now() - t0 > timeoutMs) return s;
    await sleep(20);
  }
}

(async () => {
// ---------- 长录音：分块循环 + 上限自动收束 ----------
{
  let idx = 0;
  const mgr = createNarrationRecorder({
    chunkSeconds: 5,
    runChunk: async ({ seconds, index }) => ({ text: `第${index}块内容(${seconds}s)` }),
  });
  const s = mgr.start({ name: '旁白A', chunkSeconds: 5, maxMinutes: 0.02 }); // ~1.2s 自动收束
  ok(s.state === 'recording' && s.chunkSeconds === 5, '会话启动并记录分块时长');
  const done = await waitStopped(mgr, s.id);
  ok(done.state === 'stopped' && /上限/.test(done.stopReason), '达到时长上限自动收束并注明原因');
  ok(done.chunkCount >= 1 && /第0块内容/.test(done.transcript), '分块转写拼接为完整旁白');
  ok(done.lines.length === done.chunkCount && done.lines[0].text.includes('第0块'), '每个分块产出一条字幕行');
  ok(done.chunkCount === 6 && /0\.5 分钟/.test(done.stopReason), '上限按块数×块长收束（maxMinutes 有 0.5 分钟下限钳位 → 6 块 5s）');
}

// ---------- 实时字幕：第一块完成即可读，不等停录 ----------
{
  const mgr = createNarrationRecorder({ chunkSeconds: 5, runChunk: async ({ index }) => { await sleep(30); return { text: '块' + index }; } });
  const s = mgr.start({ name: '字幕验证', maxMinutes: 5 });
  await sleep(60); // 第一块完成
  const mid = mgr.get(s.id);
  ok(mid.lines.length >= 1 && mid.lines[0].text === '块0', '录制中字幕行已实时产出');
  const fin = await (async () => { mgr.stop(s.id); return waitStopped(mgr, s.id); })();
  ok(fin.state === 'stopped' && fin.lines.length >= mid.lines.length, '停止后字幕只增不减');
}

// ---------- 并行：两路会话互不影响 ----------
{
  const mgr = createNarrationRecorder({
    chunkSeconds: 5,
    runChunk: async ({ index }) => { await sleep(5); return { text: 'common-' + index }; },
  });
  const a = mgr.start({ name: '操作口播', maxMinutes: 5 });
  const b = mgr.start({ name: '背景旁白', maxMinutes: 5 });
  await sleep(50);
  const sa = mgr.get(a.id);
  const sb = mgr.get(b.id);
  ok(sa && sb && sa.id !== sb.id && sa.state === 'recording' && sb.state === 'recording', '两路会话并行推进');
  mgr.stop(a.id);
  const sa2 = await waitStopped(mgr, a.id);
  const sb2 = mgr.get(b.id);
  ok(sa2.state === 'stopped' && sb2.state === 'recording', '停一路不影响另一路');
  mgr.stop(b.id);
}

// ---------- 连续失败：如实标注并自动收束，不伪造文本 ----------
{
  let calls = 0;
  const mgr = createNarrationRecorder({ chunkSeconds: 5, runChunk: async () => { calls++; return { error: '麦克风被占用' }; } });
  const s = mgr.start({ name: '失败验证', maxMinutes: 10 });
  const done = await waitStopped(mgr, s.id);
  ok(done.state === 'stopped' && /连续 3 块/.test(done.stopReason), '连续 3 块失败自动收束');
  ok(done.chunkCount === 3 && done.lines.every((l) => l.error.includes('麦克风被占用')), '失败块逐条如实标注错误');
  ok(done.transcript === '', '全程失败不产出任何伪造文本');
}

// ---------- 手动停止：当前块录完即收 ----------
{
  const mgr = createNarrationRecorder({
    chunkSeconds: 5,
    runChunk: async ({ index }) => { await sleep(60); return { text: '尾块' + index }; },
  });
  const s = mgr.start({ name: '收尾验证', maxMinutes: 10 });
  await sleep(20);
  const r = mgr.stop(s.id);
  ok(r.state === 'stopped' && r.stopReason === '手动停止', '停止请求立即标记');
  await sleep(100); // 等进行中的块真正落账（60ms 后 resolve）
  const done = mgr.get(s.id);
  ok(done.chunkCount >= 1 && /尾块0/.test(done.transcript), '进行中的块录完后内容保留');
  ok(mgr.stop('no-such-id').error === '旁白会话不存在', '停止不存在的会话如实报错');
}

// ---------- 空/异常分块：空文本记空行，不中断 ----------
{
  const mgr = createNarrationRecorder({
    chunkSeconds: 5,
    runChunk: async ({ index }) => (index % 2 === 0 ? { text: '' } : { text: '偶块' + index }),
  });
  const s = mgr.start({ name: '空块验证', maxMinutes: 0.05 });
  const done = await waitStopped(mgr, s.id);
  ok(done.state === 'stopped' && done.lines.some((l) => l.empty === true), '静音空块标记为空行');
  ok(done.transcript.includes('偶块'), '空块不中断后续拼接');
}

// ---------- 工具面登记 ----------
{
  const names = listTools().map((t) => t.name);
  for (const n of ['narration_start', 'narration_status', 'narration_stop']) ok(names.includes(n), `工具已登记：${n}`);
  const st = listTools().find((t) => t.name === 'narration_start');
  ok(st.risky === true, 'narration_start 标记为高危（占用麦克风）');
  const ss = listTools().find((t) => t.name === 'narration_status');
  ok(ss.risky === false, 'narration_status 只读');
}

console.log(`\n${passed} 项旁白长录音测试全部通过`);
process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
