#!/usr/bin/env node
'use strict';

/**
 * Astra 工作台 CLI（thin client）：调用本机已运行的 Astra 服务 API，输出 JSON。
 * 适合 CI / 脚本 / 无桌面环境读取状态、工具清单、用量账本、审计日志等。
 *
 * 用法：
 *   node bin/astra.js [--host 127.0.0.1] [--port 3210] [--json] <command> [args]
 *   astra info                     服务信息
 *   astra tools                    工具清单（含 schemaVersion / riskLevel）
 *   astra usage [--days 7]         用量账本（按天聚合）
 *   astra audit [--limit 50]       操作日志
 *   astra config                   工作区设置（AGENTS.md 路径与内容）
 *   astra doctor                   运行诊断
 *   astra bridge status            Bridge 状态
 *
 * 说明：本 CLI 不启动服务；请先运行 `node server.js`（桌面版会随应用启动）。
 * 所有输出默认为 JSON；--json 显式声明等价。
 */

const http = require('http');

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = a.slice(2, eq === -1 ? undefined : eq);
      if (eq !== -1) out.flags[key] = a.slice(eq + 1);
      else if (argv[i + 1] && !argv[i + 1].startsWith('-')) out.flags[key] = argv[++i];
      else out.flags[key] = true;
    } else out._.push(a);
  }
  return out;
}

function getJson(host, port, path) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path, headers: { Accept: 'application/json' } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let data;
        try { data = JSON.parse(body); } catch (_) { data = { raw: body.slice(0, 2000) }; }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.setTimeout(5000, () => { req.destroy(new Error('请求超时')); });
  });
}

async function main() {
  const argv = parseArgs(process.argv.slice(2));
  const host = String(argv.flags.host || '127.0.0.1');
  const port = Number(argv.flags.port || 3210);
  const cmd = argv._[0] || 'help';
  const sub = argv._[1] || '';

  const routes = {
    info: () => ['/api/info', (d) => d],
    tools: () => ['/api/tools', (d) => d.tools || d],
    usage: () => [`/api/usage?days=${Number(argv.flags.days) || 0}`, (d) => d],
    audit: () => [`/api/audit?limit=${Number(argv.flags.limit) || 50}`, (d) => d.entries || d],
    config: () => [`/api/memory?workspace=${encodeURIComponent(argv.flags.workspace || process.cwd())}`, (d) => d],
    doctor: () => ['/api/doctor', (d) => d],
    'bridge:status': () => ['/api/bridge/status', (d) => d],
    'bridge:audit': () => ['/api/bridge/audit?limit=50', (d) => d],
  };
  const key = cmd === 'bridge' && sub ? `bridge:${sub}` : cmd;
  if (key === 'help' || !routes[key]) {
    console.log(JSON.stringify({
      ok: false,
      usage: 'node bin/astra.js [--host H] [--port P] <info|tools|usage|audit|config|doctor|bridge status|bridge audit>',
      note: '需先运行 node server.js',
    }, null, 2));
    process.exitCode = cmd === 'help' ? 0 : 1;
    return;
  }

  const [path, pick] = routes[key]();
  const r = await getJson(host, port, path);
  if (r.error) {
    console.log(JSON.stringify({ ok: false, error: `无法连接 Astra 服务 ${host}:${port}：${r.error}`, hint: '先运行 node server.js' }, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(pick(r.data), null, 2));
}

main().catch((e) => {
  console.log(JSON.stringify({ ok: false, error: e.message }, null, 2));
  process.exitCode = 1;
});
