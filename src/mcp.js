'use strict';

/**
 * 极简 MCP（Model Context Protocol）客户端：通过 stdio 启动本地 MCP Server，
 * 把它们的工具暴露给工作台使用。零第三方依赖，配置存在 data/mcp.json。
 *
 * 配置格式：
 * {
 *   "servers": {
 *     "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path"], "env": {} }
 *   }
 * }
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DATA_DIR = process.env.ASTRA_DATA_DIR ? path.resolve(process.env.ASTRA_DATA_DIR) : path.join(__dirname, '..', 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'mcp.json');

const P = {
  servers: new Map(), // name -> { proc, status, error, tools: [], pending: Map, nextId, stderr }
  config: { servers: {} },
};

function sanitize(s) {
  return String(s || '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 24);
}

function makeLineReader(onLine) {
  let buf = '';
  return (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) onLine(line);
    }
  };
}

function killServer(name) {
  const s = P.servers.get(name);
  if (!s) return;
  try {
    if (s.proc) s.proc.kill();
  } catch (_) {
    /* ignore */
  }
  for (const [, p] of s.pending) {
    try {
      clearTimeout(p.timer);
      p.reject(new Error('MCP Server 已关闭'));
    } catch (_) {
      /* ignore */
    }
  }
  s.pending.clear();
}

function request(name, method, params, timeoutMs) {
  const s = P.servers.get(name);
  if (!s || !s.proc || s.status === 'error' || s.status === 'stopped') {
    return Promise.reject(new Error(`MCP Server「${name}」未运行${s && s.error ? '：' + s.error : ''}`));
  }
  const id = (s.nextId += 1);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      s.pending.delete(id);
      reject(new Error(`MCP 请求超时（${method}）`));
    }, timeoutMs || 30000);
    s.pending.set(id, { resolve, reject, timer });
    try {
      s.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
    } catch (err) {
      clearTimeout(timer);
      s.pending.delete(id);
      reject(err);
    }
  });
}

function notify(name, method, params) {
  const s = P.servers.get(name);
  if (!s || !s.proc) return;
  try {
    s.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params: params || {} }) + '\n');
  } catch (_) {
    /* ignore */
  }
}

async function startServer(name, conf) {
  const s = {
    name,
    status: 'starting',
    error: '',
    tools: [],
    pending: new Map(),
    nextId: 0,
    proc: null,
    stderr: '',
  };
  P.servers.set(name, s);
  if (!conf || !conf.command) {
    s.status = 'error';
    s.error = '缺少 command';
    return;
  }
  let proc;
  try {
    proc = spawn(conf.command, Array.isArray(conf.args) ? conf.args : [], {
      env: { ...process.env, ...(conf.env || {}) },
      cwd: conf.cwd || path.join(__dirname, '..'),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32', // Windows 上 npx 等命令是 .cmd，需要 shell
      windowsHide: true,
    });
  } catch (err) {
    s.status = 'error';
    s.error = err.message;
    return;
  }
  s.proc = proc;
  proc.on('error', (err) => {
    s.status = 'error';
    s.error = err.message;
  });
  proc.on('exit', (code) => {
    if (s.status !== 'stopped') {
      s.status = 'error';
      s.error = s.stderr ? s.stderr.slice(-300) : `进程退出（code ${code}）`;
    }
    for (const [, p] of s.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('MCP Server 进程已退出'));
    }
    s.pending.clear();
  });
  proc.stderr.on('data', (d) => {
    if (s.stderr.length < 4000) s.stderr += d.toString('utf8');
  });
  proc.stdout.on(
    'data',
    makeLineReader((line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (_) {
        return;
      }
      if (msg.id != null && s.pending.has(msg.id)) {
        const p = s.pending.get(msg.id);
        s.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    })
  );

  try {
    await request(
      name,
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'astra-workbench', version: '0.3.0' },
      },
      15000
    );
    notify(name, 'notifications/initialized', {});
    const list = await request(name, 'tools/list', {}, 15000);
    const tools = Array.isArray(list && list.tools) ? list.tools : [];
    const used = new Set();
    s.tools = tools.map((t) => {
      let fullName = `mcp__${sanitize(name)}__${sanitize(t.name)}`.slice(0, 64);
      let i = 2;
      while (used.has(fullName)) {
        const suffix = `_${i++}`;
        fullName = fullName.slice(0, 64 - suffix.length) + suffix;
      }
      used.add(fullName);
      return {
        name: fullName,
        originalName: t.name,
        description: t.description || '',
        parameters: t.inputSchema || { type: 'object', properties: {} },
      };
    });
    s.status = 'ready';
    s.error = '';
  } catch (err) {
    s.status = 'error';
    s.error = err.message || String(err);
  }
}

