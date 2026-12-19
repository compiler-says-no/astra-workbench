'use strict';

const readline = require('readline');
const { createEngine, VERSION } = require('./engine');
const { handleRpc } = require('./protocol');

function startStdioServer() {
  const engine = createEngine({ owner: 'stdio' });
  process.stderr.write(`[astra-bridge] stdio MCP server v${VERSION} ready (tools: observe, act, control)\n`);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let clientName = 'stdio';
  let writeChain = Promise.resolve();
  const pending = new Set();

  const write = (obj) => {
    if (!obj) return Promise.resolve();
    writeChain = writeChain.then(() => new Promise((resolve) => {
      try {
        process.stdout.write(JSON.stringify(obj) + '\n', () => resolve());
      } catch (_) {
        resolve();
      }
    }));
    return writeChain;
  };

  const ctx = () => ({
    source: 'stdio',
    clientName,
    sessionId: 'stdio',
    sendNotification: (method, params) => { write({ jsonrpc: '2.0', method, params }); },
  });

  async function processMessage(msg) {
    if (msg && msg.method === 'initialize' && msg.params && msg.params.clientInfo && msg.params.clientInfo.name) {
      clientName = String(msg.params.clientInfo.name).slice(0, 80);
    }
    if (Array.isArray(msg)) {
      const out = [];
      for (const one of msg) {
        const r = await handleRpc(engine, one, ctx());
        if (r) out.push(r);
      }
      if (out.length) await write(out);
      return;
    }
    const reply = await handleRpc(engine, msg, ctx());
    if (reply) await write(reply);
  }

  rl.on('line', (line) => {
    const raw = String(line || '').trim();
    if (!raw) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (_) {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    // 通知立即处理，不排在长任务后面（notifications/cancelled 能中止正在运行的 act）
    const isNotification = !Array.isArray(msg) && msg && (msg.id === undefined || msg.id === null);
    if (isNotification) {
      handleRpc(engine, msg, ctx()).catch((err) => {
        process.stderr.write('[astra-bridge] notification error: ' + ((err && err.message) || err) + '\n');
      });
      return;
    }
    // 普通请求并发处理（act 内部有全局操作锁，其他请求仍可及时响应，如 ping / control / cancel）
    const task = processMessage(msg)
      .catch((err) => {
        process.stderr.write('[astra-bridge] stdio error: ' + ((err && err.stack) || err) + '\n');
      })
      .finally(() => pending.delete(task));
    pending.add(task);
  });

  rl.on('close', () => {
    Promise.allSettled([...pending]).then(() => writeChain).then(() => setTimeout(() => process.exit(0), 30));
  });
  process.stdin.on('error', () => {});
  process.stdout.on('error', () => {});
}

module.exports = { startStdioServer };
