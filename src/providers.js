'use strict';

/**
 * 多模型适配层：把统一的对话/工具格式翻译成各家的 API 格式。
 * 支持三类：
 *  - openai      : OpenAI 兼容接口（DeepSeek / 通义千问 / Kimi / 智谱 GLM / OpenAI 等）
 *  - anthropic   : Anthropic Claude Messages API
 *  - gemini      : Google Gemini generateContent API
 * 同时支持非流式（chat）与流式（chatStream，SSE）两种调用。
 *
 * 统一消息格式：
 *   { role: 'user', content: string }
 *   { role: 'assistant', content: string, toolCalls: [{ id, name, arguments: object }] }
 *   { role: 'tool', toolCallId, name, content: string, images?: [{ mime, data(base64) }] }
 */

const crypto = require('crypto');

/**
 * 超时统一配置（毫秒）：
 * - requestJson  非流式 JSON 请求（登录、拉模型、测试连接等也复用）
 * - stream       流式对话（SSE 长连接，长回答可能持续数分钟）
 * - copilotJson  Copilot 短效令牌 / 内部接口（快接口，15s 足够）
 */
const TIMEOUTS = {
  requestJson: 180000,
  stream: 300000,
  copilotJson: 15000,
};

let seq = 0;
function genId(prefix) {
  seq += 1;
  return `${prefix || 'call'}_${Date.now().toString(36)}_${seq}`;
}

function normalizeBase(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function allowImages(provider) {
  return !provider || (provider.vision !== false && provider.vision !== 'false');
}

function safeParseJson(input) {
  if (input && typeof input === 'object') return input;
  if (typeof input !== 'string' || !input.trim()) return {};
  try {
    return JSON.parse(input);
  } catch (_) {
    return { raw: input };
  }
}

function extractErrorMessage(raw, status) {
  try {
    const data = JSON.parse(raw);
    return (
      (data && data.error && (data.error.message || data.error.msg || data.error.type)) ||
      (data && data.message) ||
      raw.slice(0, 400) ||
      `HTTP ${status}`
    );
  } catch (_) {
    return raw ? raw.slice(0, 400) : `HTTP ${status}`;
  }
}

/**
 * 配额 / 鉴权 / 限流类错误：这类问题换其他账号也多半是同类问题或属账号自身状态，
 * 不应继续自动兜底切换到下一个模型。
 */
function isQuotaError(err) {
  if (!err) return false;
  const s = Number(err.status);
  if (s === 401 || s === 402 || s === 403 || s === 429) return true;
  const msg = String(err.message || '').toLowerCase();
  return /余额|资源包|充值|额度|欠费|套餐|quota|balance|insufficient|credit|billing|rate limit|限流|用量超限|exceeded your current quota|forbidden|unauthorized/.test(msg);
}

async function requestJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || TIMEOUTS.requestJson);
  let res;
  try {
    res = await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === 'AbortError') {
      throw new Error('请求超时，请检查网络或换一个更快的模型');
    }
    throw new Error(`网络请求失败：${err.message}`);
  }
  clearTimeout(timer);
  const raw = await res.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch (_) {
    data = null;
  }
  if (!res.ok) { const e = new Error(extractErrorMessage(raw, res.status)); e.status = res.status; throw e; }
  if (!data) throw new Error('模型返回了无法解析的内容');
  return data;
}

/**
 * 发起流式请求，逐行解析 SSE。
 * 返回值：{ streamed: true } 或 { json: <非流式 JSON 回退> }
 */
async function streamRequest(url, options, timeoutMs, onLine, signal) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs || TIMEOUTS.stream);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    let res;
    try {
      res = await fetch(url, { ...options, signal: controller.signal });
    } catch (err) {
      if (timedOut) throw new Error('请求超时，请检查网络或换一个更快的模型');
      if (err && err.name === 'AbortError') throw new Error('请求已取消');
      throw new Error(`网络请求失败：${err.message}`);
    }
    if (!res.ok) {
      const raw = await res.text();
      const e = new Error(extractErrorMessage(raw, res.status));
      e.status = res.status;
      throw e;
    }
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('text/event-stream')) {
      // 某些兼容接口忽略 stream 参数，直接返回完整 JSON
      const raw = await res.text();
      let data = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch (_) {
        data = null;
      }
      if (!data) throw new Error('模型返回了无法解析的内容');
      return { json: data };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          let line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          if (line) onLine(line);
        }
      }
      if (buf.trim()) onLine(buf.trim());
    } catch (err) {
      if (timedOut) throw new Error('请求超时，请检查网络或换一个更快的模型');
      if (err && err.name === 'AbortError') throw new Error('请求已取消');
      throw err;
    } finally {
      try {
        reader.releaseLock();
      } catch (_) {
        /* ignore */
      }
    }
    return { streamed: true };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/* ------------------------------ GitHub Copilot ------------------------------ */

// GitHub Copilot 不是本地模型：通过 GitHub OAuth Device Flow 获取 GitHub 用户令牌，
// 再用它换取短效 Copilot API Token，直接请求官方 Copilot 接口（api.githubcopilot.com）。
// 不再依赖本地 copilot-api 代理（localhost:4141）。
const COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
const COPILOT_SCOPES = 'read:user';
const COPILOT_EDITOR_VERSION = 'vscode/1.151.1';
const COPILOT_PLUGIN_VERSION = 'copilot-chat/0.31.2';
const COPILOT_USER_AGENT = 'GitHubCopilotChat/0.31.2';
const COPILOT_API_VERSION = '2025-04-01';
const copilotTokenCache = new Map();

