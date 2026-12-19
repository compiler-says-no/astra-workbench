#!/usr/bin/env node
'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { createEngine, status, listApps, VERSION } = require('../lib/engine');
const { startHttpServer } = require('../lib/http-server');
const { startStdioServer } = require('../lib/stdio-server');
const { buildConfig, clientKey, mergeConfigFile, BIN } = require('../lib/config');
const { TOOLS } = require('../lib/protocol');
const settings = require('../lib/settings');

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) out.flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (argv[i + 1] && !argv[i + 1].startsWith('-') && !['write', 'json', 'stdio', 'run', 'help'].includes(a.slice(2))) {
        out.flags[a.slice(2)] = argv[++i];
      } else out.flags[a.slice(2)] = true;
    } else out._.push(a);
  }
  return out;
}

function checkPortFree(port, host) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', (err) => resolve({ free: false, error: err.code || err.message }));
    s.once('listening', () => s.close(() => resolve({ free: true })));
    s.listen(port, host);
  });
}

function fetchHealth(host, port) {
  return new Promise((resolve) => {
    const http = require('http');
    const req = http.get({ host: host === '0.0.0.0' ? '127.0.0.1' : host, port, path: '/health', timeout: 1500 }, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => {
        try { resolve({ ok: res.statusCode === 200, data: JSON.parse(data) }); }
        catch (_) { resolve({ ok: false }); }
      });
    });
    req.on('error', () => resolve({ ok: false }));
    req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve({ ok: false }); });
  });
}

function printHelp() {
  console.log(`Astra Bridge v${VERSION} · OpenSkydive 风格的本地电脑操作 MCP 服务

用法：
  astra-bridge serve [--port 18791] [--host 127.0.0.1]    启动 HTTP MCP 服务（推荐，多 Agent 共用）
  astra-bridge stdio                                        启动 stdio MCP 服务（给只支持 stdio 的客户端）
  astra-bridge doctor [--port 18791] [--json]               环境自检（权限、辅助工具、端口、服务状态）
  astra-bridge apps                                         列出当前运行的应用（排查目标应用名）
  astra-bridge config <client> [--write] [--stdio]          输出接入配置
  astra-bridge status                                       查看全局操作锁/当前任务/配置
  astra-bridge stop | resume | cancel [--reason 原因]       全局停止 / 恢复 / 取消当前操作
  astra-bridge audit [--limit 50]                           查看最近调用审计日志
  astra-bridge help | version

支持的客户端：claude-code / trae / workbuddy / doubao（豆包工作）/ deepseek / cursor / vscode / generic

MCP 工具：${TOOLS.map((t) => t.name).join(' / ')}
默认端点：http://127.0.0.1:18791/mcp
`);
}

async function cmdDoctor(flags) {
  const port = Number(flags.port || process.env.ASTRA_BRIDGE_PORT || 18791);
  const host = flags.host || process.env.ASTRA_BRIDGE_HOST || '127.0.0.1';
  const st = await status();
  const pfree = await checkPortFree(port, host === '0.0.0.0' ? '0.0.0.0' : host);
  const health = await fetchHealth(host, port);
  const checks = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push({ name: 'Node.js >= 18', ok: nodeMajor >= 18, detail: process.version });
  checks.push({ name: '平台', ok: process.platform === 'darwin' || process.platform === 'win32', detail: process.platform + ' ' + process.arch });
  checks.push({ name: 'AX 辅助工具', ok: Boolean(st.ok !== false), detail: st.error || '可用' });
  if (process.platform === 'darwin') {
    checks.push({ name: '辅助功能权限 (Accessibility)', ok: Boolean(st.trusted), detail: st.trusted ? '已授权' : '未授权：系统设置 → 隐私与安全性 → 辅助功能，勾选运行本服务的终端 / Node / Astra 工作台' });
    checks.push({ name: '屏幕录制权限 (Screen Recording)', ok: Boolean(st.screenRecording), detail: st.screenRecording ? '已授权' : '未授权：系统设置 → 隐私与安全性 → 屏幕录制，勾选运行本服务的终端 / Node / Astra 工作台' });
  } else if (process.platform === 'win32') {
    checks.push({ name: '后台无障碍模式', ok: st.ok !== false && st.background !== false, detail: st.error || 'Windows 使用 UI Automation + 窗口截图 + PostMessage 后台输入' });
  } else {
    checks.push({ name: '后台无障碍模式', ok: false, detail: '当前系统不支持屏幕控制' });
  }
  checks.push({ name: `端口 ${port}`, ok: pfree.free || health.ok, detail: health.ok ? `已有 Astra Bridge 在运行（${health.data && health.data.version}）` : pfree.free ? '空闲' : '被占用（可换 --port 或关闭占用进程）' });
  checks.push({ name: '屏幕尺寸', ok: Boolean(st.screen && st.screen.w), detail: st.screen ? `${st.screen.w}x${st.screen.h}` : '未知' });

  if (flags.json) {
    console.log(JSON.stringify({ version: VERSION, checks, status: st, port, running: health.ok, health: health.data || null }, null, 2));
    return checks.every((c) => c.ok) ? 0 : 1;
  }
  console.log(`Astra Bridge v${VERSION} 自检`);
  for (const c of checks) console.log(`${c.ok ? '✓' : '✗'} ${c.name} — ${c.detail}`);
  console.log('');
  if (checks.every((c) => c.ok)) {
    console.log(`一切就绪。启动：node "${BIN}" serve --port ${port}`);
    console.log(`接入：node "${BIN}" config claude-code（或其他客户端）`);
  } else {
    console.log('请先修复上面标 ✗ 的项目。macOS 权限变更后需要完全退出并重启运行本服务的终端/Node 进程。');
  }
  return checks.every((c) => c.ok) ? 0 : 1;
}