function loadConfigFromDisk() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return { servers: {} };
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (raw && raw.servers && typeof raw.servers === 'object') return raw;
    if (raw && typeof raw === 'object') return { servers: raw };
  } catch (_) {
    /* ignore */
  }
  return { servers: {} };
}

async function init(config) {
  for (const name of Array.from(P.servers.keys())) {
    const s = P.servers.get(name);
    if (s) {
      s.status = 'stopped';
      killServer(name);
    }
  }
  P.servers.clear();
  P.config = config && config.servers ? config : { servers: {} };
  const entries = Object.entries(P.config.servers || {});
  await Promise.all(entries.map(([name, conf]) => startServer(name, conf)));
  return status();
}

async function initFromDisk() {
  return init(loadConfigFromDisk());
}

async function saveConfig(config) {
  const norm = config && config.servers ? config : { servers: config && typeof config === 'object' ? config : {} };
  if (typeof norm.servers !== 'object' || Array.isArray(norm.servers)) norm.servers = {};
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(norm, null, 2), 'utf8');
  return init(norm);
}

function getConfig() {
  return P.config || { servers: {} };
}

function getToolDefs() {
  const out = [];
  for (const [serverName, s] of P.servers) {
    if (s.status !== 'ready') continue;
    for (const t of s.tools) {
      out.push({
        name: t.name,
        description: `[MCP ${serverName}] ${t.description || t.originalName}`.slice(0, 1024),
        parameters: t.parameters,
        risky: true,
      });
    }
  }
  return out;
}

function findTool(fullName) {
  for (const [serverName, s] of P.servers) {
    if (s.status !== 'ready') continue;
    for (const t of s.tools) {
      if (t.name === fullName) return { serverName, tool: t };
    }
  }
  return null;
}

function formatCallResult(res) {
  const content = Array.isArray(res && res.content) ? res.content : [];
  const texts = [];
  const images = [];
  for (const c of content) {
    if (!c) continue;
    if (c.type === 'text' && typeof c.text === 'string') texts.push(c.text);
    else if (c.type === 'image' && c.data) {
      images.push({ mime: c.mimeType || 'image/png', data: c.data });
    } else if (c.type === 'resource' && c.resource) {
      if (typeof c.resource.text === 'string') texts.push(c.resource.text);
      else if (c.resource.blob) texts.push(`[二进制资源 ${c.resource.mimeType || ''}，${c.resource.blob.length} 字符 base64]`);
    } else if (c.type === 'resource_link') {
      texts.push(`[资源链接] ${c.name || c.uri || ''}`);
    }
  }
  return { text: texts.join('\n').trim(), images, isError: Boolean(res && res.isError) };
}

async function callTool(fullName, args, timeoutMs) {
  const hit = findTool(fullName);
  if (!hit) return { error: `未找到 MCP 工具：${fullName}（请确认 MCP Server 已启动）` };
  try {
    const res = await request(hit.serverName, 'tools/call', { name: hit.tool.originalName, arguments: args || {} }, timeoutMs || 60000);
    const out = formatCallResult(res);
    if (out.isError) return { error: out.text || 'MCP 工具返回错误' };
    const result = { result: out.text || '（MCP 工具没有返回文本）' };
    if (out.images.length) result.images = out.images;
    return result;
  } catch (err) {
    return { error: err.message || String(err) };
  }
}

function status() {
  const list = [];
  for (const [name, s] of P.servers) {
    list.push({
      name,
      status: s.status,
      error: s.error || '',
      toolCount: s.tools.length,
      tools: s.tools.map((t) => t.originalName),
    });
  }
  return list;
}

function shutdown() {
  for (const name of Array.from(P.servers.keys())) {
    const s = P.servers.get(name);
    if (s) s.status = 'stopped';
    killServer(name);
  }
  P.servers.clear();
}

module.exports = {
  init,
  initFromDisk,
  saveConfig,
  getConfig,
  getToolDefs,
  callTool,
  status,
  shutdown,
  _internal: { sanitize, formatCallResult },
};