function copilotEditorHeaders() {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'editor-version': COPILOT_EDITOR_VERSION,
    'editor-plugin-version': COPILOT_PLUGIN_VERSION,
    'user-agent': COPILOT_USER_AGENT,
    'x-github-api-version': COPILOT_API_VERSION,
    'x-vscode-user-agent-library-version': 'electron-fetch',
  };
}

function copilotBaseFromTokenPayload(data, token) {
  const fromEndpoints = data && data.endpoints && (data.endpoints.api || data.endpoints.chat);
  if (fromEndpoints && /^https?:\/\//i.test(String(fromEndpoints))) return normalizeBase(fromEndpoints);
  // token 里带 proxy-ep=proxy.individual.githubcopilot.com，转成 api.individual.githubcopilot.com
  try {
    const seg = String(token || '').split(';').map((x) => x.trim()).find((x) => x.startsWith('proxy-ep='));
    const host = seg ? seg.slice('proxy-ep='.length).trim() : '';
    if (host) return 'https://' + host.replace(/^proxy\./i, 'api.');
  } catch (_) {}
  return 'https://api.githubcopilot.com';
}

async function fetchCopilotJson(url, options, timeoutMs, ctx) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || TIMEOUTS.copilotJson);
  let resp;
  let raw = '';
  try {
    resp = await fetch(url, { ...options, signal: controller.signal });
    raw = await resp.text();
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === 'AbortError') throw new Error((ctx || 'GitHub Copilot') + '请求超时，请检查网络');
    const m = err && err.message ? err.message : String(err);
    const proxyHint = /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network|ECONNRESET|EPROTO|certificate/i.test(m)
      ? '（若在公司网络/需要代理：设置环境变量 HTTPS_PROXY=http://代理地址:端口 后重启应用；Windows 也会自动读取系统代理）'
      : '';
    throw new Error((ctx || 'GitHub Copilot') + '网络请求失败：' + m + proxyHint);
  }
  clearTimeout(timer);
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch (_) {}
  if (!resp.ok) {
    const detail = extractErrorMessage(raw, resp.status);
    if (resp.status === 401) {
      throw new Error((ctx === 'GitHub 授权' ? 'GitHub 授权已失效，请重新登录 GitHub Copilot' : 'GitHub Copilot 令牌已失效，请到「模型与设置」重新登录 GitHub'));
    }
    if (resp.status === 403) {
      throw new Error('当前 GitHub 账号没有可用的 Copilot 权限或请求被限制（HTTP 403）：' + detail);
    }
    if (resp.status === 404) {
      throw new Error('当前 GitHub 账号未开通 GitHub Copilot，或所在组织未分配 Copilot 席位：' + detail);
    }
    throw new Error((ctx || 'GitHub Copilot') + '接口返回 HTTP ' + resp.status + '：' + detail);
  }
  if (!data) throw new Error((ctx || 'GitHub Copilot') + '返回了无法解析的内容');
  return data;
}

async function startCopilotDeviceFlow() {
  const data = await fetchCopilotJson(
    'https://github.com/login/device/code',
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'Astra-Workbench' },
      body: JSON.stringify({ client_id: COPILOT_CLIENT_ID, scope: COPILOT_SCOPES }),
    },
    15000,
    'GitHub 登录'
  );
  if (!data || !data.device_code || !data.user_code) throw new Error('GitHub 没有返回设备登录码，请稍后重试');
  return {
    device_code: String(data.device_code),
    user_code: String(data.user_code),
    verification_uri: String(data.verification_uri || 'https://github.com/login/device'),
    verification_uri_complete: data.verification_uri_complete ? String(data.verification_uri_complete) : '',
    expires_in: Number(data.expires_in) || 900,
    interval: Number(data.interval) || 5,
  };
}

async function pollCopilotDeviceFlow(deviceCode) {
  const code = String(deviceCode || '').trim();
  if (!code) throw new Error('缺少 device_code');
  const data = await fetchCopilotJson(
    'https://github.com/login/oauth/access_token',
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'Astra-Workbench' },
      body: JSON.stringify({ client_id: COPILOT_CLIENT_ID, device_code: code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
    },
    15000,
    'GitHub 授权'
  );
  if (data && data.access_token) {
    return { status: 'authorized', token: String(data.access_token), token_type: String(data.token_type || 'bearer'), scope: String(data.scope || '') };
  }
  const err = String((data && data.error) || '');
  if (err === 'authorization_pending') return { status: 'pending', interval: Number(data.interval) || 5 };
  if (err === 'slow_down') return { status: 'pending', interval: (Number(data.interval) || 5) + 5 };
  if (err === 'expired_token') throw new Error('GitHub 登录验证码已过期，请重新点击登录');
  if (err === 'access_denied') throw new Error('已取消 GitHub 授权');
  if (err === 'device_flow_disabled') throw new Error('当前 GitHub 应用未启用设备授权流程');
  throw new Error('GitHub 授权失败：' + String((data && data.error_description) || err || '未知错误'));
}

