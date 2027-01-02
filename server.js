'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const providers = require('./src/providers');
const { chat, chatStream } = providers;
const { listTools, executeTool, resolvePath } = require('./src/tools');
const skillsRegistry = require('./src/skills/builtin');
const runtimeLock = require('./src/runtime-lock');
const mcp = require('./src/mcp');
const screen = require('./src/screen');
const ctx = require('./src/agent-context');
const speech = require('./src/speech');
// 公司网络代理支持：检测到 HTTPS_PROXY/系统代理时包装全局 fetch（Copilot 授权/模型/聊天都受益）
try { const _pf = require('./src/proxy-fetch').installProxyFetch(); if (_pf.installed) console.log('[proxy] 已启用代理 fetch：' + _pf.proxy); } catch (_) {}
const bridgeSettings = require('./bridge/lib/settings');
const bridgeClientConfig = require('./bridge/lib/config');
const bridgeProtocol = require('./bridge/lib/protocol');
const toolContract = require('./src/tool-contract');
const toolPolicy = require('./src/tool-policy');
const diagnosticsService = require('./src/diagnostics');
const helperDaemon = require('./src/helper-daemon');
const termSession = require('./src/term-session');
const crypto = require('crypto');
global.__astraRuntimeMetrics = global.__astraRuntimeMetrics || { active: 0, queued: 0, timeouts: 0, total: 0 };
function noteModelError(err) { if (/timeout|timed out|超时/i.test(String(err && err.message || err))) global.__astraRuntimeMetrics.timeouts += 1; }

const PORT = Number(process.env.PORT || 3210);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.ASTRA_DATA_DIR ? path.resolve(process.env.ASTRA_DATA_DIR) : path.join(__dirname, 'data');
// 进程级异常兜底：uncaughtException / unhandledRejection 记入 data/crash.log，不中断服务
require('./src/crash-log').install(DATA_DIR, 'server');
// 应用持久化代理配置（data/proxy.json：mode/url/user/password），热覆盖启动时的自动检测
try { const _pc = require('./src/proxy-fetch').applyProxyConfig(DATA_DIR); if (_pc.installed) console.log('[proxy] 代理配置生效：' + _pc.proxy + '（' + (_pc.source || 'auto') + '）'); } catch (_) {}
const AUDIT_LOG = path.join(DATA_DIR, 'audit.log');
const USAGE_LOG = path.join(DATA_DIR, 'usage.jsonl');
// 大附件落盘：消息里的图片只存引用，base64 数据写到 data/attachments/，避免撑爆浏览器 localStorage
const ATTACH_DIR = path.join(DATA_DIR, 'attachments');
const ATTACH_MIMES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const VERSION = require('./package.json').version;
const RUNS_DIR = path.join(DATA_DIR, 'skydive-runs');
const LOOPBACK = HOST === '127.0.0.1' || HOST === 'localhost' || HOST === '::1';

function normalizeModelId(item, type) {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  if (type === 'gemini' && Array.isArray(item.supportedGenerationMethods) && !item.supportedGenerationMethods.includes('generateContent')) return '';
  let name = String(item.id || item.name || item.model || '').trim();
  if (type === 'gemini') name = name.replace(/^models\//, '');
  return name;
}

// 按连接信息拉取该接口下可用的模型列表（OpenAI 兼容 / Anthropic / Gemini）
async function listProviderModels(provider) {
  const type = String((provider && provider.type) || 'openai').toLowerCase();
  // GitHub Copilot 不是本地 Base URL 服务：先换取官方 Copilot Token，再请求官方 /models
  if (type === 'copilot' || type === 'github-copilot') return await providers.copilot.listModels(provider);
  const baseRaw = String((provider && provider.baseUrl) || '').trim().replace(/\/+$/, '');
  const apiKey = String((provider && provider.apiKey) || '').trim();
  if (!baseRaw) throw new Error('请先填写 Base URL');
  const headers = { Accept: 'application/json' };
  if (type === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey) { headers['x-api-key'] = apiKey; headers.Authorization = `Bearer ${apiKey}`; }
  } else if (type !== 'gemini' && apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  let urls;
  if (type === 'gemini') {
    urls = [`${baseRaw}/models?pageSize=200${apiKey ? '&key=' + encodeURIComponent(apiKey) : ''}`];
  } else if (type === 'anthropic') {
    const base = /\/v1$/.test(baseRaw) ? baseRaw : `${baseRaw}/v1`;
    urls = [`${base}/models?limit=1000`];
  } else {
    urls = [`${baseRaw}/models`];
    if (!/\/v1$/.test(baseRaw)) urls.push(`${baseRaw}/v1/models`);
  }
  let lastErr = null;
  for (const url of urls) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    try {
      const resp = await fetch(url, { headers, signal: ac.signal });
      const text = await resp.text();
      if (!resp.ok) {
        lastErr = new Error(`接口返回 HTTP ${resp.status}${text ? '：' + text.replace(/\s+/g, ' ').slice(0, 160) : ''}`);
        continue;
      }
      let data;
      try { data = JSON.parse(text); } catch (_) { throw new Error('接口返回的不是合法 JSON'); }
      const raw = Array.isArray(data) ? data : Array.isArray(data && data.data) ? data.data : Array.isArray(data && data.models) ? data.models : [];
      const seen = new Set();
      const models = [];
      for (const item of raw) {
        const name = normalizeModelId(item, type);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        models.push(name);
      }
      return models;
    } catch (err) {
      lastErr = err && err.name === 'AbortError' ? new Error('拉取模型列表超时（8 秒）') : err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('拉取模型列表失败');
}

function appendAudit(entry) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(AUDIT_LOG, JSON.stringify(entry) + '\n', 'utf8');
  } catch (_) {
    /* ignore */
  }
}

function readAudit(limit) {
  try {
    if (!fs.existsSync(AUDIT_LOG)) return [];
    const lines = fs.readFileSync(AUDIT_LOG, 'utf8').split(/\r?\n/).filter(Boolean);
    const out = [];
    for (const line of lines.slice(-Math.min(Math.max(limit, 1), 500))) {
      try {
        out.push(JSON.parse(line));
      } catch (_) {
        /* ignore */
      }
    }
    return out.reverse();
  } catch (_) {
    return [];
  }
}

