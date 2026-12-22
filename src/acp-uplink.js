'use strict';

/**
 * ACP uplink：把本机已安装的命令行 Agent 作为 ACP（Agent Client Protocol）服务接入。
 * 提供「一次意图一次调用」之外的会话化能力：prompt / steer / progress / cancel，
 * 并把外部 Agent 的权限请求（request_permission）回流给上层确认入口，而不是自动批准。
 *
 * 设计约束：
 * - 零第三方依赖，走 stdio JSON-RPC 2.0。
 * - 探不到 ACP CLI 时返回明确错误，不伪装成功。
 * - 权限请求默认不自动批准；必须由上层 onPermission 回调返回 true 才回复 allowed。
 */

const { spawn } = require('child_process');

// 常见 ACP CLI：命令 + 启动参数。可用 ASTRA_ACP_CUSTOM 覆盖或追加。
const ACP_PRESETS = {
  'codex-acp': ['codex-acp', []],
  'claude-agent-acp': ['claude-agent-acp', []],
  qwen: ['qwen', ['--acp']],
  gemini: ['gemini', ['--acp']],
  qodercli: ['qodercli', ['--acp']],
};

function loadCustom() {
  try {
    const v = JSON.parse(process.env.ASTRA_ACP_CUSTOM || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch (_) {
    return {};
  }
}

/** 探测 PATH 上可用的 ACP CLI，返回 [{ name, cmd, args }]。 */
function detect() {
  const merged = { ...ACP_PRESETS, ...loadCustom() };
  const out = [];
  for (const [name, spec] of Object.entries(merged)) {
    let cmd = '';
    let args = [];
    if (typeof spec === 'string') {
      const parts = spec.split(/\s+/).filter(Boolean);
      cmd = parts[0] || '';
      args = parts.slice(1);
    } else if (Array.isArray(spec) && spec.length) {
      cmd = String(spec[0]);
      args = (spec[1] || []).map(String);
    }
    if (!cmd) continue;
    out.push({ name, cmd, args });
  }
  return out;
}

/** 检查命令是否可执行（spawn --help，短超时；不阻塞主流程太久）。 */
function probe(cmd, args, ms = 1200) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, [...args, '--help'], { stdio: 'ignore', windowsHide: true });
    } catch (_) {
      resolve(false);
      return;
    }
    let done = false;
    const finish = (v) => { if (!done) { done = true; try { child.kill(); } catch (_) {} resolve(v); } };
    const t = setTimeout(() => finish(false), ms);
    child.on('error', () => { clearTimeout(t); finish(false); });
    child.on('spawn', () => { clearTimeout(t); finish(true); });
  });
}

/** 列出本机可用的 ACP Agent。 */
async function listAgents() {
  const found = await detect();
  const results = [];
  for (const a of found) {
    // eslint-disable-next-line no-await-in-loop
    const ok = await probe(a.cmd, a.args);
    results.push({ name: a.name, cmd: a.cmd, args: a.args, available: ok });
  }
  return results;
}

const sessions = new Map();
let seq = 0;
function nextId() {
  seq += 1;
  return `acp-${Date.now().toString(36)}-${seq}`;
}

/**
 * 启动一个 ACP 会话。
 * @param {object} opts { agent, cwd, onPermission }
 *   onPermission(params) => Promise<boolean> 由上层决定是否批准外部 Agent 的权限请求。
 */