// 查询 GitHub 令牌对应的账户身份（login / name），用于多账户接入时区分不同 Copilot 账号。
const copilotAccountCache = new Map(); // githubToken -> { login, name, checkedAt }
async function copilotWhoAmI(githubToken) {
  const token = String(githubToken || '').trim();
  if (!token) return null;
  const cached = copilotAccountCache.get(token);
  if (cached && Date.now() - cached.checkedAt < 24 * 3600 * 1000) return cached;
  try {
    const data = await fetchCopilotJson(
      'https://api.github.com/user',
      { method: 'GET', headers: { ...copilotEditorHeaders(), authorization: 'token ' + token } },
      15000,
      'GitHub 账户'
    );
    const info = { login: String((data && data.login) || ''), name: String((data && data.name) || ''), checkedAt: Date.now() };
    if (copilotAccountCache.size > 30) copilotAccountCache.clear();
    copilotAccountCache.set(token, info);
    return info;
  } catch (_) {
    return null;
  }
}

async function getCopilotAuth(provider) {
  const githubToken = String((provider && provider.apiKey) || '').trim();
  if (!githubToken) {
    throw new Error('GitHub Copilot 需要先登录 GitHub 账号授权（设置 → 模型配置 → GitHub Copilot → 使用 GitHub 账号登录），或粘贴 GitHub 授权令牌');
  }
  const now = Date.now();
  const cached = copilotTokenCache.get(githubToken);
  if (cached && cached.expiresAt - 60000 > now) return cached;
  const data = await fetchCopilotJson(
    'https://api.github.com/copilot_internal/v2/token',
    {
      method: 'GET',
      headers: { ...copilotEditorHeaders(), authorization: 'token ' + githubToken },
    },
    20000,
    'GitHub 授权'
  );
  const token = String((data && data.token) || '').trim();
  if (!token) throw new Error('GitHub 没有返回 Copilot Token（请确认账号已开通 Copilot）');
  let expiresAt = now + 25 * 60 * 1000;
  if (data.expires_at) {
    const sec = Number(data.expires_at);
    if (sec > 0) expiresAt = sec * 1000;
  } else if (data.refresh_in) {
    const sec = Number(data.refresh_in);
    if (sec > 0) expiresAt = now + sec * 1000;
  }
  const auth = { token, base: copilotBaseFromTokenPayload(data, token), expiresAt };
  if (copilotTokenCache.size > 30) copilotTokenCache.clear();
  copilotTokenCache.set(githubToken, auth);
  return auth;
}

function copilotRequestHeaders(auth, opts) {
  const headers = {
    ...copilotEditorHeaders(),
    Authorization: 'Bearer ' + auth.token,
    'copilot-integration-id': 'vscode-chat',
    'openai-intent': 'conversation-panel',
    'x-request-id': crypto.randomUUID(),
  };
  if (opts && opts.vision && !(auth && auth.visionDisabled)) headers['copilot-vision-request'] = 'true';
  if (opts && opts.acceptOnly) {
    delete headers['Content-Type'];
    headers.Accept = 'application/json';
  }
  return headers;
}

