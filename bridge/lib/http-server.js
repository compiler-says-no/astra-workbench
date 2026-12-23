'use strict';

const http = require('http');
const crypto = require('crypto');
const engineApi = require('./engine');
const { createEngine, status, statusFast, VERSION, getActionState, stopAll, resumeAll, cancelActiveAction } = engineApi;
const { handleRpc, TOOLS, visibleTools } = require('./protocol');
const settings = require('./settings');

function isLoopbackHostname(h) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(h || '').toLowerCase());
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Body too large'));
        try { req.destroy(); } catch (_) {}
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, code, obj, extraHeaders) {
  if (res.headersSent) {
    try { res.end(); } catch (_) {}
    return;
  }
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function startHttpServer(opts = {}) {
  const host = opts.host || process.env.ASTRA_BRIDGE_HOST || '127.0.0.1';
  const port = opts.port !== undefined && opts.port !== null ? Number(opts.port) : Number(process.env.ASTRA_BRIDGE_PORT || 18791);
  const fixedToken = opts.token !== undefined ? String(opts.token || '').trim() : null;
  const loopback = isLoopbackHostname(host);
  const sessions = new Map(); // sessionId -> { engine, createdAt, lastSeen, clientName, streams:Set<res> }
  const MAX_SESSIONS = 32;
  const SESSION_IDLE_MS = 30 * 60 * 1000;
  const defaultEngine = createEngine({ owner: 'default' });
  const startedAt = Date.now();

  function currentToken() {
    if (fixedToken !== null) return fixedToken;
    return String(settings.readConfig().token || '').trim();
  }

  function pruneSessions() {
    const now = Date.now();
    for (const [sid, s] of sessions.entries()) {
      if (now - (s.lastSeen || s.createdAt || 0) > SESSION_IDLE_MS && (!s.streams || !s.streams.size)) {
        sessions.delete(sid);
      }
    }
    while (sessions.size > MAX_SESSIONS) {
      const oldest = [...sessions.entries()].sort((a, b) => (a[1].lastSeen || 0) - (b[1].lastSeen || 0))[0];
      if (!oldest) break;
      sessions.delete(oldest[0]);
    }
  }
  const cleanupTimer = setInterval(pruneSessions, 60 * 1000);
  if (cleanupTimer.unref) cleanupTimer.unref();

  function getSession(sessionId, createNew) {
    pruneSessions();
    if (sessionId && sessions.has(sessionId)) {
      const s = sessions.get(sessionId);
      s.lastSeen = Date.now();
      return { session: s, sessionId };
    }
    if (createNew && sessionId) {
      const eng = createEngine({ owner: 'session:' + sessionId.slice(0, 8) });
      const s = { engine: eng, createdAt: Date.now(), lastSeen: Date.now(), clientName: '', streams: new Set() };
      sessions.set(sessionId, s);
      pruneSessions();
      return { session: s, sessionId };
    }
    return { session: null, engine: defaultEngine, sessionId: sessionId || '' };
  }

  function sseWrite(res, obj, eventName) {
    try {
      res.write((eventName ? `event: ${eventName}\n` : 'event: message\n') + 'data: ' + JSON.stringify(obj) + '\n\n');
    } catch (_) {}
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = u.pathname;
    const origin = req.headers.origin;

    // 安全校验：只允许本机访问；如果允许了非 loopback 绑定，要求 token。
    if (loopback) {
      const hostHeader = String(req.headers.host || '').replace(/:\d+$/, '');
      if (!isLoopbackHostname(hostHeader)) return sendJson(res, 403, { error: 'Host 必须是本机地址' });
      if (origin) {
        try {
          const oh = new URL(origin).hostname;
          if (!isLoopbackHostname(oh)) return sendJson(res, 403, { error: '不允许跨站访问本地桥接服务' });
        } catch (_) {
          return sendJson(res, 403, { error: '非法 Origin' });
        }
      }
    }
    const token = currentToken();
    if (token && pathname !== '/health') {
      const auth = String(req.headers.authorization || '');
      const got = auth.startsWith('Bearer ') ? auth.slice(7).trim() : String(req.headers['x-astra-token'] || '').trim();
      if (got !== token) return sendJson(res, 401, { error: '需要有效的 ASTRA_BRIDGE_TOKEN' });
    }

    if (req.method === 'GET' && pathname === '/health') {
      // statusFast：缓存状态 + 后台探测，/health 秒回，避免 Windows 助手冷启动拖垮健康检查
      const st = await statusFast();
      const cfg = settings.readConfig();
      return sendJson(res, 200, {
        ok: true,
        name: 'astra-bridge',
        version: VERSION,
        platform: process.platform,
        endpoint: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/mcp`,
        tools: visibleTools().map((t) => t.name),
        uptime_sec: Math.round((Date.now() - startedAt) / 1000),
        action: getActionState(),
        config: { enabled: cfg.enabled, read_only: cfg.read_only, require_approval: cfg.require_approval, has_token: Boolean(cfg.token) },
        sessions: sessions.size,
        status: st,
      });
    }
    if (req.method === 'GET' && pathname === '/') {
      return sendJson(res, 200, {
        name: 'astra-bridge',
        version: VERSION,
        description: 'OpenSkydive 风格的本地电脑操作 MCP 服务，供 Claude Code / WorkBuddy / 豆包工作 / DeepSeek Harness / TRAE 等 Agent 接入',
        mcp_endpoint: '/mcp',
        tools: visibleTools().map((t) => t.name),
        health: '/health',
        control: { stop: 'POST /control/stop', resume: 'POST /control/resume', cancel: 'POST /control/cancel', status: 'GET /control/status' },
        audit: 'GET /audit?limit=50',
      });
    }

    // 全局控制与审计（本机脚本 / Astra 设置界面使用）
    if (pathname.startsWith('/control/')) {
      const actName = pathname.slice('/control/'.length);
      if (actName === 'status' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, ...getActionState(), config: (() => { const c = settings.readConfig(); return { enabled: c.enabled, read_only: c.read_only, require_approval: c.require_approval, has_token: Boolean(c.token) }; })() });
      }
      if (['stop', 'resume', 'cancel'].includes(actName) && req.method === 'POST') {
        let body = {};
        try { const raw = await readBody(req, 16 * 1024); if (raw) body = JSON.parse(raw); } catch (_) {}
        const reason = body && body.reason ? String(body.reason) : '';
        let r;
        if (actName === 'stop') r = stopAll(reason || 'HTTP 全局停止');
        else if (actName === 'resume') r = resumeAll();
        else r = cancelActiveAction(reason || 'HTTP 取消当前操作');
        settings.appendAudit({ tool: 'control', action: actName, reason, ok: r.ok !== false, source: 'http-control' });
        return sendJson(res, 200, r);
      }
      res.setHeader('Allow', 'GET, POST');
      return sendJson(res, 405, { error: 'Method Not Allowed' });
    }
    if (req.method === 'GET' && pathname === '/audit') {
      const limit = Math.min(Math.max(Number(u.searchParams.get('limit')) || 50, 1), 300);
      return sendJson(res, 200, { ok: true, log_file: settings.auditPath(), entries: settings.readAudit(limit) });
    }
    if (req.method === 'GET' && pathname === '/config') {
      const c = settings.readConfig();
      return sendJson(res, 200, { ok: true, ...c, token: c.token ? '***' : '' });
    }
    if (req.method === 'POST' && pathname === '/config') {
      let body = {};
      try { const raw = await readBody(req, 32 * 1024); if (raw) body = JSON.parse(raw); } catch (_) { return sendJson(res, 400, { ok: false, error: '非法 JSON' }); }
      const patch = {};
      for (const k of ['enabled', 'read_only', 'require_approval', 'host', 'port', 'token', 'audit_max_mb']) if (body[k] !== undefined) patch[k] = body[k];
      const next = settings.writeConfig(patch);
      settings.appendAudit({ tool: 'config', ok: true, changed: Object.keys(patch), source: 'http-config' });
      return sendJson(res, 200, { ok: true, ...next, token: next.token ? '***' : '', restart_required: patch.port !== undefined || patch.host !== undefined || patch.enabled !== undefined });
    }

    if (pathname !== '/mcp') return sendJson(res, 404, { error: 'Not Found', hint: 'POST /mcp 使用 MCP；GET /health 查看状态；/control/* 全局控制；/audit 查看审计' });

    if (req.method === 'GET') {
      // Streamable HTTP：Accept: text/event-stream 时保持服务器推送流；否则返回端点说明
      if (String(req.headers.accept || '').includes('text/event-stream')) {
        const sid = String(req.headers['mcp-session-id'] || '');
        const { session } = getSession(sid, false);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          ...(sid ? { 'Mcp-Session-Id': sid } : {}),
        });
        res.write(': connected to astra-bridge\n\n');
        if (session) session.streams.add(res);
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 15000);
        if (ping.unref) ping.unref();
        req.on('close', () => {
          clearInterval(ping);
          if (session) session.streams.delete(res);
        });
        return;
      }
      return sendJson(res, 200, {
        name: 'astra-bridge',
        version: VERSION,
        transport: 'streamable-http-json+sse',
        endpoint: '/mcp',
        tools: visibleTools().map((t) => t.name),
        hint: 'POST JSON-RPC 2.0 到 /mcp（initialize / notifications/initialized / tools/list / tools/call）；Accept: text/event-stream 时以 SSE 流返回',
      });
    }
    if (req.method === 'DELETE') {
      const sid = String(req.headers['mcp-session-id'] || '');
      if (sid && sessions.has(sid)) {
        const s = sessions.get(sid);
        for (const st of s.streams || []) { try { st.end(); } catch (_) {} }
        sessions.delete(sid);
      }
      return sendJson(res, 200, { ok: true });
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST, DELETE');
      return sendJson(res, 405, { error: 'Method Not Allowed' });
    }

    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      return sendJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: (err && err.message) || '读取请求失败' } });
    }
    let msg;
    try {
      msg = JSON.parse(raw || '{}');
    } catch (_) {
      return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: 请求体不是合法 JSON' } });
    }

    let sessionId = String(req.headers['mcp-session-id'] || '');
    const isInit = !Array.isArray(msg) && msg && msg.method === 'initialize';
    if (isInit && !sessionId) sessionId = crypto.randomUUID();
    const got = getSession(sessionId, Boolean(sessionId));
    const engine = got.session ? got.session.engine : defaultEngine;
    if (isInit && got.session) {
      const ci = msg.params && msg.params.clientInfo;
      if (ci && ci.name) got.session.clientName = String(ci.name).slice(0, 80);
    }
    if (!got.session && msg && msg.method && msg.method !== 'initialize' && !Array.isArray(msg)) {
      // 无 session 的请求沿用 defaultEngine
    }
    const clientName = (got.session && got.session.clientName) || String(req.headers['user-agent'] || 'http-client').slice(0, 80);
    const extra = sessionId ? { 'Mcp-Session-Id': sessionId } : {};
    const wantSSE = String(req.headers.accept || '').includes('text/event-stream');

    if (wantSSE) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        ...extra,
      });
      const sendNotification = (method, params) => sseWrite(res, { jsonrpc: '2.0', method, params });
      const ctx = { sendNotification, source: 'http', clientName, sessionId, progress: true };
      const list = Array.isArray(msg) ? msg : [msg];
      for (const one of list) {
        const r = await handleRpc(engine, one, ctx);
        if (r) sseWrite(res, r);
      }
      try { res.end(); } catch (_) {}
      return;
    }

    if (Array.isArray(msg)) {
      const out = [];
      for (const one of msg) {
        const r = await handleRpc(engine, one, { source: 'http', clientName, sessionId, sendNotification: null });
        if (r) out.push(r);
      }
      if (!out.length) {
        res.writeHead(202, extra);
        return res.end();
      }
      return sendJson(res, 200, out, extra);
    }

    const reply = await handleRpc(engine, msg, { source: 'http', clientName, sessionId, sendNotification: null });
    if (!reply) {
      res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8', ...extra });
      return res.end();
    }
    return sendJson(res, 200, reply, extra);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        server,
        host,
        port: actualPort,
        endpoint: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}/mcp`,
        close: () => new Promise((r) => {
          clearInterval(cleanupTimer);
          for (const s of sessions.values()) for (const st of s.streams || []) { try { st.end(); } catch (_) {} }
          server.close(() => r());
        }),
      });
    });
  });
}

module.exports = { startHttpServer };
