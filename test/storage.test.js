'use strict';
/* 存储层测试：配置/对话拆分、配额清理、图片附件落盘端点 */

const assert = require('assert');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const AstraStorage = require('../public/storage');

let passed = 0;
let failed = 0;
function ok(cond, name, detail) {
  if (cond) {
    passed += 1;
    console.log('  ✓ ' + name + (detail ? ' — ' + detail : ''));
  } else {
    failed += 1;
    console.log('  ✗ ' + name + (detail ? ' — ' + detail : ''));
  }
}

function makeKV(limit) {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem(k, v) {
      if (v.length > limit) {
        const e = new Error('quota exceeded');
        e.name = 'QuotaExceededError';
        throw e;
      }
      store.set(k, String(v));
    },
    removeItem(k) {
      store.delete(k);
    },
  };
}

/* ------------------ 存储模块逻辑 ------------------ */
(function testStorageModule() {
  console.log('\n[存储模块] 配置/对话拆分与配额清理');
  // 正常写入
  {
    const kv = makeKV(100000);
    const st = AstraStorage.createStorage(kv, {});
    const state = { profiles: [{ id: 'p1' }], settings: {}, activeProfileId: 'p1', conversations: [{ id: 'c1', messages: [] }] };
    ok(st.saveCfg(state) === true, 'saveCfg 正常写入');
    ok(st.saveConvs(state).ok === true && kv.getItem(AstraStorage.LS_KEY_CONVS).includes('c1'), 'saveConvs 正常写入');
    ok(kv.getItem(AstraStorage.LS_KEY_CFG).includes('p1'), '配置与对话分别落在两个 key');
  }
  // 配额不足 → 清最旧非当前对话，保留当前
  {
    const kv = makeKV(600);
    const toasts = [];
    const st = AstraStorage.createStorage(kv, { toast: (m) => toasts.push(m) });
    const big = 'x'.repeat(300);
    const state = {
      profiles: [],
      settings: {},
      activeProfileId: 'keep',
      conversations: [
        { id: 'old1', messages: [{ role: 'user', content: big }] },
        { id: 'old2', messages: [{ role: 'user', content: big }] },
        { id: 'keep', messages: [{ role: 'user', content: big }] },
      ],
    };
    const r = st.saveConvs(state);
    st.notify(r);
    ok(r.ok === true && r.prunedConvos === 2, '配额不足时清理 2 个旧对话后写入成功');
    ok(state.conversations.length === 1 && state.conversations[0].id === 'keep', '当前对话始终保留');
    ok(toasts.length === 1, '清理后给出一次性提示');
  }
  // 仅剩当前对话 → 裁消息到 30 条
  {
    const kv = makeKV(4000);
    const st = AstraStorage.createStorage(kv, {});
    const state = {
      profiles: [],
      settings: {},
      activeProfileId: 'a',
      conversations: [{ id: 'a', messages: Array.from({ length: 80 }, (_, i) => ({ role: 'user', content: 'y'.repeat(40) + i })) }],
    };
    const r = st.saveConvs(state);
    ok(r.ok === true && r.trimmedMsgs === 50 && state.conversations[0].messages.length === st.KEEP_MSGS, '仅剩当前对话时裁剪消息到保留上限');
  }
  // 彻底失败不崩溃
  {
    const kv = makeKV(100);
    const st = AstraStorage.createStorage(kv, {});
    const state = { profiles: [], settings: {}, activeProfileId: 'a', conversations: [{ id: 'a', messages: [{ role: 'user', content: 'z'.repeat(500) }] }] };
    ok(st.saveConvs(state).ok === false, '无法再裁时返回失败且不抛异常');
  }
  // 提示只出现一次
  {
    const kv = makeKV(600);
    const toasts = [];
    const st = AstraStorage.createStorage(kv, { toast: (m) => toasts.push(m) });
    const mk = () => ({
      profiles: [],
      settings: {},
      activeProfileId: 'k',
      conversations: [
        { id: 'o', messages: [{ role: 'user', content: 'x'.repeat(400) }] },
        { id: 'k', messages: [{ role: 'user', content: 'x'.repeat(400) }] },
      ],
    });
    let r = st.saveConvs(mk());
    st.notify(r);
    r = st.saveConvs(mk());
    st.notify(r);
    ok(toasts.length === 1, '同一会话内配额提示只出现一次');
  }
})();

/* ------------------ 附件落盘端点 ------------------ */
async function testAttachEndpoints() {
  console.log('\n[附件端点] /api/attachments 写入与读取');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-attach-'));
  const PORT = 3297;
  const app = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), ASTRA_NO_OPEN: '1', ASTRA_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let appLog = '';
  app.stdout.on('data', (d) => (appLog += d));
  app.stderr.on('data', (d) => (appLog += d));

  const base = `http://127.0.0.1:${PORT}`;
  const up = await new Promise((resolve) => {
    const t0 = Date.now();
    const tick = async () => {
      try {
        const r = await fetch(base + '/api/info');
        resolve(r.ok);
      } catch (_) {
        if (Date.now() - t0 > 20000) resolve(false);
        else setTimeout(tick, 300);
      }
    };
    tick();
  });
  try {
    ok(up, '测试服务启动');
    if (!up) throw new Error('服务未启动：' + appLog.slice(-400));

    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const post = await fetch(base + '/api/attachments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mime: 'image/png', data: png1x1 }),
    });
    const pdata = await post.json();
    ok(post.ok && pdata.ok && /^[0-9a-fA-F-]{36}$/.test(pdata.id || ''), 'POST /api/attachments 返回引用 id');

    const get = await fetch(base + '/api/attachments/' + pdata.id);
    const buf = Buffer.from(await get.arrayBuffer());
    ok(get.status === 200 && get.headers.get('content-type') === 'image/png' && buf.length === 70, 'GET 按原字节返回图片', buf.length + ' bytes');
    ok(Buffer.compare(buf, Buffer.from(png1x1, 'base64')) === 0, '字节内容与上传一致');

    const miss = await fetch(base + '/api/attachments/' + 'ffffffff-ffff-ffff-ffff-ffffffffffff');
    ok(miss.status === 404, '不存在的 id 返回 404');

    const bad = await fetch(base + '/api/attachments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mime: 'application/zip', data: png1x1 }),
    });
    ok(bad.status === 400, '非图片类型被拒绝');

    const dir = path.join(dataDir, 'attachments');
    ok(fs.existsSync(dir) && fs.readdirSync(dir).length === 1, '附件写入 data/attachments/ 磁盘目录');
  } finally {
    try {
      app.kill();
    } catch (_) {}
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

(async () => {
  await testAttachEndpoints();
  console.log(`\nstorage 测试：${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('测试执行异常：', err);
  process.exit(1);
});