async function cmdConfig(clientArg, flags) {
  if (!clientArg) {
    console.log('用法：astra-bridge config <claude-code|trae|workbuddy|doubao|deepseek|cursor|vscode|generic> [--write] [--stdio]');
    return 1;
  }
  const port = Number(flags.port || process.env.ASTRA_BRIDGE_PORT || 18791);
  const host = flags.host || process.env.ASTRA_BRIDGE_HOST || '127.0.0.1';
  const key = clientKey(clientArg);
  const cfg = buildConfig(key, { port, host });
  const useStdio = Boolean(flags.stdio);
  const payload = useStdio ? cfg.stdioJson || cfg.stdio : cfg.json || cfg.http || cfg;

  if (flags.write) {
    if (cfg.configPath) {
      const entry = useStdio
        ? (key === 'vscode' ? { type: 'stdio', command: process.execPath, args: [BIN, 'stdio'] } : cfg.stdioJson.mcpServers['astra-bridge'])
        : (key === 'vscode' ? { type: 'http', url: cfg.endpoint } : cfg.json.mcpServers['astra-bridge']);
      try {
        const p = mergeConfigFile(cfg.configPath, key, entry);
        console.log(`已写入配置：${p}`);
        console.log('（已自动备份原配置为 .bak-时间戳；重启对应客户端生效）');
      } catch (err) {
        console.error('写入失败：' + err.message);
        console.log('请手动把下面的 JSON 合并到配置中：');
        console.log(JSON.stringify({ mcpServers: { 'astra-bridge': entry } }, null, 2));
        return 1;
      }
    } else {
      console.log('该客户端没有固定可写的配置路径，请按下面内容手动添加：');
    }
  }

  console.log(`\n=== ${key} 接入 Astra Bridge ===`);
  for (const s of cfg.steps || []) console.log(s);
  console.log('');
  if (cfg.format === 'claude-cli') {
    if (useStdio) {
      console.log('stdio 接入命令：');
      console.log(cfg.stdio.command);
    } else {
      console.log('HTTP 接入命令：');
      console.log(cfg.http.command);
      console.log('\n或 stdio 接入命令：');
      console.log(cfg.stdio.command);
    }
  } else {
    console.log(useStdio ? 'stdio 配置：' : 'HTTP 配置：');
    console.log(JSON.stringify(payload, null, 2));
    if (!useStdio && cfg.stdioJson) {
      console.log('\n（如果客户端只支持 stdio，加 --stdio 输出 stdio 配置）');
    }
  }
  if (cfg.note) console.log('\n说明：' + cfg.note);
  return 0;
}

function httpControl(port, host, method, pathname, body) {
  return new Promise((resolve) => {
    const http = require('http');
    const cfg = settings.readConfig();
    const token = cfg.token || process.env.ASTRA_BRIDGE_TOKEN || '';
    const data = body ? JSON.stringify(body) : '';
    const req = http.request({
      host: host === '0.0.0.0' ? '127.0.0.1' : host, port, path: pathname, method,
      timeout: 3000,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
    }, (res) => {
      let out = '';
      res.on('data', (d) => (out += d));
      res.on('end', () => {
        try { resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, code: res.statusCode, data: JSON.parse(out) }); }
        catch (_) { resolve({ ok: false, code: res.statusCode, data: out }); }
      });
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve({ ok: false, error: 'request timeout' }); });
    if (data) req.write(data);
    req.end();
  });
}

