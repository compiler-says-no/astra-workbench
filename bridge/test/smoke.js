'use strict';

/**
 * Astra Bridge 冒烟测试：不移动鼠标、不点击真实界面（只做 observe / dry-run / 控制与配置）。
 * 覆盖：HTTP MCP（initialize / tools/list / observe / act dry-run / control / SSE progress）、
 *       全局停止/恢复、只读模式、危险动作审批、审计、Token、配置、stdio MCP、配置生成。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// 隔离测试数据目录，避免污染真实 data/bridge-config.json 与 bridge-audit.log
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-bridge-smoke-'));
process.env.ASTRA_DATA_DIR = TMP_DATA;

const { startHttpServer } = require('../lib/http-server');
const { buildConfig, BIN } = require('../lib/config');
const { VERSION } = require('../lib/engine');

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) {
    pass++;
    console.log(`✓ ${name}`);
  } else {
    fail++;
    console.log(`✗ ${name}${extra ? ' — ' + extra : ''}`);
  }
}

async function rpc(base, sessionId, method, params, extraHeaders) {
  const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await fetch(base + '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method, params: params || {} }) });
  const sid = res.headers.get('mcp-session-id') || sessionId;
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) {}
  return { res, json, text, sessionId: sid };
}

function resultText(r) {
  const res = r && r.json && r.json.result;
  return res && res.content && res.content[0] ? String(res.content[0].text || '') : '';
}

async function callTool(base, sid, name, args, extraHeaders) {
  return rpc(base, sid, 'tools/call', { name, arguments: args || {} }, extraHeaders);
}

async function postJson(base, p, body, headers) {
  const res = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(headers || {}) }, body: JSON.stringify(body || {}) });
  return { res, json: await res.json().catch(() => null) };
}

async function main() {
  const srv = await startHttpServer({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${srv.port}`;
  const app = process.platform === 'darwin' ? 'Finder' : '';
  try {
    ok(VERSION === '0.5.0', 'Bridge 版本为 0.5.0', VERSION);
    const health = await fetch(base + '/health').then((r) => r.json());
    ok(health.ok && Array.isArray(health.tools) && health.tools.includes('observe') && health.tools.includes('computer_observe') && health.tools.includes('overlay_arrow') && health.tools.includes('session_start'), 'HTTP /health 返回完整语义化工具列表', JSON.stringify(health.tools));
    ok(health.version === '0.5.0' && health.action && health.action.busy === false, '/health 返回 version 与 action 状态');
    ok(health.config && health.config.read_only === false && health.config.require_approval === false, '/health 返回 config 摘要');

    let r = await rpc(base, '', 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke', version: '1.0' } });
    ok(r.res.status === 200 && r.json && r.json.result && r.json.result.serverInfo.name === 'astra-bridge', 'HTTP initialize');
    ok(r.json && r.json.result && r.json.result.capabilities && r.json.result.capabilities.tools && r.json.result.capabilities.tools.listChanged === true, 'initialize 声明 tools.listChanged');
    ok(Boolean(r.sessionId), 'HTTP 返回 Mcp-Session-Id');
    const sid = r.sessionId;

    r = await rpc(base, sid, 'tools/list', {});
    const tools = (r.json && r.json.result && r.json.result.tools) || [];
    const names = tools.map((t) => t.name);
    ok(['observe','act','control','computer_observe','computer_act','computer_wait','computer_verify','computer_guide','window_list','window_focus','window_resize','window_move','session_start','session_status','session_stop','session_history','overlay_highlight','overlay_circle','overlay_rectangle','overlay_arrow','overlay_text','overlay_pointer','overlay_spotlight','overlay_clear'].every((n) => names.includes(n)), 'tools/list 包含旧工具与语义化/窗口/会话/标注工具', names.join(','));
    const obsSchema = tools.find((t) => t.name === 'observe');
    ok(obsSchema && obsSchema.inputSchema && obsSchema.inputSchema.properties && ['window', 'list_windows', 'offset', 'interactive_only', 'fields', 'ocr'].every((k) => k in obsSchema.inputSchema.properties), 'observe schema 新增 window/list_windows/offset/interactive_only/fields/ocr');
    const actSchema = tools.find((t) => t.name === 'act');
    ok(actSchema && actSchema.inputSchema && actSchema.inputSchema.properties && ['approve', 'window', 'lock_timeout_ms', 'include_diagnostics', 'verify_timeout_ms'].every((k) => k in actSchema.inputSchema.properties), 'act schema 新增 approve/window/lock_timeout_ms/include_diagnostics/verify_timeout_ms');
    const ctlSchema = tools.find((t) => t.name === 'control');
    ok(ctlSchema && ctlSchema.inputSchema && ctlSchema.inputSchema.properties && ctlSchema.inputSchema.properties.action && ctlSchema.inputSchema.properties.action.enum.includes('stop'), 'control schema 存在且支持 stop');

    r = await callTool(base, sid, 'observe', Object.assign({ include_screenshot: false, max_elements: 12 }, app ? { app } : {}));
    ok(!r.json.result.isError && /observation_id:/.test(resultText(r)), 'observe 返回 observation_id', resultText(r).slice(0, 180));

    r = await callTool(base, sid, 'act', { dry_run: true, steps: [{ type: 'wait', ms: 10 }, { type: 'verify', verify: {} }] });
    ok(!r.json.result.isError && /dry-run/.test(resultText(r)), 'act dry-run 返回计划校验结果', resultText(r));

    // 新步骤类型 dry-run：wait_for / click_text / 校验字段
    r = await callTool(base, sid, 'act', {
      dry_run: true,
      steps: [
        { type: 'wait_for', ocr_contains: '登录', timeout_ms: 300, interval_ms: 50 },
        { type: 'click', x: 120, y: 120 },
        { type: 'verify', element_attr: { title: '确定', truthy: true } },
      ],
    });
    ok(!r.json.result.isError && /wait_for/.test(resultText(r)) && /click/.test(resultText(r)) && /将操作/.test(resultText(r)), 'act dry-run 支持 wait_for / click / element_attr', resultText(r));

    // control 工具
    r = await callTool(base, sid, 'control', { action: 'status' });
    ok(!r.json.result.isError && /"busy"\s*:\s*false/.test(resultText(r)), 'control status 返回状态', resultText(r));

    // 全局停止 → act 被拒 → 恢复
    r = await callTool(base, sid, 'control', { action: 'stop', reason: 'smoke' });
    ok(!r.json.result.isError, 'control stop 成功');
    let h2 = await fetch(base + '/health').then((x) => x.json());
    ok(h2.action && h2.action.stopped === true, '/health action.stopped=true');
    r = await callTool(base, sid, 'act', { dry_run: true, steps: [{ type: 'wait', ms: 5 }] });
    ok(r.json.result.isError && /停止|stopped/.test(resultText(r)), '全局停止后 act 被拒绝', resultText(r).slice(0, 160));
    r = await callTool(base, sid, 'control', { action: 'resume' });
    ok(!r.json.result.isError, 'control resume 成功');
    h2 = await fetch(base + '/health').then((x) => x.json());
    ok(h2.action && h2.action.stopped === false, '/health action.stopped=false');

    // 只读模式
    let cfg = await postJson(base, '/config', { read_only: true });
    ok(cfg.json && cfg.json.ok && cfg.json.read_only === true, 'POST /config 开启只读模式');
    r = await callTool(base, sid, 'act', { steps: [{ type: 'click', x: 20, y: 20 }] });
    ok(r.json.result.isError && /只读|read-only/.test(resultText(r)), '只读模式阻止 act 执行', resultText(r).slice(0, 160));
    r = await callTool(base, sid, 'act', { dry_run: true, steps: [{ type: 'wait', ms: 5 }] });
    ok(!r.json.result.isError, '只读模式仍允许 dry_run');
    await postJson(base, '/config', { read_only: false });

    // 危险动作审批
    await postJson(base, '/config', { require_approval: true });
    r = await callTool(base, sid, 'act', { steps: [{ type: 'key', keys: 'cmd+q' }] });
    ok(r.json.result.isError && /审批|approval|approve/i.test(resultText(r)), '危险动作未审批被拦截', resultText(r).slice(0, 200));
    await postJson(base, '/config', { require_approval: false });

    // 审计日志
    const audit = await fetch(base + '/audit?limit=100').then((x) => x.json());
    const toolsAudited = (audit.entries || []).map((e) => e.tool);
    ok(audit.ok && toolsAudited.includes('observe') && toolsAudited.includes('act') && toolsAudited.includes('control') && toolsAudited.includes('config'), '审计日志记录 observe/act/control/config', toolsAudited.join(','));

    // SSE Streamable HTTP + progress 通知
    const sseRes = await fetch(base + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9001, method: 'tools/call', params: { name: 'act', arguments: { steps: [{ type: 'wait', ms: 30 }], verify: false }, _meta: { progressToken: 'p1' } } }),
    });
    const sseBody = await sseRes.text();
    ok(String(sseRes.headers.get('content-type') || '').includes('text/event-stream'), 'POST Accept SSE 返回 text/event-stream');
    ok((sseBody.match(/event: message/g) || []).length >= 2 && /notifications\/progress/.test(sseBody), 'SSE 返回 progress 通知与最终结果', sseBody.slice(0, 220));

    // 通知取消不会报错（202）
    const cancelRes = await fetch(base + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { reason: 'smoke-cancel' } }),
    });
    ok(cancelRes.status === 202, 'notifications/cancelled 返回 202');

    // 独立 Token 服务
    const srv2 = await startHttpServer({ port: 0, host: '127.0.0.1', token: 'smoke-secret' });
    const base2 = `http://127.0.0.1:${srv2.port}`;
    try {
      const h = await fetch(base2 + '/health');
      ok(h.status === 200, 'Token 服务 /health 免认证');
      const unauth = await rpc(base2, '', 'tools/list', {});
      ok(unauth.res.status === 401, 'Token 服务未携带 Token 返回 401');
      const authed = await rpc(base2, '', 'initialize', { protocolVersion: '2025-03-26' }, { Authorization: 'Bearer smoke-secret' });
      ok(authed.res.status === 200 && authed.json && authed.json.result, 'Token 服务携带 Bearer Token 成功');
    } finally {
      await srv2.close();
    }

    // stdio 传输
    const stdio = await new Promise((resolve) => {
      const child = spawn(process.execPath, [BIN, 'stdio'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ASTRA_DATA_DIR: TMP_DATA } });
      const lines = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'smoke-stdio', version: '1.0' } } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'observe', arguments: { app: app || undefined, include_screenshot: false, max_elements: 10 } } }),
        JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'control', arguments: { action: 'status' } } }),
      ];
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d.toString('utf8')));
      child.stderr.on('data', (d) => (err += d.toString('utf8')));
      child.on('close', (code) => resolve({ code, out, err }));
      child.stdin.end(lines.join('\n') + '\n');
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 20000);
    });
    const msgs = stdio.out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    ok(msgs.some((m) => m.id === 1 && m.result && m.result.serverInfo), 'stdio initialize', stdio.err.slice(0, 200));
    ok(msgs.some((m) => m.id === 2 && m.result && m.result.tools && m.result.tools.length >= 41), 'stdio tools/list 返回 >=41 个工具');
    ok(msgs.some((m) => m.id === 3 && m.result && !m.result.isError), 'stdio observe');
    ok(msgs.some((m) => m.id === 4 && m.result && !m.result.isError), 'stdio control');

    const cfgC = buildConfig('claude-code');
    ok(cfgC.format === 'claude-cli' && /claude mcp add/.test(cfgC.http.command), 'config claude-code 生成');
    const cfgT = buildConfig('trae');
    ok(cfgT.json && cfgT.json.mcpServers && cfgT.json.mcpServers['astra-bridge'].url, 'config trae 生成');
    const cfgW = buildConfig('workbuddy');
    ok(cfgW.json && cfgW.json.mcpServers['astra-bridge'].url, 'config workbuddy 生成');
    const cfgD = buildConfig('豆包工作');
    ok(cfgD.json && cfgD.json.mcpServers['astra-bridge'].url, 'config 豆包工作 生成');
  } finally {
    await srv.close();
    try { fs.rmSync(TMP_DATA, { recursive: true, force: true }); } catch (_) {}
  }
  console.log(`\n${fail ? '✗' : '✓'} smoke: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error('smoke 异常：', err);
  process.exit(1);
});