/** 追加一条用量记账（JSONL，仅本机）。失败不影响主流程。 */
function appendUsageEntry(entry) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const safe = {
      ts: Date.now(),
      date: new Date().toISOString().slice(0, 10),
      model: String(entry.model || '').slice(0, 120),
      input: Math.max(0, Number(entry.input) || 0),
      output: Math.max(0, Number(entry.output) || 0),
      calls: Math.max(0, Math.min(100000, Number(entry.calls) || 0)),
      cost: Math.max(0, Number(entry.cost) || 0),
    };
    fs.appendFileSync(USAGE_LOG, JSON.stringify(safe) + '\n', 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

/** 读取用量账本，按 date 聚合。days=0 表示全部。 */
function readUsageLedger(days) {
  const byDate = new Map();
  try {
    if (!fs.existsSync(USAGE_LOG)) return { days: [], totals: { input: 0, output: 0, calls: 0, cost: 0 } };
    const lines = fs.readFileSync(USAGE_LOG, 'utf8').split(/\r?\n/).filter(Boolean);
    const cutoff = days > 0 ? Date.now() - days * 86400000 : 0;
    for (const line of lines) {
      let e;
      try { e = JSON.parse(line); } catch (_) { continue; }
      if (!e || !e.date) continue;
      if (cutoff && Number(e.ts) < cutoff) continue;
      let row = byDate.get(e.date);
      if (!row) { row = { date: e.date, input: 0, output: 0, calls: 0, cost: 0 }; byDate.set(e.date, row); }
      row.input += Number(e.input) || 0;
      row.output += Number(e.output) || 0;
      row.calls += Number(e.calls) || 0;
      row.cost += Number(e.cost) || 0;
    }
  } catch (_) { /* ignore */ }
  const list = Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
  const totals = list.reduce((acc, r) => {
    acc.input += r.input; acc.output += r.output; acc.calls += r.calls; acc.cost += r.cost;
    return acc;
  }, { input: 0, output: 0, calls: 0, cost: 0 });
  for (const r of list) r.cost = Math.round(r.cost * 1e6) / 1e6;
  totals.cost = Math.round(totals.cost * 1e6) / 1e6;
  return { days: list, totals };
}

/** 只允许本机页面访问 API：校验 Host 与 Origin，防止其他网站/DNS 重绑定调用本地工具 */
function checkLocalRequest(req) {
  if (!LOOPBACK) return true;
  const host = String(req.headers.host || '').toLowerCase();
  const hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(hostname)) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      const u = new URL(origin);
      const allowedPorts = new Set([String(PORT)]);
      if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)) return false;
      if (u.port && !allowedPorts.has(u.port)) return false;
      if (!u.port && PORT !== 80) return false;
    } catch (_) {
      return false;
    }
  }
  return true;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, limitBytes = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error('请求体不是合法的 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  try {
    rel = decodeURIComponent(rel);
  } catch (_) {
    /* ignore */
  }
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