async function listCopilotModels(provider) {
  const auth = await getCopilotAuth(provider);
  const data = await fetchCopilotJson(
    `${auth.base}/models`,
    { method: 'GET', headers: copilotRequestHeaders(auth, { acceptOnly: true }) },
    20000,
    'GitHub Copilot'
  );
  const raw = Array.isArray(data) ? data : Array.isArray(data && data.data) ? data.data : Array.isArray(data && data.models) ? data.models : [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = String(item && typeof item === 'object' ? item.id || item.name || '' : item || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/* ------------------ GitHub Copilot Responses API ------------------ */

// Copilot 的 codex 系列模型不支持 /chat/completions，只支持 Responses API（/responses）。
// 服务端被拒时会返回：model "xxx" is not accessible via the /chat/completions endpoint
function isCopilotProvider(provider) {
  const t = providerType(provider);
  return t === 'copilot' || t === 'github-copilot';
}

function usesCopilotResponsesApi(model) {
  return /codex/i.test(String(model || ''));
}

function isResponsesEndpointError(err) {
  return /not accessible via the \/chat\/completions endpoint/i.test(String((err && err.message) || ''));
}

// Copilot 套餐/企业策略禁用视觉时的服务端报错
function isVisionDisabledError(err) {
  return /vision has been disabled/i.test(String((err && err.message) || ''));
}

// 按 GitHub 令牌缓存「该账号 Vision 已被禁用」，后续请求直接剥图、不发视觉请求头
function copilotVisionDisabled(provider) {
  const githubToken = String((provider && provider.apiKey) || '').trim();
  const cached = githubToken && copilotTokenCache.get(githubToken);
  return Boolean(cached && cached.visionDisabled);
}

function markCopilotVisionDisabled(provider) {
  const githubToken = String((provider && provider.apiKey) || '').trim();
  const cached = githubToken && copilotTokenCache.get(githubToken);
  if (cached) cached.visionDisabled = true;
}

// 统一消息格式 → Responses API input 项。system 走 instructions 字段，不在这里处理。
function toCopilotResponsesInput(messages, withImages) {
  const out = [];
  for (let i = 0; i < (messages || []).length; i++) {
    const m = messages[i];
    if (m.role === 'user') {
      const parts = [{ type: 'input_text', text: String(m.content ?? '') }];
      if (withImages && Array.isArray(m.images) && m.images.length) {
        for (const img of m.images) {
          parts.push({ type: 'input_image', image_url: `data:${img.mime};base64,${img.data}` });
        }
      }
      out.push({ role: 'user', content: parts });
    } else if (m.role === 'assistant') {
      if (m.content) {
        out.push({ role: 'assistant', content: [{ type: 'output_text', text: String(m.content) }] });
      }
      for (const tc of m.toolCalls || []) {
        out.push({
          type: 'function_call',
          call_id: tc.id || genId('call'),
          name: tc.name,
          arguments: JSON.stringify(tc.arguments || {}),
        });
      }
    } else if (m.role === 'tool') {
      // 连续的工具结果先全部输出，再统一追加一条带图片的 user 消息
      const imgs = [];
      while (i < messages.length && messages[i].role === 'tool') {
        const t = messages[i];
        out.push({
          type: 'function_call_output',
          call_id: t.toolCallId || '',
          output: typeof t.content === 'string' ? t.content : JSON.stringify(t.content),
        });
        if (withImages && Array.isArray(t.images) && t.images.length) {
          for (const img of t.images) imgs.push(img);
        }
        i += 1;
      }
      i -= 1;
      if (imgs.length) {
        out.push({
          role: 'user',
          content: [
            { type: 'input_text', text: '（以上工具返回了截图，请查看图片。）' },
            ...imgs.map((img) => ({ type: 'input_image', image_url: `data:${img.mime};base64,${img.data}` })),
          ],
        });
      }
    }
  }
  return out;
}

// Responses API 的工具定义是扁平结构（name/parameters 直接在顶层），与 chat/completions 不同
function copilotResponsesToolDefs(tools) {
  return (tools || []).map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
}

function copilotResponsesBody(provider, system, messages, tools, stream) {
  const body = {
    model: provider.model,
    input: toCopilotResponsesInput(messages, allowImages(provider) && !copilotVisionDisabled(provider)),
    stream: Boolean(stream),
  };
  if (system) body.instructions = system;
  if (tools && tools.length) {
    body.tools = copilotResponsesToolDefs(tools);
    body.tool_choice = 'auto';
  }
  if (provider.maxTokens) body.max_output_tokens = Number(provider.maxTokens);
  if (provider.temperature !== undefined && provider.temperature !== null && provider.temperature !== '') {
    body.temperature = Number(provider.temperature);
  }
  return body;
}

// Responses API 输出解析：output 是事件数组（message / function_call 等）
function parseCopilotResponsesOutput(data) {
  let text = '';
  const toolCalls = [];
  for (const item of (data && data.output) || []) {
    if (item && item.type === 'message') {
      for (const part of item.content || []) {
        if ((part.type === 'output_text' || typeof part.text === 'string') && part.text) text += part.text;
      }
    } else if (item && item.type === 'function_call') {
      toolCalls.push({
        id: item.call_id || item.id || genId('call'),
        name: item.name || '',
        arguments: safeParseJson(item.arguments),
      });
    }
  }
  return { text, toolCalls: toolCalls.filter((t) => t.name) };
}

async function chatCopilotResponses(provider, system, messages, tools) {
  const auth = await getCopilotAuth(provider);
  const body = copilotResponsesBody(provider, system, messages, tools, false);
  let data;
  try {
    data = await requestJson(`${auth.base}/responses`, {
      method: 'POST',
      headers: copilotRequestHeaders(auth, { vision: allowImages(provider) }),
      body: JSON.stringify(body),
    });
  } catch (err) {
    // 该账号 Vision 被禁用：剥图重试一次（状态已缓存，后续请求不再带图）
    if (isVisionDisabledError(err) && !copilotVisionDisabled(provider)) {
      markCopilotVisionDisabled(provider);
      return chatCopilotResponses(provider, system, messages, tools);
    }
    throw err;
  }
  const parsed = parseCopilotResponsesOutput(data);
  return {
    text: parsed.text,
    toolCalls: parsed.toolCalls,
    usage: data.usage || null,
    stopReason: data.status || null,
  };
}

async function streamCopilotResponses(provider, system, messages, tools, onDelta, signal) {
  const auth = await getCopilotAuth(provider);
  const body = copilotResponsesBody(provider, system, messages, tools, true);
  let text = '';
  let usage = null;
  let finalData = null;
  let failMsg = null;

  const handleEvent = (ev) => {
    if (!ev || !ev.type) return;
    if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string' && ev.delta) {
      text += ev.delta;
      if (onDelta) onDelta(ev.delta);
    } else if ((ev.type === 'response.completed' || ev.type === 'response.incomplete') && ev.response) {
      finalData = ev.response;
      if (ev.response.usage) usage = ev.response.usage;
    } else if (ev.type === 'response.failed' || ev.type === 'error') {
      failMsg =
        (ev.response && ev.response.error && ev.response.error.message) ||
        (ev.error && ev.error.message) ||
        '模型返回错误';
    }
  };

  let res;
  try {
    res = await streamRequest(
      `${auth.base}/responses`,
      { method: 'POST', headers: copilotRequestHeaders(auth, { vision: allowImages(provider) }), body: JSON.stringify(body) },
      TIMEOUTS.stream,
      (line) => {
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        let ev;
        try {
          ev = JSON.parse(payload);
        } catch (_) {
          return;
        }
        handleEvent(ev);
      },
      signal
    );
  } catch (err) {
    // 该账号 Vision 被禁用：剥图重试一次（此刻尚未输出任何增量，可安全重试）
    if (isVisionDisabledError(err) && !copilotVisionDisabled(provider)) {
      markCopilotVisionDisabled(provider);
      return streamCopilotResponses(provider, system, messages, tools, onDelta, signal);
    }
    throw err;
  }

  if (failMsg) throw new Error(failMsg);

  // 某些网关忽略 stream 参数，直接返回完整 JSON
  if (res.json) {
    const parsed = parseCopilotResponsesOutput(res.json);
    if (parsed.text && !text) {
      text = parsed.text;
      if (onDelta) onDelta(parsed.text);
    }
    return { text, toolCalls: parsed.toolCalls, usage: res.json.usage || null, stopReason: res.json.status || null };
  }

  // 流式收尾：function_call 等结构化输出统一从 response.completed 里取，避免逐事件拼装漏项
  if (finalData) {
    const parsed = parseCopilotResponsesOutput(finalData);
    if (parsed.text && !text) {
      text = parsed.text;
      if (onDelta) onDelta(parsed.text);
    }
    return { text, toolCalls: parsed.toolCalls, usage, stopReason: finalData.status || null };
  }

  return { text, toolCalls: [], stopReason: null, usage };
}

/* ------------------------------ OpenAI 兼容 ------------------------------ */

function toOpenAIMessages(system, messages, withImages) {
  const out = [];
  if (system) out.push({ role: 'system', content: system });
  const list = messages || [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (m.role === 'user') {
      if (withImages && Array.isArray(m.images) && m.images.length) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: String(m.content ?? '') },
            ...m.images.map((img) => ({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.data}` } })),
          ],
        });
      } else {
        out.push({ role: 'user', content: String(m.content ?? '') });
      }
    } else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || null };
      if (Array.isArray(m.toolCalls) && m.toolCalls.length) {
        msg.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id || genId('call'),
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
        }));
      }
      out.push(msg);
    } else if (m.role === 'tool') {
      // 连续的工具结果先全部输出，再统一追加一条带图片的 user 消息
      const imgs = [];
      while (i < list.length && list[i].role === 'tool') {
        const t = list[i];
        out.push({
          role: 'tool',
          tool_call_id: t.toolCallId,
          content: typeof t.content === 'string' ? t.content : JSON.stringify(t.content),
        });
        if (withImages && Array.isArray(t.images) && t.images.length) {
          for (const img of t.images) imgs.push(img);
        }
        i += 1;
      }
      i -= 1;
      if (imgs.length) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: '（以上工具返回了截图，请查看图片。）' },
            ...imgs.map((img) => ({
              type: 'image_url',
              image_url: { url: `data:${img.mime};base64,${img.data}` },
            })),
          ],
        });
      }
    }
  }
  return out;
}

function openAIToolDefs(tools) {
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

async function openAICommonBody(provider, base, messages, tools, stream) {
  const body = {
    model: provider.model,
    messages,
    stream: Boolean(stream),
  };
  if (tools && tools.length) {
    body.tools = openAIToolDefs(tools);
    body.tool_choice = 'auto';
  }
  if (provider.maxTokens) body.max_tokens = Number(provider.maxTokens);
  if (provider.temperature !== undefined && provider.temperature !== null && provider.temperature !== '') {
    body.temperature = Number(provider.temperature);
  }
  // GitHub Copilot：使用 GitHub 授权换取的短效 Copilot Token 直接访问官方端点
  if (providerType(provider) === 'copilot' || providerType(provider) === 'github-copilot') {
    const auth = await getCopilotAuth(provider);
    return {
      url: `${auth.base}/chat/completions`,
      headers: copilotRequestHeaders(auth, { vision: allowImages(provider) }),
      body,
    };
  }
  const headers = { 'Content-Type': 'application/json' };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  return { url: `${base}/chat/completions`, headers, body };
}

async function chatOpenAI(provider, system, messages, tools) {
  const isCopilot = isCopilotProvider(provider);
  const base = isCopilot ? '' : normalizeBase(provider.baseUrl || 'https://api.openai.com/v1');
  // codex 等模型只支持 Responses API，直接改道，不先撞 /chat/completions
  if (isCopilot && usesCopilotResponsesApi(provider.model)) {
    return chatCopilotResponses(provider, system, messages, tools);
  }
  // Copilot 账号 Vision 已被禁用时不再带图（状态缓存于 Token 缓存）
  const withImages = allowImages(provider) && !(isCopilot && copilotVisionDisabled(provider));
  const req = await openAICommonBody(provider, base, toOpenAIMessages(system, messages, withImages), tools, false);
  let data;
  try {
    data = await requestJson(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) });
  } catch (err) {
    // 服务端提示该模型不支持 /chat/completions 时自动改走 /responses
    if (isCopilot && isResponsesEndpointError(err)) {
      return chatCopilotResponses(provider, system, messages, tools);
    }
    // 该账号 Vision 被禁用：剥图重试一次
    if (isCopilot && isVisionDisabledError(err) && !copilotVisionDisabled(provider)) {
      markCopilotVisionDisabled(provider);
      return chatOpenAI(provider, system, messages, tools);
    }
    throw err;
  }
  const choice = data.choices && data.choices[0];
  const msg = (choice && choice.message) || {};
  const toolCalls = (msg.tool_calls || []).map((tc) => ({
    id: tc.id || genId('call'),
    name: tc.function ? tc.function.name : tc.name,
    arguments: safeParseJson(tc.function ? tc.function.arguments : tc.arguments),
  }));
  return {
    text: typeof msg.content === 'string' ? msg.content : '',
    toolCalls,
    usage: data.usage || null,
    stopReason: choice ? choice.finish_reason : null,
  };
}

async function streamOpenAI(provider, system, messages, tools, onDelta, signal) {
  const isCopilot = isCopilotProvider(provider);
  const base = isCopilot ? '' : normalizeBase(provider.baseUrl || 'https://api.openai.com/v1');
  // codex 等模型只支持 Responses API，直接改道，不先撞 /chat/completions
  if (isCopilot && usesCopilotResponsesApi(provider.model)) {
    return streamCopilotResponses(provider, system, messages, tools, onDelta, signal);
  }
  // Copilot 账号 Vision 已被禁用时不再带图（状态缓存于 Token 缓存）
  const withImages = allowImages(provider) && !(isCopilot && copilotVisionDisabled(provider));
  const req = await openAICommonBody(provider, base, toOpenAIMessages(system, messages, withImages), tools, true);
  let text = '';
  const acc = {};
  let stopReason = null;
  let usage = null;

  const handleChunk = (data) => {
    if (data && data.usage) usage = data.usage;
    if (data && data.error) {
      const e = data.error;
      throw new Error(e.message || e.msg || '模型返回错误');
    }
    const choice = data && data.choices && data.choices[0];
    if (!choice) return;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string' && delta.content) {
      text += delta.content;
      if (onDelta) onDelta(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const i = tc.index != null ? tc.index : 0;
        if (!acc[i]) acc[i] = { id: tc.id || genId('call'), name: '', arguments: '' };
        if (tc.id) acc[i].id = tc.id;
        if (tc.function && tc.function.name) acc[i].name += tc.function.name;
        if (tc.function && tc.function.arguments) acc[i].arguments += tc.function.arguments;
      }
    }
    if (choice.finish_reason) stopReason = choice.finish_reason;
  };

  let res;
  try {
    res = await streamRequest(
      req.url,
      { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) },
      TIMEOUTS.stream,
      (line) => {
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        let data;
        try {
          data = JSON.parse(payload);
        } catch (_) {
          return;
        }
        handleChunk(data);
      },
      signal
    );
  } catch (err) {
    // 服务端提示该模型不支持 /chat/completions 时自动改走 /responses（此刻尚未输出任何增量，可安全重试）
    if (isCopilot && isResponsesEndpointError(err)) {
      return streamCopilotResponses(provider, system, messages, tools, onDelta, signal);
    }
    // 该账号 Vision 被禁用：剥图重试一次
    if (isCopilot && isVisionDisabledError(err) && !copilotVisionDisabled(provider)) {
      markCopilotVisionDisabled(provider);
      return streamOpenAI(provider, system, messages, tools, onDelta, signal);
    }
    throw err;
  }

  if (res.json) {
    const choice = res.json.choices && res.json.choices[0];
    const msg = (choice && choice.message) || {};
    const t = typeof msg.content === 'string' ? msg.content : '';
    if (t) {
      text = t;
      if (onDelta) onDelta(t);
    }
    return {
      text,
      toolCalls: (msg.tool_calls || []).map((tc) => ({
        id: tc.id || genId('call'),
        name: tc.function ? tc.function.name : tc.name,
        arguments: safeParseJson(tc.function ? tc.function.arguments : tc.arguments),
      })),
      stopReason: choice ? choice.finish_reason : null,
    };
  }

  const toolCalls = Object.keys(acc)
    .sort((a, b) => Number(a) - Number(b))
    .map((k) => ({ id: acc[k].id, name: acc[k].name, arguments: safeParseJson(acc[k].arguments) }))
    .filter((t) => t.name);
  return { text, toolCalls, stopReason, usage };
}

/* ------------------------------ Anthropic ------------------------------ */

function toAnthropicMessages(messages, withImages) {
  const out = [];
  for (const m of messages || []) {
    if (m.role === 'user') {
      const blocks = [{ type: 'text', text: String(m.content ?? '') }];
      if (withImages && Array.isArray(m.images) && m.images.length) {
        for (const img of m.images) {
          blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.data } });
        }
      }
      const last = out[out.length - 1];
      if (last && last.role === 'user') {
        last.content.push(...blocks);
      } else {
        out.push({ role: 'user', content: blocks });
      }
    } else if (m.role === 'assistant') {
      const blocks = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls || []) {
        blocks.push({ type: 'tool_use', id: tc.id || genId('toolu'), name: tc.name, input: tc.arguments || {} });
      }
      out.push({ role: 'assistant', content: blocks.length ? blocks : [{ type: 'text', text: '' }] });
    } else if (m.role === 'tool') {
      const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      let content;
      if (withImages && Array.isArray(m.images) && m.images.length) {
        content = [
          { type: 'text', text: text || '（截图）' },
          ...m.images.map((img) => ({
            type: 'image',
            source: { type: 'base64', media_type: img.mime, data: img.data },
          })),
        ];
      } else {
        content = text;
      }
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content };
      const last = out[out.length - 1];
      if (last && last.role === 'user' && last.content.every((b) => b.type === 'tool_result')) {
        last.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
    }
  }
  return out;
}

function anthropicCommonBody(provider, base, system, messages, tools, stream) {
  const body = {
    model: provider.model,
    max_tokens: Number(provider.maxTokens || 8192),
    messages,
    stream: Boolean(stream),
  };
  if (system) body.system = system;
  if (tools && tools.length) {
    body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  }
  if (provider.temperature !== undefined && provider.temperature !== null && provider.temperature !== '') {
    body.temperature = Number(provider.temperature);
  }
  const headers = { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' };
  if (provider.apiKey) headers['x-api-key'] = provider.apiKey;
  return { url: `${base}/messages`, headers, body };
}

function parseAnthropicBlocks(blocks) {
  let text = '';
  const toolCalls = [];
  for (const b of blocks || []) {
    if (b.type === 'text') text += b.text || '';
    else if (b.type === 'tool_use') {
      toolCalls.push({ id: b.id || genId('toolu'), name: b.name, arguments: b.input || {} });
    }
  }
  return { text, toolCalls };
}

async function chatAnthropic(provider, system, messages, tools) {
  const base = normalizeBase(provider.baseUrl || 'https://api.anthropic.com/v1');
  const req = anthropicCommonBody(provider, base, system, toAnthropicMessages(messages, allowImages(provider)), tools, false);
  const data = await requestJson(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) });
  const parsed = parseAnthropicBlocks(data.content);
  return { text: parsed.text, toolCalls: parsed.toolCalls, usage: data.usage || null, stopReason: data.stop_reason || null };
}

async function streamAnthropic(provider, system, messages, tools, onDelta, signal) {
  const base = normalizeBase(provider.baseUrl || 'https://api.anthropic.com/v1');
  const req = anthropicCommonBody(provider, base, system, toAnthropicMessages(messages, allowImages(provider)), tools, true);
  let text = '';
  const blocks = {};
  let stopReason = null;
  let usage = null;

  const handleEvent = (ev) => {
    if (!ev || !ev.type) return;
    if (ev.type === 'error') {
      throw new Error((ev.error && ev.error.message) || '模型返回错误');
    }
    if (ev.type === 'message_start' && ev.message && ev.message.usage) {
      usage = { ...(usage || {}), ...ev.message.usage };
    }
    if (ev.type === 'content_block_start') {
      const cb = ev.content_block || {};
      if (cb.type === 'tool_use') {
        blocks[ev.index] = { id: cb.id || genId('toolu'), name: cb.name, json: '' };
      }
    } else if (ev.type === 'content_block_delta') {
      const d = ev.delta || {};
      if (d.type === 'text_delta' && d.text) {
        text += d.text;
        if (onDelta) onDelta(d.text);
      } else if (d.type === 'input_json_delta') {
        const b = blocks[ev.index];
        if (b) b.json += d.partial_json || '';
      }
    } else if (ev.type === 'message_delta') {
      if (ev.delta && ev.delta.stop_reason) stopReason = ev.delta.stop_reason;
      if (ev.usage) usage = { ...(usage || {}), ...ev.usage };
    }
  };

  const res = await streamRequest(
    req.url,
    { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) },
    TIMEOUTS.stream,
    (line) => {
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let ev;
      try {
        ev = JSON.parse(payload);
      } catch (_) {
        return;
      }
      handleEvent(ev);
    },
    signal
  );

  if (res.json) {
    const parsed = parseAnthropicBlocks(res.json.content);
    if (parsed.text) {
      text = parsed.text;
      if (onDelta) onDelta(parsed.text);
    }
    return { text, toolCalls: parsed.toolCalls, stopReason: res.json.stop_reason || null, usage: res.json.usage || null };
  }

  const toolCalls = Object.keys(blocks)
    .sort((a, b) => Number(a) - Number(b))
    .map((k) => ({ id: blocks[k].id, name: blocks[k].name, arguments: safeParseJson(blocks[k].json) }))
    .filter((t) => t.name);
  return { text, toolCalls, stopReason, usage };
}

/* ------------------------------ Gemini ------------------------------ */

function cleanGeminiSchema(schema) {
  if (Array.isArray(schema)) return schema.map(cleanGeminiSchema);
  if (schema && typeof schema === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(schema)) {
      if (k === '$schema' || k === 'additionalProperties' || k === 'default' || k === 'title') continue;
      out[k] = cleanGeminiSchema(v);
    }
    return out;
  }
  return schema;
}

function toGeminiContents(messages, withImages) {
  const out = [];
  for (const m of messages || []) {
    if (m.role === 'user') {
      const parts = [{ text: String(m.content ?? '') }];
      if (withImages && Array.isArray(m.images) && m.images.length) {
        for (const img of m.images) parts.push({ inlineData: { mimeType: img.mime, data: img.data } });
      }
      const last = out[out.length - 1];
      if (last && last.role === 'user' && last.parts.every((p) => typeof p.text === 'string' || p.inlineData)) {
        last.parts.push(...parts);
      } else {
        out.push({ role: 'user', parts });
      }
    } else if (m.role === 'assistant') {
      const parts = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls || []) {
        parts.push({ functionCall: { name: tc.name, args: tc.arguments || {} } });
      }
      out.push({ role: 'model', parts: parts.length ? parts : [{ text: '' }] });
    } else if (m.role === 'tool') {
      const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      const fnPart = { functionResponse: { name: m.name, response: { result: content } } };
      const imgParts =
        withImages && Array.isArray(m.images) && m.images.length
          ? m.images.map((img) => ({ inlineData: { mimeType: img.mime, data: img.data } }))
          : [];
      const last = out[out.length - 1];
      if (last && last.role === 'user' && last.parts.every((p) => p.functionResponse)) {
        last.parts.push(fnPart, ...imgParts);
      } else {
        out.push({ role: 'user', parts: [fnPart, ...imgParts] });
      }
    }
  }
  return out;
}

function geminiCommonBody(provider, system, messages, tools) {
  const body = {
    contents: messages,
    generationConfig: { maxOutputTokens: Number(provider.maxTokens || 8192) },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (tools && tools.length) {
    body.tools = [
      {
        functionDeclarations: tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: cleanGeminiSchema(t.parameters),
        })),
      },
    ];
  }
  if (provider.temperature !== undefined && provider.temperature !== null && provider.temperature !== '') {
    body.generationConfig.temperature = Number(provider.temperature);
  }
  const headers = { 'Content-Type': 'application/json' };
  if (provider.apiKey) headers['x-goog-api-key'] = provider.apiKey;
  return { headers, body };
}

function parseGeminiParts(parts, state) {
  let text = '';
  const toolCalls = [];
  for (const p of parts || []) {
    if (p.thought) continue;
    if (typeof p.text === 'string') text += p.text;
    if (p.functionCall) {
      toolCalls.push({ id: genId('gem'), name: p.functionCall.name, arguments: p.functionCall.args || {} });
    }
  }
  void state;
  return { text, toolCalls };
}

async function chatGemini(provider, system, messages, tools) {
  const base = normalizeBase(provider.baseUrl || 'https://generativelanguage.googleapis.com/v1beta');
  const model = String(provider.model || '').replace(/^models\//, '');
  const common = geminiCommonBody(provider, system, toGeminiContents(messages, allowImages(provider)), tools);
  const data = await requestJson(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: common.headers,
    body: JSON.stringify(common.body),
  });
  const candidate = data.candidates && data.candidates[0];
  const parsed = parseGeminiParts((candidate && candidate.content && candidate.content.parts) || []);
  return {
    text: parsed.text,
    toolCalls: parsed.toolCalls,
    usage: data.usageMetadata || null,
    stopReason: candidate ? candidate.finishReason : null,
  };
}

async function streamGemini(provider, system, messages, tools, onDelta, signal) {
  const base = normalizeBase(provider.baseUrl || 'https://generativelanguage.googleapis.com/v1beta');
  const model = String(provider.model || '').replace(/^models\//, '');
  const common = geminiCommonBody(provider, system, toGeminiContents(messages, allowImages(provider)), tools);
  let text = '';
  const toolCalls = [];
  let stopReason = null;
  let usage = null;

  const handleChunk = (data) => {
    if (data && data.error) throw new Error(data.error.message || '模型返回错误');
    if (data && data.usageMetadata) usage = data.usageMetadata;
    const candidate = data && data.candidates && data.candidates[0];
    if (!candidate) return;
    const parts = (candidate.content && candidate.content.parts) || [];
    for (const p of parts) {
      if (p.thought) continue;
      if (typeof p.text === 'string' && p.text) {
        text += p.text;
        if (onDelta) onDelta(p.text);
      }
      if (p.functionCall) {
        toolCalls.push({ id: genId('gem'), name: p.functionCall.name, arguments: p.functionCall.args || {} });
      }
    }
    if (candidate.finishReason) stopReason = candidate.finishReason;
  };

  const res = await streamRequest(
    `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
    { method: 'POST', headers: common.headers, body: JSON.stringify(common.body) },
    TIMEOUTS.stream,
    (line) => {
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let data;
      try {
        data = JSON.parse(payload);
      } catch (_) {
        return;
      }
      handleChunk(data);
    },
    signal
  );

  if (res.json) {
    const items = Array.isArray(res.json) ? res.json : [res.json];
    for (const item of items) handleChunk(item);
  }

  return { text, toolCalls, stopReason, usage };
}

/* ------------------------------ 入口 ------------------------------ */

function providerType(provider) {
  return String((provider && provider.type) || 'openai').toLowerCase();
}

async function chat(provider, system, messages, tools) {
  if (!provider || !provider.model) throw new Error('未配置模型名称');
  const type = providerType(provider);
  if (type === 'anthropic' || type === 'claude') return chatAnthropic(provider, system, messages, tools);
  if (type === 'gemini' || type === 'google') return chatGemini(provider, system, messages, tools);
  return chatOpenAI(provider, system, messages, tools);
}

async function chatStream(provider, system, messages, tools, onDelta, signal) {
  if (!provider || !provider.model) throw new Error('未配置模型名称');
  const type = providerType(provider);
  if (type === 'anthropic' || type === 'claude') return streamAnthropic(provider, system, messages, tools, onDelta, signal);
  if (type === 'gemini' || type === 'google') return streamGemini(provider, system, messages, tools, onDelta, signal);
  return streamOpenAI(provider, system, messages, tools, onDelta, signal);
}

module.exports = {
  chat,
  chatStream,
  copilot: {
    startDeviceFlow: startCopilotDeviceFlow,
    pollDeviceFlow: pollCopilotDeviceFlow,
    whoAmI: copilotWhoAmI,
    getAuth: getCopilotAuth,
    listModels: listCopilotModels,
  },
  // 导出内部转换函数便于测试
  _internal: {
    TIMEOUTS,
    toOpenAIMessages,
    toAnthropicMessages,
    toGeminiContents,
    cleanGeminiSchema,
    copilotBaseFromTokenPayload,
    usesCopilotResponsesApi,
    isResponsesEndpointError,
    isVisionDisabledError,
    isQuotaError,
    copilotVisionDisabled,
    markCopilotVisionDisabled,
    toCopilotResponsesInput,
    copilotResponsesBody,
    copilotResponsesToolDefs,
    parseCopilotResponsesOutput,
  },
};