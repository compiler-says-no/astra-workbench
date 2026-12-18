'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { chat, chatStream } = require('./src/providers');
const { listTools, executeTool } = require('./src/tools');
const mcp = require('./src/mcp');
const screen = require('./src/screen');
const speech = require('./src/speech');

const PORT = Number(process.env.PORT || 3210);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.ASTRA_DATA_DIR ? path.resolve(process.env.ASTRA_DATA_DIR) : path.join(__dirname, 'data');
const AUDIT_LOG = path.join(DATA_DIR, 'audit.log');
const VERSION = '0.8.0';
const RUNS_DIR = path.join(DATA_DIR, 'skydive-runs');
const LOOPBACK = HOST === '127.0.0.1' || HOST === 'localhost' || HOST === '::1';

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
  return {
    version: VERSION,
    platform: process.platform,
    node: process.version,
    dataDir,
    dataWritable,
    binaries,
    mcp: mcpInfo,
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

    if (req.method === 'GET' && pathname === '/api/info') {
      return sendJson(res, 200, {
        name: 'Astra 工作台',
        version: VERSION,
        platform: process.platform,
        osName: process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
        home: os.homedir(),
        cwd: process.cwd(),
        node: process.version,
        features: ['copilot', 'screen', 'stream', 'mcp', 'audit', 'backup', 'todos', 'memory', 'usage', 'routing', 'cost', 'subagents', 'ocr', 'docs', 'pwa', 'skydive-fastpath', 'skydive-approval', 'skydive-ask', 'skydive-replay', 'skydive-verify', 'stt-stream', 'mcp-server', 'agent-delegate', 'open-app', 'skydive-stream-actions', 'skydive-decider', 'skydive-frame-watch', 'skydive-background', 'skydive-dry-run', 'skydive-guide', 'skydive-private', 'skydive-instant-cmds', 'doctor'],
      });
    }

    if (req.method === 'GET' && pathname === '/api/tools') {
      return sendJson(
        res,
        200,
        {
          tools: listTools().map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
            risky: Boolean(t.risky),
          })),
        }
      );
    }

    if (req.method === 'GET' && pathname === '/api/audit') {
      const limit = Number(url.searchParams.get('limit') || 50);
      return sendJson(res, 200, { entries: readAudit(limit) });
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
        return sendJson(res, 502, { error: err.message || String(err) });
      }
    }

    if (req.method === 'POST' && pathname === '/api/llm/stream') {
      const body = await readJsonBody(req);
      const provider = body.provider || {};
      const system = typeof body.system === 'string' ? body.system : '';
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const tools = Array.isArray(body.tools) && body.tools.length ? body.tools : null;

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
        send({ type: 'error', error: err.message || String(err) });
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
      if (body.withAx) jobs.push(screen.getAxTree(body.axNodes).then((r) => { out.ax = r; }).catch(() => {}));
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
      const r = await speech.transcribe({ seconds: body.seconds, locale: body.locale, engine: body.engine, whisperModel: body.whisperModel });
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
      });
      try {
        const r = await speech.transcribeStream({
          seconds: body.seconds,
          locale: body.locale,
          engine: body.engine,
          whisperModel: body.whisperModel,
          onPartial: (text) => send({ type: 'partial', text }),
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
      const t0 = Date.now();
      const out = await executeTool(body.name, body.args, workspace);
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
      return sendJson(res, 200, out);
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

server.listen(PORT, HOST, () => {
  const url = `http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`;
  console.log('');
  console.log('  ✦ Astra 工作台已启动');
  console.log(`  本机访问：${url}`);
  console.log('  按 Ctrl+C 停止服务');
  console.log('');
  // 加载已保存的 MCP Server 配置（没有配置时为空操作）
  mcp.initFromDisk().catch(() => {});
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
});

module.exports = server;