// 自检报告：环境、辅助工具、数据目录、MCP、版本
function buildDoctorReport() {
  const dataDir = process.env.ASTRA_DATA_DIR ? path.resolve(process.env.ASTRA_DATA_DIR) : path.join(__dirname, 'data');
  const binDir = path.join(dataDir, 'bin');
  const hints = [];
  const binaries = [];
  for (const [name, file] of [
    ['辅助功能(astra-ax)', 'astra-ax'],
    ['屏幕文字识别(astra-ocr)', 'astra-ocr'],
    ['语音识别(astra-stt)', 'astra-stt'],
  ]) {
    const pth = path.join(binDir, file);
    binaries.push({ name, path: pth, ok: fs.existsSync(pth) });
  }
  let dataWritable = false;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const probe = path.join(dataDir, '.doctor-probe');
    fs.writeFileSync(probe, String(Date.now()));
    fs.unlinkSync(probe);
    dataWritable = true;
  } catch (_) {}
  let mcpInfo = { ok: false, detail: '未初始化' };
  try {
    const st = mcp.status();
    const n = (st && Array.isArray(st.servers) && st.servers.length) || 0;
    mcpInfo = { ok: true, detail: `内置 /mcp 端点就绪 · 外部 server ${n} 个` };
  } catch (err) {
    mcpInfo = { ok: false, detail: (err && err.message) || '未知错误' };
  }
  if (!binaries.every((b) => b.ok)) hints.push('辅助工具还没编译出来：首次运行会自动编译，等几秒再自检一次');
  if (!dataWritable) hints.push('数据目录不可写，请检查磁盘权限或空间');
  let bridgeInfo = { ok: false, detail: '未启动' };
  try {
    const cfg = bridgeSettings.readConfig();
    bridgeInfo = {
      ok: Boolean(bridgeRuntime && bridgeRuntime.running),
      detail: bridgeRuntime && bridgeRuntime.running
        ? `Astra Bridge v${bridgeRuntime.version || ''} 运行中（${bridgeRuntime.endpoint || ''}${bridgeRuntime.owned ? '，随应用启动' : '，外部运行'}）`
        : (cfg.enabled ? 'Astra Bridge 未运行' : 'Astra Bridge 已在设置中禁用'),
      port: cfg.port,
      host: cfg.host,
      running: Boolean(bridgeRuntime && bridgeRuntime.running),
      read_only: cfg.read_only,
      require_approval: cfg.require_approval,
      has_token: Boolean(cfg.token),
    };
  } catch (_) {}
  return {
    version: VERSION,
    platform: process.platform,
    node: process.version,
    dataDir,
    dataWritable,
    binaries,
    mcp: mcpInfo,
    bridge: bridgeInfo,
    hints,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (pathname.startsWith('/api/') || pathname === '/mcp') {
      if (!checkLocalRequest(req)) return sendJson(res, 403, { error: '只允许本机页面访问该接口' });
      if (req.method === 'POST' && !String(req.headers['content-type'] || '').includes('application/json')) {
        return sendJson(res, 415, { error: '请求必须是 application/json' });
      }
    }

    // ── P2：Astra 自建 MCP Server（Streamable HTTP，JSON-RPC 2.0）──
    if (pathname === '/mcp') {
      if (req.method === 'GET') {
        return sendJson(res, 200, {
          name: 'astra-workbench',
          version: VERSION,
          protocol: 'mcp',
          transport: 'streamable-http-json',
          endpoint: `http://${HOST}:${PORT}/mcp`,
          tools: listTools().length,
          hint: 'POST JSON-RPC 2.0：initialize / tools/list / tools/call',
        });
      }
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });
      const rpc = await readJsonBody(req);
      const reply = (result) => sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id, result });
      const fail = (code, message) => sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id === undefined ? null : rpc.id, error: { code, message } });
      try {
        if (rpc.method === 'notifications/initialized' || rpc.id === undefined || rpc.id === null && rpc.method && rpc.method.startsWith('notifications/')) {
          res.writeHead(202, { 'Content-Type': 'application/json' });
          return res.end('{}');
        }
        if (rpc.method === 'initialize') {
          return reply({
            protocolVersion: (rpc.params && rpc.params.protocolVersion) || '2025-03-26',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'astra-workbench', version: VERSION },
            instructions: 'Astra 工作台的屏幕截图、鼠标键盘、文件与 Skydive 能力。工具调用会写入本机审计日志。',
          });
        }
        if (rpc.method === 'ping') return reply({});
        const all = listTools();
        const safeName = (n) => String(n).replace(/[^a-zA-Z0-9_-]/g, '_');
        if (rpc.method === 'tools/list') {
          return reply({
            tools: all.map((t) => ({
              name: safeName(t.name),
              description: t.description || '',
              inputSchema: t.parameters || { type: 'object', properties: {} },
            })),
          });
        }
        if (rpc.method === 'tools/call') {
          const p = rpc.params || {};
          const want = String(p.name || '');
          const tool = all.find((t) => t.name === want || safeName(t.name) === want);
          if (!tool) return fail(-32602, `未知工具：${want}`);
          const args = p.arguments && typeof p.arguments === 'object' ? p.arguments : {};
          const workspace = args.workspace || os.homedir();
          const t0 = Date.now();
          const out = await executeTool(tool.name, args, workspace);
          appendAudit({ ts: new Date().toISOString(), name: tool.name, args, ok: !out || !out.error, error: out && out.error ? String(out.error).slice(0, 300) : '', workspace, ms: Date.now() - t0, via: 'mcp-server' });
          const textParts = [];
          if (out && out.error) textParts.push('错误：' + out.error);
          else if (out && out.result) textParts.push(String(out.result));
          else textParts.push(JSON.stringify(out || {}));
          const content = [{ type: 'text', text: textParts.join('\n').slice(0, 30000) }];
          if (out && Array.isArray(out.images)) {
            for (const im of out.images.slice(0, 4)) {
              if (im.data) content.push({ type: 'image', data: im.data, mimeType: im.mime || 'image/jpeg' });
            }
          }
          return reply({ content, isError: Boolean(out && out.error) });
        }
        return fail(-32601, `未知方法：${rpc.method}`);
      } catch (err) {
        return fail(-32603, err.message || String(err));
      }
    }

    // ── P2：Skydive 运行回放持久化 ──
    if (pathname === '/api/skydive/runs' && req.method === 'GET') {
      let runs = [];
      try {
        if (fs.existsSync(RUNS_DIR)) {
          runs = fs
            .readdirSync(RUNS_DIR)
            .map((id) => {
              try {
                const m = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, id, 'meta.json'), 'utf8'));
                return m;
              } catch (_) {
                return null;
              }
            })
            .filter(Boolean)
            .sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')))
            .slice(0, 30);
        }
      } catch (_) {}
      return sendJson(res, 200, { runs: runs.map((r) => ({ ...r, frames: r.frames ? r.frames.map((f) => ({ ...f })) : [] })) });
    }
    if (pathname === '/api/skydive/runs' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const id = String(body.id || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || String(Date.now());
      const dir = path.join(RUNS_DIR, id);
      fs.mkdirSync(dir, { recursive: true });
      const meta = {
        id,
        title: String(body.title || '未命名任务').slice(0, 200),
        goal: String(body.goal || '').slice(0, 1000),
        model: String(body.model || '').slice(0, 120),
        status: String(body.status || 'done'),
        summary: String(body.summary || '').slice(0, 1000),
        savedAt: new Date().toISOString(),
        durationMs: Number(body.durationMs) || 0,
        frames: [],
      };
      const frames = Array.isArray(body.frames) ? body.frames.slice(0, 60) : [];
      frames.forEach((fr, i) => {
        const entry = { step: fr.step || i + 1, desc: String(fr.desc || '').slice(0, 300), ok: fr.ok !== false, ms: Number(fr.ms) || 0, at: fr.at || 0, image: '' };
        if (fr.image && typeof fr.image === 'string' && /^[A-Za-z0-9+/=]+$/.test(fr.image.slice(0, 200)) && fr.image.length > 200) {
          const name = `frame-${String(i + 1).padStart(2, '0')}.jpg`;
          try {
            fs.writeFileSync(path.join(dir, name), Buffer.from(fr.image, 'base64'));
            entry.image = name;
          } catch (_) {}
        }
        meta.frames.push(entry);
      });
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
      return sendJson(res, 200, { ok: true, id, frames: meta.frames.length });
    }
    if (pathname.startsWith('/api/skydive/runs/') && req.method === 'GET') {
      const id = pathname.slice('/api/skydive/runs/'.length).replace(/[^a-zA-Z0-9_-]/g, '');
      const file = path.join(RUNS_DIR, id, 'meta.json');
      if (!id || !fs.existsSync(file)) return sendJson(res, 404, { error: '回放记录不存在' });
      const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
      meta.frames = (meta.frames || []).map((f) => {
        let data = '';
        if (f.image) {
          try {
            const buf = fs.readFileSync(path.join(RUNS_DIR, id, f.image));
            data = 'data:image/jpeg;base64,' + buf.toString('base64');
          } catch (_) {}
        }
        return { ...f, data };
      });
      return sendJson(res, 200, meta);
    }

    if (req.method === 'POST' && (pathname === '/api/llm' || pathname === '/api/llm/stream')) {
      const metrics = global.__astraRuntimeMetrics;
      metrics.total += 1; metrics.active += 1; metrics.queued = Math.max(0, metrics.active - 1);
      res.once('close', () => { metrics.active = Math.max(0, metrics.active - 1); metrics.queued = Math.max(0, metrics.active - 1); });
    }

    if (req.method === 'GET' && pathname === '/api/info') {
      return sendJson(res, 200, {
        name: 'Astra 工作台',
        version: VERSION,
        platform: process.platform,
        osName: process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
        home: os.homedir(),
        cwd: process.cwd(),
        node: process.version,
        features: ['copilot', 'screen', 'stream', 'mcp', 'audit', 'backup', 'todos', 'memory', 'usage', 'routing', 'cost', 'subagents', 'ocr', 'docs', 'pwa', 'skydive-fastpath', 'skydive-approval', 'skydive-ask', 'skydive-replay', 'skydive-verify', 'stt-stream', 'mcp-server', 'agent-delegate', 'open-app', 'skydive-stream-actions', 'skydive-decider', 'skydive-frame-watch', 'skydive-background', 'skydive-dry-run', 'skydive-guide', 'skydive-private', 'skydive-instant-cmds', 'skydive-full-duplex', 'provider-model-list', 'copilot-oauth', 'doctor', 'skydive-watch', 'skydive-guide-act', 'overlay-annotations', 'voice-push-to-talk', 'voice-barge-in', 'voice-reference-context', 'session-safety', 'learn-by-demonstration', 'mcp-semantic-tools', 'perf-metrics', 'skydive-hold-to-talk', 'voice-semantic-stop', 'share-picker', 'multi-display-overlay', 'window-tracking-overlay', 'mcp-fine-grained-tools', 'perf-dashboard', 'runtime-shared-lock', 'screenshot-no-disk', 'focus-revalidation', 'action-confirmation', 'computer-slash-commands', 'mcp-aliases', 'voice-vad', 'voice-waveform', 'screen-adaptive-watch', 'mouse-natural-trajectory', 'clipboard-tools', 'browser-tabs', 'window-layout', 'mode-recommendation', 'system-tray', 'custom-shortcuts', 'full-duplex-default', 'voice-streaming-tts', 'animated-overlay', 'workflow-suggestion', 'workflow-miner', 'perf-full-metrics', 'cross-app-transfer', 'working-context', 'opencode-skill', 'project-insight', 'tool-contract-v1', 'task-budget', 'cross-mode-context', 'capability-model-router', 'voice-conversation-modes', 'workflow-parameter-mining', 'runtime-diagnostics', 'resource-performance-alerts', 'windows-real-smoke'],
      });
    }

    if (req.method === 'GET' && pathname === '/api/runtime/status') {
      return sendJson(res, 200, { ok: true, ...runtimeLock.status() });
    }
    if (req.method === 'GET' && pathname === '/api/diagnostics') {
      return sendJson(res, 200, await diagnosticsService.diagnostics(url.searchParams.get('deep') === '1'));
    }
    if (req.method === 'POST' && pathname === '/api/runtime/lock') {
      const body = await readJsonBody(req);
      if (body.action === 'release') {
        const lock = body.id ? { id: String(body.id) } : null;
        const released = lock ? runtimeLock.release(lock) : false;
        return sendJson(res, 200, { ok: true, released });
      }
      const lock = await runtimeLock.acquire(String(body.owner || 'skydive-runtime'), String(body.label || '桌面操作'), { timeoutMs: Number(body.timeout_ms) || 0 });
      return sendJson(res, 200, { ok: true, id: lock.id, owner: lock.owner, label: lock.label });
    }
    if (req.method === 'GET' && pathname === '/api/tools') {
      return sendJson(res, 200, { schemaVersion: 1, tools: listTools() });
    }

    // ── 用户技能包（P2-8）：列出 / 重载 / 启停 ──
    if (req.method === 'GET' && pathname === '/api/skills/user') {
      const userNames = new Set(skillsRegistry.userSkills.listLoadedNames());
      const skills = skillsRegistry.listSkills().map((s) => ({ ...s, source: userNames.has(s.name) ? 'user' : 'builtin' }));
      const disabled = skillsRegistry.userSkills.readDisabledMap(DATA_DIR);
      return sendJson(res, 200, { skills, disabled });
    }
    if (req.method === 'POST' && pathname === '/api/skills/user/reload') {
      const r = skillsRegistry.reloadUserSkills(DATA_DIR);
      return sendJson(res, 200, r);
    }
    if (req.method === 'POST' && pathname === '/api/skills/user/toggle') {
      const body = await readJsonBody(req);
      const name = String(body.name || '');
      if (!name) return sendJson(res, 400, { ok: false, error: '缺少 name' });
      const r = skillsRegistry.userSkills.setEnabled(DATA_DIR, skillsRegistry, name, body.enabled !== false);
      return sendJson(res, r.ok ? 200 : 500, r);
    }

    // ── 右侧面板：常驻终端会话 ──
    if (req.method === 'GET' && pathname === '/api/term/shells') {
      return sendJson(res, 200, { shells: termSession.listShells(), platform: process.platform });
    }
    if (req.method === 'POST' && pathname === '/api/term/session') {
      const body = await readJsonBody(req);
      const started = termSession.start({
        shell: body.shell,
        cwd: body.cwd,
        workspace: body.workspace || os.homedir(),
      });
      if (started.error) return sendJson(res, 500, started);
      return sendJson(res, 200, started);
    }
    if (req.method === 'POST' && pathname === '/api/term/write') {
      const body = await readJsonBody(req);
      const r = termSession.write(String(body.sessionId || ''), body.data);
      return sendJson(res, r.error ? 500 : 200, r);
    }
    if (req.method === 'POST' && pathname === '/api/term/resize') {
      const body = await readJsonBody(req);
      const r = termSession.resize(String(body.sessionId || ''), body.cols, body.rows);
      return sendJson(res, r.error ? 500 : 200, r);
    }
    if (req.method === 'GET' && pathname === '/api/term/output') {
      const sid = url.searchParams.get('sessionId') || '';
      const r = termSession.output(sid, Number(url.searchParams.get('offset') || 0));
      return sendJson(res, r.error ? 404 : 200, r);
    }
    if (req.method === 'POST' && pathname === '/api/term/close') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, termSession.close(String(body.sessionId || '')));
    }

    // 右侧面板：工作区目录浏览（结构化列表，供文件树渲染）
    if (req.method === 'GET' && pathname === '/api/files') {
      const workspace = url.searchParams.get('workspace') || process.cwd();
      const rel = url.searchParams.get('path') || '';
      const dir = resolvePath(workspace, rel);
      let entries;
      try {
        const skip = new Set(['node_modules', '.git', '.DS_Store', 'dist', 'out', 'build', 'bin', 'obj']);
        const names = fs.readdirSync(dir, { withFileTypes: true });
        entries = names
          .filter((n) => !n.name.startsWith('.') && !skip.has(n.name))
          .map((n) => {
            const full = path.join(dir, n.name);
            let size = 0;
            let isDir = n.isDirectory();
            try {
              const st = fs.statSync(full);
              size = st.size;
              isDir = st.isDirectory();
            } catch (_) {}
            return { name: n.name, path: full, isDir, size, ext: isDir ? '' : path.extname(n.name).slice(1) };
          })
          .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
      } catch (err) {
        return sendJson(res, 200, { dir, error: err.message || String(err), entries: [] });
      }
      return sendJson(res, 200, { dir, entries });
    }

    if (req.method === 'GET' && pathname === '/api/helper/status') {
      return sendJson(res, 200, helperDaemon.status());
    }

    if (req.method === 'GET' && pathname === '/api/audit') {
      const limit = Number(url.searchParams.get('limit') || 50);
      return sendJson(res, 200, { entries: readAudit(limit) });
    }

    if (req.method === 'GET' && pathname === '/api/usage') {
      const days = Number(url.searchParams.get('days') || 0);
      return sendJson(res, 200, readUsageLedger(days));
    }

    if (req.method === 'POST' && pathname === '/api/usage') {
      const body = await readJsonBody(req);
      const ok = appendUsageEntry(body);
      return sendJson(res, 200, { ok });
    }

    if (req.method === 'GET' && pathname === '/api/memory') {
      const ws = url.searchParams.get('workspace') || process.cwd();
      const file = path.join(ws, 'AGENTS.md');
      let content = '';
      let exists = false;
      try {
        if (fs.existsSync(file) && fs.statSync(file).isFile()) {
          exists = true;
          content = fs.readFileSync(file, 'utf8').slice(0, 20000);
        }
      } catch (_) {
        /* ignore */
      }
      return sendJson(res, 200, { path: file, exists, content });
    }

    if (req.method === 'POST' && pathname === '/api/memory') {
      const body = await readJsonBody(req);
      const ws = body.workspace || process.cwd();
      const content = String(body.content ?? '').slice(0, 50000);
      try {
        fs.mkdirSync(ws, { recursive: true });
        const file = path.join(ws, 'AGENTS.md');
        fs.writeFileSync(file, content, 'utf8');
        return sendJson(res, 200, { ok: true, path: file });
      } catch (err) {
        return sendJson(res, 500, { error: '保存项目记忆失败：' + err.message });
      }
    }

    if (req.method === 'GET' && pathname === '/api/mcp/config') {
      return sendJson(res, 200, { config: mcp.getConfig(), status: mcp.status() });
    }

    if (req.method === 'POST' && pathname === '/api/mcp/config') {
      const body = await readJsonBody(req);
      let config = body.config;
      if (typeof config === 'string') {
        try {
          config = config.trim() ? JSON.parse(config) : { servers: {} };
        } catch (err) {
          return sendJson(res, 400, { error: 'MCP 配置不是合法 JSON：' + err.message });
        }
      }
      if (!config || typeof config !== 'object') return sendJson(res, 400, { error: 'MCP 配置必须是对象' });
      const st = await mcp.saveConfig(config);
      return sendJson(res, 200, { ok: true, status: st });
    }

    if (req.method === 'POST' && pathname === '/api/mcp/reload') {
      const st = await mcp.initFromDisk();
      return sendJson(res, 200, { ok: true, status: st });
    }

    if (req.method === 'GET' && pathname === '/api/mcp/status') {
      return sendJson(res, 200, { status: mcp.status(), config: mcp.getConfig() });
    }

    // ── 通用 Overlay 标注层（Skydive / MCP / 普通对话共用）──
    if (req.method === 'POST' && pathname === '/api/overlay/annotate') {
      const body = await readJsonBody(req);
      const handler = global.__astraOverlayHandler;
      if (typeof handler !== 'function') return sendJson(res, 200, { ok: false, error: '叠加层仅在桌面应用中可用' });
      try {
        const r = await handler('annotate', body || {});
        return sendJson(res, 200, { ok: true, ...(r || {}) });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: (err && err.message) || String(err) });
      }
    }
    if (req.method === 'POST' && pathname === '/api/overlay/clear') {
      const handler = global.__astraOverlayHandler;
      if (typeof handler !== 'function') return sendJson(res, 200, { ok: false, error: '叠加层仅在桌面应用中可用' });
      try {
        await handler('clear', {});
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: (err && err.message) || String(err) });
      }
    }

    // ── Astra Bridge 设置面板 API ──
    if (req.method === 'GET' && pathname === '/api/bridge/status') {
      const cfg = bridgeSettings.readConfig();
      const health = await bridgeHealth();
      const status = health && health.status ? health.status : null;
      const checks = [
        { name: 'Astra Bridge 服务', ok: Boolean(health && health.ok), detail: health && health.ok ? `v${health.version || ''} · ${health.endpoint || ''}` : (bridgeRuntime.error || '未运行') },
        { name: '平台', ok: Boolean(status && status.ok), detail: status ? `${status.platform}${status.background ? ' · 后台模式可用' : ' · 仅前台'} ` : '未知' },
      ];
      if (process.platform === 'darwin') {
        checks.push({ name: '辅助功能权限 (Accessibility)', ok: Boolean(status && status.trusted), detail: status && status.trusted ? '已授权' : '未授权：系统设置 → 隐私与安全性 → 辅助功能，勾选 Astra 工作台 / 终端' });
        checks.push({ name: '屏幕录制权限 (Screen Recording)', ok: Boolean(status && status.screenRecording), detail: status && status.screenRecording ? '已授权' : '未授权：系统设置 → 隐私与安全性 → 屏幕录制，勾选 Astra 工作台 / 终端' });
      }
      checks.push({ name: '只读 / 审批保护', ok: true, detail: `${cfg.read_only ? '只读模式开启' : '可执行操作'} · ${cfg.require_approval ? '危险动作需 approve:true' : '无需审批'} · ${cfg.token ? '已启用 Token' : '未设置 Token'}` });
      return sendJson(res, 200, {
        ok: true,
        running: Boolean(health && health.ok),
        owned: Boolean(bridgeRuntime.owned),
        version: (health && health.version) || bridgeRuntime.version || '',
        endpoint: (health && health.endpoint) || bridgeRuntime.endpoint || '',
        host: cfg.host,
        port: cfg.port,
        config: cfg,
        health: health || null,
        checks,
        log_file: bridgeSettings.auditPath(),
        config_file: bridgeSettings.configPath(),
      });
    }
    if (req.method === 'POST' && pathname === '/api/bridge/config') {
      const body = await readJsonBody(req);
      const patch = {};
      for (const k of ['enabled', 'read_only', 'require_approval', 'host', 'port', 'token', 'audit_max_mb', 'tool_profile', 'require_physical_confirmation']) if (body[k] !== undefined) patch[k] = body[k];
      if (patch.tool_profile !== undefined) patch.tool_profile = patch.tool_profile === 'core' ? 'core' : 'full';
      if (patch.require_physical_confirmation !== undefined) patch.require_physical_confirmation = Boolean(patch.require_physical_confirmation);
      if (patch.port !== undefined) patch.port = Number(patch.port) || 18791;
      if (patch.token !== undefined) patch.token = String(patch.token || '').trim();
      const old = bridgeSettings.readConfig();
      const next = bridgeSettings.writeConfig(patch);
      const needRestart = (patch.port !== undefined && Number(patch.port) !== Number(old.port))
        || (patch.host !== undefined && String(patch.host) !== String(old.host))
        || (patch.enabled !== undefined && Boolean(patch.enabled) !== Boolean(old.enabled));
      let restarted = false;
      if (needRestart) {
        try { await restartAstraBridge(); restarted = true; } catch (err) { console.warn('[bridge] 重启失败：' + ((err && err.message) || err)); }
      }
      return sendJson(res, 200, { ok: true, config: next, restarted });
    }
    if (req.method === 'GET' && pathname === '/api/bridge/audit') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 300);
      return sendJson(res, 200, { ok: true, entries: bridgeSettings.readAudit(limit), log_file: bridgeSettings.auditPath() });
    }
    if (req.method === 'GET' && pathname === '/api/bridge/clients') {
      const cfg = bridgeSettings.readConfig();
      const port = Number(process.env.ASTRA_BRIDGE_PORT || cfg.port || 18791);
      const host = cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host || '127.0.0.1';
      const keys = [
        ['claude-code', 'Claude Code'], ['doubao', '豆包工作'], ['workbuddy', 'WorkBuddy'],
        ['trae', 'TRAE'], ['deepseek', 'DeepSeek Harness'], ['cursor', 'Cursor'], ['generic', '通用 MCP'],
      ];
      const clients = keys.map(([key, label]) => {
        const c = bridgeClientConfig.buildConfig(key, { port, host });
        let stdioText = '';
        if (c.stdio && typeof c.stdio === 'object') {
          const cmd = String(c.stdio.command || '');
          const args = Array.isArray(c.stdio.args) ? c.stdio.args.map((x) => `"${x}"`).join(' ') : '';
          stdioText = args ? cmd : cmd;
        } else if (typeof c.stdio === 'string') {
          stdioText = c.stdio;
        }
        return { key, label, endpoint: c.endpoint || `http://${host}:${port}/mcp`, http: c.http && c.http.command ? c.http.command : `claude mcp add --transport http astra-bridge http://${host}:${port}/mcp`, stdio: stdioText, note: c.note || '', noteKey: c.noteKey || '', steps: c.steps || [] };
      });
      return sendJson(res, 200, { ok: true, endpoint: `http://${host}:${port}/mcp`, clients, token_required: Boolean(cfg.token) });
    }
    if (req.method === 'POST' && pathname === '/api/bridge/control') {
      const body = await readJsonBody(req);
      const action = String(body.action || '').toLowerCase();
      if (!['stop', 'resume', 'cancel'].includes(action)) return sendJson(res, 400, { error: 'action 必须是 stop / resume / cancel' });
      const r = await bridgeRequest('POST', `/control/${action}`, { reason: body.reason || '' });
      return sendJson(res, r.ok ? 200 : 502, r.data || { error: r.error || 'Bridge 无响应' });
    }
    if (req.method === 'POST' && pathname === '/api/bridge/restart') {
      try { await restartAstraBridge(); return sendJson(res, 200, { ok: true }); }
      catch (err) { return sendJson(res, 500, { ok: false, error: (err && err.message) || String(err) }); }
    }
    if (req.method === 'POST' && pathname === '/api/bridge/tool') {
      // 给 Skydive 复用 Bridge 引擎（同一套后台操作/定位/校验逻辑）
      const body = await readJsonBody(req);
      const name = String(body.name || '');
      if (!bridgeProtocol.TOOL_NAMES.includes(name)) return sendJson(res, 400, { error: '未知 Bridge 工具：' + name });
      const r = await bridgeRequest('POST', '/mcp', { jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: body.args || {} } });
      if (!r.ok) return sendJson(res, 502, { error: r.error || 'Bridge 无响应', data: r.data });
      return sendJson(res, 200, r.data || {});
    }

    if (pathname === '/api/doctor' && (req.method === 'GET' || req.method === 'POST')) {
      return sendJson(res, 200, buildDoctorReport());
    }

    // 首次向导：探测本机 Ollama 已拉取的模型（OpenAI 兼容接口 http://127.0.0.1:11434/v1）
    if (pathname === '/api/ollama/models' && req.method === 'GET') {
      try {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 2500);
        const resp = await fetch('http://127.0.0.1:11434/api/tags', { signal: ac.signal });
        clearTimeout(timer);
        if (!resp.ok) return sendJson(res, 200, { ok: false, error: 'ollama http ' + resp.status, models: [] });
        const data = await resp.json();
        const models = (Array.isArray(data.models) ? data.models : []).map((m) => ({
          name: String(m.name || m.model || ''),
          size: Number(m.size) || 0,
        })).filter((m) => m.name);
        return sendJson(res, 200, { ok: true, models });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: (err && err.message) || String(err), models: [] });
      }
    }

    if (req.method === 'POST' && pathname === '/api/provider/models') {
      try {
        const body = await readJsonBody(req);
        const models = await listProviderModels(body.provider || {});
        return sendJson(res, 200, { ok: true, models });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: (err && err.message) || String(err), models: [] });
      }
    }

    // 网络代理配置（公司网络 407 认证：mode/url/user/password，持久化 data/proxy.json）
    if (req.method === 'GET' && pathname === '/api/proxy') {
      const pf = require('./src/proxy-fetch');
      return sendJson(res, 200, { ok: true, ...pf.proxyStatus() });
    }
    if (req.method === 'POST' && pathname === '/api/proxy') {
      const pf = require('./src/proxy-fetch');
      try {
        const body = await readJsonBody(req);
        const patch = {};
        for (const k of ['mode', 'url', 'user', 'password']) if (body[k] !== undefined) patch[k] = body[k];
        const saved = pf.writeProxyConfig(DATA_DIR, patch);
        const applied = pf.configureProxy(saved);
        return sendJson(res, 200, { ok: true, config: { mode: saved.mode, url: saved.url, user: saved.user, hasPassword: Boolean(saved.password) }, applied });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: (err && err.message) || String(err) });
      }
    }
    if (req.method === 'POST' && pathname === '/api/proxy/test') {
      const pf = require('./src/proxy-fetch');
      try {
        const body = await readJsonBody(req).catch(() => ({}));
        const out = await pf.testProxyConnect(body.host || 'api.github.com', Number(body.port) || 443, 20000);
        return sendJson(res, 200, out);
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: (err && err.message) || String(err) });
      }
    }

    // GitHub Copilot 官方账号授权（OAuth Device Flow）
    if (req.method === 'POST' && pathname === '/api/copilot/device') {
      try {
        const out = await providers.copilot.startDeviceFlow();
        return sendJson(res, 200, { ok: true, ...out });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: (err && err.message) || String(err) });
      }
    }

    if (req.method === 'POST' && pathname === '/api/copilot/poll') {
      try {
        const body = await readJsonBody(req);
        const out = await providers.copilot.pollDeviceFlow(body.device_code || body.deviceCode);
        // 授权成功时顺带查询账户身份，便于多账户接入时区分不同账号
        if (out && out.status === 'authorized' && out.token) {
          const acc = await providers.copilot.whoAmI(out.token).catch(() => null);
          if (acc && acc.login) out.account = { login: acc.login, name: acc.name };
        }
        return sendJson(res, 200, { ok: true, ...out });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: (err && err.message) || String(err) });
      }
    }

    // 大附件落盘：写入 data/attachments/，返回引用 id（消息里不再存 base64）
    if (req.method === 'POST' && pathname === '/api/attachments') {
      try {
        const body = await readJsonBody(req);
        const mime = String(body.mime || 'image/png').toLowerCase();
        const data = String(body.data || '');
        if (!ATTACH_MIMES[mime]) return sendJson(res, 400, { ok: false, error: '仅支持 png/jpeg/webp/gif 图片附件' });
        if (!/^[A-Za-z0-9+/=\r\n]+$/.test(data) || data.length > 32 * 1024 * 1024) {
          return sendJson(res, 400, { ok: false, error: '附件数据无效或超出大小限制' });
        }
        fs.mkdirSync(ATTACH_DIR, { recursive: true });
        const id = crypto.randomUUID();
        fs.writeFileSync(path.join(ATTACH_DIR, id + '.' + ATTACH_MIMES[mime]), Buffer.from(data.replace(/\s+/g, ''), 'base64'));
        return sendJson(res, 200, { ok: true, id, mime });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: (err && err.message) || String(err) });
      }
    }

    // 读取落盘附件（图片直接作 <img src>，也可取回 base64 喂给模型）
    const mAttach = pathname.match(/^\/api\/attachments\/([0-9a-fA-F-]{36})$/);
    if (req.method === 'GET' && mAttach) {
      try {
        const id = mAttach[1];
        const files = fs.existsSync(ATTACH_DIR) ? fs.readdirSync(ATTACH_DIR) : [];
        const hit = files.find((f) => f.startsWith(id + '.'));
        if (!hit) return sendJson(res, 404, { ok: false, error: '附件不存在' });
        const ext = hit.slice(id.length + 1);
        const mime = Object.keys(ATTACH_MIMES).find((k) => ATTACH_MIMES[k] === ext) || 'application/octet-stream';
        const buf = fs.readFileSync(path.join(ATTACH_DIR, hit));
        res.writeHead(200, { 'Content-Type': mime, 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=31536000' });
        return res.end(buf);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: (err && err.message) || String(err) });
      }
    }

    // 查询 GitHub 令牌对应的账户身份（多账户区分）
    if (req.method === 'POST' && pathname === '/api/copilot/whoami') {
      try {
        const body = await readJsonBody(req);
        const acc = await providers.copilot.whoAmI(body.token || body.apiKey || '');
        if (!acc || !acc.login) return sendJson(res, 200, { ok: false, error: '无法识别该 GitHub 令牌的账户身份' });
        return sendJson(res, 200, { ok: true, login: acc.login, name: acc.name });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: (err && err.message) || String(err) });
      }
    }

    if (req.method === 'POST' && pathname === '/api/llm') {
      const body = await readJsonBody(req);
      const provider = body.provider || {};
      const system = typeof body.system === 'string' ? body.system : '';
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const tools = Array.isArray(body.tools) && body.tools.length ? body.tools : null;
      try {
        const out = await chat(provider, system, messages, tools);
        return sendJson(res, 200, out);
      } catch (err) {
        noteModelError(err);
        return sendJson(res, 502, { error: err.message || String(err) });
      }
    }

    if (req.method === 'POST' && pathname === '/api/llm/stream') {
      const body = await readJsonBody(req);
      const provider = body.provider || {};
      const system = typeof body.system === 'string' ? body.system : '';
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const tools = Array.isArray(body.tools) && body.tools.length ? body.tools : null;
      // 快照本轮实际下发给模型的工具清单：用于区分「工具被过滤没下发」与「模型未选择调用」
      appendAudit({
        ts: new Date().toISOString(), name: 'tools_snapshot',
        args: { count: (tools || []).length, tools: (tools || []).map((t) => t.name) },
        ok: true, error: '',
      });

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      let closed = false;
      const send = (obj) => {
        if (closed) return;
        try {
          res.write(`data: ${JSON.stringify(obj)}\n\n`);
        } catch (_) {
          closed = true;
        }
      };
      const ac = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) {
          closed = true;
          ac.abort();
        }
      });
      try {
        const out = await chatStream(provider, system, messages, tools, (delta) => send({ type: 'text', delta }), ac.signal);
        send({
          type: 'done',
          text: out.text || '',
          toolCalls: out.toolCalls || [],
          usage: out.usage || null,
          stopReason: out.stopReason || null,
        });
      } catch (err) {
        noteModelError(err);
        send({ type: 'error', error: err.message || String(err), status: err.status || null });
      }
      if (!closed) {
        try {
          res.end();
        } catch (_) {
          /* ignore */
        }
      }
      return;
    }

    // Skydive 三期：每步感知信息（屏幕 OCR 文字框 + 前台应用控件树），不写工具审计
    // 并发获取 OCR / 控件树 / 浏览器 DOM / 主屏尺寸，减少串行等待
    if (req.method === 'POST' && pathname === '/api/perception') {
      const body = await readJsonBody(req);
      const out = {};
      const jobs = [];
      if (body.withScreen) jobs.push(screen.screenSize().then((s) => { out.screen = s; }).catch(() => {}));
      if (body.withOcr && body.file) jobs.push(screen.ocrImageBoxes(String(body.file)).then((r) => { out.ocr = r; }).catch(() => {}));
      if (body.withAx) jobs.push(
        Promise.resolve(ctx.getCachedAx('front')).then((cached) => {
          if (cached) { out.ax = cached; return; }
          return screen.getAxTree(body.axNodes).then((r) => { out.ax = r; if (r && !r.error) ctx.cacheAx('front', r); }).catch(() => {});
        })
      );
      if (body.withBrowser) {
        jobs.push(
          screen
            .getBrowserDom()
            .then((dom) => {
              if (dom && (dom.elements || dom.url || dom.error)) out.browser = dom;
            })
            .catch(() => {})
        );
      }
      await Promise.all(jobs);
      return sendJson(res, 200, out);
    }

    // Skydive 二期：语音输入转文字（macOS 系统语音识别）
    if (req.method === 'POST' && pathname === '/api/stt') {
      const body = await readJsonBody(req);
      const r = await speech.transcribe({ seconds: body.seconds, locale: body.locale, engine: body.engine, whisperModel: body.whisperModel, mixed: body.mixed !== false });
      return sendJson(res, 200, r.error ? { error: r.error } : { text: r.text || '' });
    }

    // P0：流式语音识别（SSE：partial 中间结果 / final 最终结果 / error）
    if (req.method === 'POST' && pathname === '/api/stt/stream') {
      const body = await readJsonBody(req);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      let closed = false;
      let cancelStream = null;
      const send = (obj) => {
        if (closed) return;
        try {
          res.write(`data: ${JSON.stringify(obj)}\n\n`);
        } catch (_) {
          closed = true;
        }
      };
      res.on('close', () => {
        closed = true;
        if (typeof cancelStream === 'function') { try { cancelStream(); } catch (_) {} }
      });
      try {
        const r = await speech.transcribeStream({
          seconds: body.seconds,
          locale: body.locale,
          engine: body.engine,
          whisperModel: body.whisperModel,
          mixed: body.mixed !== false,
          onPartial: (text) => send({ type: 'partial', text }),
          registerCancel: (fn) => { cancelStream = fn; },
        });
        if (r.error) send({ type: 'error', error: r.error });
        else send({ type: 'final', text: r.text || '' });
      } catch (err) {
        send({ type: 'error', error: err.message || String(err) });
      }
      if (!closed) {
        try {
          res.end();
        } catch (_) {}
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/tool') {
      const body = await readJsonBody(req);
      const workspace = body.workspace || process.cwd();
      body.name = toolContract.normalizeToolName(body.name);
      const semantic = toolPolicy.semanticRisk(body.name, body.args, body.context);
      if (semantic.level === 'high' && body.confirmed !== true) {
        return sendJson(res, 200, toolContract.fail(toolContract.ERROR_CODES.CONFIRMATION_REQUIRED, '该操作具有高风险语义，需要用户明确确认后才能执行', { confirmation: { tool: body.name, reason: semantic.reason, args: body.args || {} } }));
      }
      const t0 = Date.now();
      const MUTATING_RUNTIME_TOOLS = new Set([
        'mouse_click', 'mouse_drag', 'type_text', 'key_press', 'scroll', 'open_app',
        'close_app', 'window_tile', 'window_state', 'clipboard_write', 'browser_tabs', 'browser_act', 'record_flow_save', 'record_flow_remove', 'transfer_data',
        'system_control', 'run_skill',
      ]);
      const runTool = () => executeTool(body.name, body.args, workspace);
      let out;
      if (MUTATING_RUNTIME_TOOLS.has(body.name)) {
        try {
          out = await runtimeLock.withRuntimeLock(String(body.owner || 'skydive'), String(body.name), runTool, { timeoutMs: Number(body.lock_timeout_ms) || 5000 });
        } catch (err) {
          out = { error: (err && err.message) || String(err), code: (err && err.code) || 'runtime-busy' };
        }
      } else {
        out = await runTool();
      }
      let auditArgs = body.args || {};
      try {
        const s = JSON.stringify(auditArgs);
        if (s.length > 1200) auditArgs = { _truncated: s.slice(0, 1200) + '…' };
      } catch (_) {
        auditArgs = {};
      }
      appendAudit({
        ts: new Date().toISOString(),
        name: body.name,
        args: auditArgs,
        ok: !out || !out.error,
        error: out && out.error ? String(out.error).slice(0, 300) : '',
        workspace,
        ms: Date.now() - t0,
      });
      return sendJson(res, 200, toolContract.normalizeResult(out));
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: '接口不存在' });
    }

    if (req.method === 'GET') {
      return serveStatic(req, res, pathname);
    }

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
  } catch (err) {
    sendJson(res, 500, { error: err.message || String(err) });
  }
});