async function cmdControl(cmdName, flags) {
  const cfg = settings.readConfig();
  const port = Number(flags.port || process.env.ASTRA_BRIDGE_PORT || cfg.port || 18791);
  const host = flags.host || process.env.ASTRA_BRIDGE_HOST || cfg.host || '127.0.0.1';
  if (cmdName === 'status') {
    const r = await httpControl(port, host, 'GET', '/control/status');
    if (!r.ok) { console.error('无法连接 Astra Bridge：' + (r.error || `HTTP ${r.code}`)); return 1; }
    console.log(JSON.stringify(r.data, null, 2));
    return 0;
  }
  if (cmdName === 'audit') {
    const limit = Number(flags.limit || 50);
    const r = await httpControl(port, host, 'GET', `/audit?limit=${limit}`);
    if (!r.ok) { console.error('无法连接 Astra Bridge：' + (r.error || `HTTP ${r.code}`)); return 1; }
    for (const e of (r.data && r.data.entries) || []) {
      console.log(`[${e.at}] ${e.tool}${e.ok === false ? ' ✗' : ' ✓'} ${e.app || e.action || ''} ${e.to === false ? '' : ''}${e.total_steps ? `${e.ok_steps || 0}/${e.total_steps} 步` : ''}${e.error ? ' — ' + e.error : ''}${e.source ? ` (${e.source}${e.client ? ':' + e.client : ''})` : ''}`);
    }
    if (!r.data || !r.data.entries || !r.data.entries.length) console.log('（暂无审计记录）');
    return 0;
  }
  const map = { stop: ['POST', '/control/stop'], resume: ['POST', '/control/resume'], cancel: ['POST', '/control/cancel'] };
  const [method, pathname] = map[cmdName] || [];
  if (!method) return 1;
  const r = await httpControl(port, host, method, pathname, { reason: flags.reason ? String(flags.reason) : '' });
  if (!r.ok) { console.error('无法连接 Astra Bridge：' + (r.error || `HTTP ${r.code}`)); return 1; }
  console.log(JSON.stringify(r.data, null, 2));
  return 0;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const cmd = parsed._[0] || 'serve';
  const flags = parsed.flags;

  if (cmd === 'help' || cmd === '--help' || cmd === '-h' || flags.help) {
    printHelp();
    return 0;
  }
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    console.log(VERSION);
    return 0;
  }
  if (cmd === 'stdio') {
    startStdioServer();
    return null; // keep process alive
  }
  if (cmd === 'doctor') {
    return cmdDoctor(flags);
  }
  if (cmd === 'apps') {
    const apps = await listApps();
    if (!apps.length) {
      console.log(process.platform === 'darwin' ? '没有可列出的应用或辅助功能未授权' : '当前系统暂不支持列出应用');
      return 0;
    }
    for (const a of apps) {
      console.log(`${a.active ? '●' : ' '} ${a.name}  pid=${a.pid}  ${a.bundleId || ''}${a.window ? `  window=${a.window.w}x${a.window.h}@(${a.window.x},${a.window.y})` : ''}`);
    }
    return 0;
  }
  if (cmd === 'config' || cmd === 'configure') {
    return cmdConfig(parsed._[1], flags);
  }
  if (['status', 'stop', 'resume', 'cancel', 'audit'].includes(cmd)) {
    return cmdControl(cmd, flags);
  }
  if (cmd === 'serve') {
    const scfg = settings.readConfig();
    const port = Number(flags.port || process.env.ASTRA_BRIDGE_PORT || scfg.port || 18791);
    const host = flags.host || process.env.ASTRA_BRIDGE_HOST || scfg.host || '127.0.0.1';
    const srv = await startHttpServer({ port, host });
    console.log(`Astra Bridge v${VERSION} HTTP MCP 已启动`);
    console.log(`  MCP 端点：${srv.endpoint}`);
    console.log(`  健康检查：http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${srv.port}/health`);
    console.log(`  工具：${TOOLS.map((t) => t.name).join(' / ')}`);
    console.log(`  自检：node "${BIN}" doctor --port ${srv.port}`);
    console.log('  按 Ctrl+C 停止');
    const stop = async () => { try { await srv.close(); } catch (_) {} process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return null;
  }
  console.error(`未知命令：${cmd}\n`);
  printHelp();
  return 1;
}

main().then((code) => {
  if (typeof code === 'number') process.exit(code);
}).catch((err) => {
  console.error('Astra Bridge 出错：' + ((err && err.stack) || err));
  process.exit(1);
});