async function startSession(opts) {
  const o = opts || {};
  const agent = String(o.agent || '').trim();
  const found = await listAgents();
  const spec = found.find((x) => x.name === agent && x.available);
  if (!spec) {
    const names = found.map((x) => `${x.name}${x.available ? '' : '(未安装)'}`).join(' / ');
    return { error: `本机没有可用的 ACP Agent「${agent}」。探测结果：${names || '无'}。可用 ASTRA_ACP_CUSTOM 配置。` };
  }
  let child;
  try {
    child = spawn(spec.cmd, spec.args, {
      cwd: o.cwd && require('fs').existsSync(o.cwd) ? o.cwd : process.cwd(),
      env: { ...process.env, ASTRA_TASK: String(o.task || '') },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (e) {
    return { error: `启动 ACP Agent ${agent} 失败：${e.message}` };
  }
  const id = nextId();
  const session = {
    id, agent, child, pending: new Map(), progress: [], events: [],
    onPermission: typeof o.onPermission === 'function' ? o.onPermission : null,
    permissionPolicy: o.permissionPolicy === 'allow' ? 'allow' : 'confirm',
    buf: '', stopped: false,
  };
  sessions.set(id, session);

  child.stdout.on('data', (chunk) => {
    session.buf += chunk.toString('utf8');
    let idx;
    while ((idx = session.buf.indexOf('\n')) >= 0) {
      const line = session.buf.slice(0, idx).trim();
      session.buf = session.buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (_) { continue; }
      handleMessage(session, msg);
    }
  });
  child.stderr.on('data', (d) => {
    session.events.push({ type: 'stderr', text: String(d).slice(0, 2000) });
  });
  child.on('close', () => {
    session.stopped = true;
    for (const p of session.pending.values()) p.resolve({ error: 'ACP Agent 已退出' });
    session.pending.clear();
  });

  const init = await request(session, 'initialize', {
    protocolVersion: '1',
    clientInfo: { name: 'astra-workbench' },
    capabilities: {},
  });
  if (init && init.error) {
    stopSession(id);
    return { error: `ACP initialize 失败：${init.error}` };
  }
  return { ok: true, session_id: id, agent, info: init.result || init };
}

function handleMessage(session, msg) {
  if (msg.id !== undefined && session.pending.has(msg.id)) {
    const p = session.pending.get(msg.id);
    session.pending.delete(msg.id);
    p.resolve(msg);
    return;
  }
  const method = String(msg.method || '');
  if (method === 'session/update' || method === 'sessionUpdate') {
    const u = msg.params && (msg.params.update || msg.params);
    session.progress.push({ at: Date.now(), update: u });
    if (session.progress.length > 200) session.progress.shift();
    return;
  }
  if (method === 'request_permission' || method === 'session/request_permission') {
    const params = msg.params || {};
    const reply = async (approved) => {
      await request(session, msg.id, { outcome: { outcome: approved ? 'selected' : 'cancelled', optionId: approved ? 'allow_once' : 'reject_once' } }, true);
    };
    // 核心：权限请求不自动批准。confirm 策略必须经上层 onPermission 回调。
    if (session.permissionPolicy === 'allow') {
      reply(true).catch(() => {});
    } else if (typeof session.onPermission === 'function') {
      Promise.resolve(session.onPermission(params)).then((ok) => reply(Boolean(ok))).catch(() => reply(false));
    } else {
      reply(false).catch(() => {});
    }
  }
}

function request(session, methodOrId, params, isReply) {
  return new Promise((resolve) => {
    if (session.stopped || !session.child || !session.child.stdin) {
      resolve({ error: 'ACP 会话已停止' });
      return;
    }
    const id = isReply ? methodOrId : nextId();
    const msg = isReply
      ? { jsonrpc: '2.0', id, result: params }
      : { jsonrpc: '2.0', id, method: methodOrId, params: params || {} };
    if (!isReply) {
      const timer = setTimeout(() => {
        if (session.pending.has(id)) {
          session.pending.delete(id);
          resolve({ error: `ACP 请求超时：${methodOrId}` });
        }
      }, 600000);
      session.pending.set(id, { resolve: (r) => { clearTimeout(timer); resolve(r); } });
    }
    try {
      session.child.stdin.write(JSON.stringify(msg) + '\n');
    } catch (e) {
      if (!isReply && session.pending.has(id)) session.pending.delete(id);
      resolve({ error: `ACP 写入失败：${e.message}` });
    }
  });
}

/** 发送任务（或 steer 纠偏）。 */
async function prompt(sessionId, text, opts) {
  const s = sessions.get(sessionId);
  if (!s) return { error: `未知 ACP 会话：${sessionId}` };
  const o = opts || {};
  const r = await request(s, 'session/prompt', {
    sessionId: o.sessionId || 'default',
    prompt: [{ type: 'text', text: String(text || '') }],
  });
  return r && r.error ? r : { ok: true, result: r.result || r, session_id: sessionId };
}

/** 查询进度事件。 */
function progress(sessionId, since) {
  const s = sessions.get(sessionId);
  if (!s) return { error: `未知 ACP 会话：${sessionId}` };
  const from = Number(since) || 0;
  return { ok: true, events: s.progress.slice(from), next: s.progress.length };
}

/** 取消当前作业。 */
function cancel(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) return { error: `未知 ACP 会话：${sessionId}` };
  request(s, 'session/cancel', { sessionId: 'default' }).catch(() => {});
  return { ok: true, message: '已发送取消请求' };
}

/** 停止并清理会话。 */
function stopSession(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) return { ok: false };
  try { s.child.kill('SIGKILL'); } catch (_) {}
  for (const p of s.pending.values()) p.resolve({ error: 'ACP 会话已停止' });
  s.pending.clear();
  sessions.delete(sessionId);
  return { ok: true };
}

module.exports = { detect, listAgents, startSession, prompt, progress, cancel, stopSession, ACP_PRESETS };