/* ------------------------------ Astra Bridge 随应用自动启动 ------------------------------ */
let bridgeServer = null;
let bridgeRuntime = { running: false, owned: false, endpoint: '', host: '127.0.0.1', port: 18791, version: '', error: '' };

function httpJsonLocal(url, opts = {}) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const data = opts.body ? JSON.stringify(opts.body) : '';
      const req = http.request({
        host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: opts.method || 'GET',
        timeout: opts.timeoutMs || 1500,
        headers: {
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          ...(opts.token ? { Authorization: 'Bearer ' + opts.token } : {}),
        },
      }, (res) => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          try { resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, data: JSON.parse(out) }); }
          catch (_) { resolve({ status: res.statusCode, ok: false, data: null, raw: out }); }
        });
      });
      req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve({ ok: false, error: 'timeout' }); });
      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      if (data) req.write(data);
      req.end();
    } catch (err) { resolve({ ok: false, error: err.message }); }
  });
}

function bridgeBase() {
  const cfg = bridgeSettings.readConfig();
  const port = Number(process.env.ASTRA_BRIDGE_PORT || cfg.port || 18791);
  const host = (process.env.ASTRA_BRIDGE_HOST || cfg.host || '127.0.0.1');
  const connectHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  return { cfg, port, host, connectHost, base: `http://${connectHost}:${port}` };
}

async function bridgeHealth() {
  const { base } = bridgeBase();
  // statusFast 有缓存时秒回；无缓存时 /health 内部最多等 2.6s，这里放宽到 3s
  const r = await httpJsonLocal(base + '/health', { timeoutMs: 3000 });
  if (r && r.data && r.data.name === 'astra-bridge') return r.data;
  return null;
}

async function bridgeRequest(method, pathname, body) {
  const { base, cfg } = bridgeBase();
  const token = cfg.token || '';
  return httpJsonLocal(base + pathname, { method, body, token, timeoutMs: 10000 });
}

async function stopAstraBridge() {
  if (bridgeServer) {
    try { bridgeServer.server.closeAllConnections && bridgeServer.server.closeAllConnections(); } catch (_) {}
    try { await bridgeServer.close(); } catch (_) {}
    bridgeServer = null;
  }
  bridgeRuntime = { ...bridgeRuntime, running: false, owned: false };
}

async function startAstraBridge() {
  if (process.env.ASTRA_NO_BRIDGE === '1') return;
  const { cfg, port, host, base } = bridgeBase();
  bridgeRuntime.host = host; bridgeRuntime.port = port;
  if (!cfg.enabled) {
    bridgeRuntime = { ...bridgeRuntime, running: false, owned: false, error: '已在设置中禁用' };
    console.log('  ✦ Astra Bridge 已在设置中禁用（可在 设置 → Astra Bridge 开启）');
    return;
  }
  if (port === PORT) {
    console.warn('[bridge] ASTRA_BRIDGE_PORT 与 Astra 服务端口相同，已跳过自动启动');
    bridgeRuntime.error = '端口与 Astra 服务冲突';
    return;
  }
  const existing = await bridgeHealth();
  if (existing && existing.ok && existing.name === 'astra-bridge') {
    bridgeRuntime = { running: true, owned: false, endpoint: existing.endpoint || `${base}/mcp`, host, port, version: existing.version || '', error: '' };
    console.log(`  ✦ Astra Bridge 已在运行：${bridgeRuntime.endpoint}`);
    return;
  }
  try {
    const { startHttpServer } = require('./bridge/lib/http-server');
    bridgeServer = await startHttpServer({ port, host });
    const hlth = await bridgeHealth();
    bridgeRuntime = { running: true, owned: true, endpoint: bridgeServer.endpoint, host, port, version: (hlth && hlth.version) || '0.2.0', error: '' };
    console.log(`  ✦ Astra Bridge 已自动启动：${bridgeServer.endpoint}`);
    console.log('    工具：' + bridgeProtocol.TOOL_NAMES.join(' / '));
  } catch (err) {
    const code = err && err.code ? err.code : '';
    bridgeRuntime = { ...bridgeRuntime, running: false, owned: false, error: (err && err.message) || String(err) };
    console.warn(`[bridge] 自动启动跳过${code ? '（' + code + '）' : ''}：${(err && err.message) || err}`);
  }
}

async function restartAstraBridge() {
  await stopAstraBridge();
  await startAstraBridge();
}

server.listen(PORT, HOST, () => {
  const url = `http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`;
  console.log('');
  console.log('  ✦ Astra 工作台已启动');
  console.log(`  本机访问：${url}`);
  console.log('  按 Ctrl+C 停止服务');
  console.log('');
  startAstraBridge().catch((err) => console.warn('[bridge] 自动启动异常：' + ((err && err.message) || err)));
  // 加载已保存的 MCP Server 配置（没有配置时为空操作）
  mcp.initFromDisk().catch(() => {});
  diagnosticsService.start();
  if (process.env.ASTRA_NO_OPEN !== '1') {
    try {
      if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
      else if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
      else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    } catch (_) {
      /* 打不开浏览器就让用户手动访问 */
    }
  }
});

function shutdown() {
  try {
    mcp.shutdown();
  } catch (_) {
    /* ignore */
  }
  try {
    if (bridgeServer) {
      try { bridgeServer.server.closeAllConnections && bridgeServer.server.closeAllConnections(); } catch (_) {}
      bridgeServer.server.close();
    }
  } catch (_) {
    /* ignore */
  }
  try {
    server.close();
  } catch (_) {
    /* ignore */
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => {
  try {
    mcp.shutdown();
  } catch (_) {
    /* ignore */
  }
  try {
    if (bridgeServer) bridgeServer.server.close();
  } catch (_) {
    /* ignore */
  }
  try {
    helperDaemon.daemon.stop();
  } catch (_) {
    /* ignore */
  }
  try {
    termSession.closeAll();
  } catch (_) {
    /* ignore */
  }
});

module.exports = server;