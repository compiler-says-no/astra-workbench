/* Astra 工作台 - 前端主逻辑 */
'use strict';

/* ------------------------------ 常量与预设 ------------------------------ */

const LS_KEY = 'astra_workbench_v1';

const PRESETS = {
  copilot: { name: 'GitHub Copilot', type: 'openai', baseUrl: 'http://localhost:4141/v1', model: 'gpt-6.3-astra', vision: true },
  deepseek: { name: 'DeepSeek', type: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', vision: true },
  qwen: { name: '通义千问', type: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen4-max', vision: true },
  kimi: { name: 'Kimi', type: 'openai', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k3.1-pro', vision: true },
  glm: { name: '智谱 GLM', type: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.4', vision: true },
  claude: { name: 'Anthropic Claude', type: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5', vision: true },
  gemini: { name: 'Google Gemini', type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-4-carbon', vision: true },
  openai: { name: 'OpenAI 兼容', type: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.3-astra', vision: true },
  custom: { name: '自定义接口', type: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5', vision: false },
};

// 旧版本预设模型 → 新模型（老用户存档自动升级；只在模型名仍等于旧预设时才改）
const LEGACY_MODELS = {
  'deepseek-chat': { model: 'deepseek-flash', vision: true },
  'qwen-plus': { model: 'qwen4-max', vision: true },
  'moonshot-v1-32k': { model: 'kimi-k3.1-pro', vision: true },
  'claude-sonnet-4-5': { model: 'claude-sonnet-5-5', vision: true },
  'gemini-2.5-pro': { model: 'gemini-4-carbon', vision: true },
  'gpt-4.1': { model: 'gpt-6.3-astra', vision: true },
};

const TOOL_ICONS = {
  run_command: '▶',
  read_file: '📄',
  write_file: '✏️',
  edit_file: '✂️',
  list_dir: '📁',
  web_fetch: '🌐',
  web_search: '🔎',
  screenshot: '📸',
  mouse_click: '🖱️',
  mouse_drag: '🖱️',
  type_text: '⌨️',
  key_press: '⌨️',
  scroll: '🖲️',
  wait: '⏳',
  update_todos: '📝',
  undo_file: '↩️',
  list_backups: '🗂️',
  open_url: '🌐',
  ocr_image: '🔤',
  read_document: '📑',
  create_document: '📝',
  spawn_subagents: '🧠',
  browser_open: '🧭',
  browser_click: '🖱️',
  browser_type: '⌨️',
  browser_screenshot: '📸',
  browser_close: '🧭',
};

const SCREEN_TOOLS = ['screenshot', 'mouse_click', 'mouse_drag', 'type_text', 'key_press', 'scroll'];

const STATUS_TEXT = {
  awaiting: '等待批准',
  running: '执行中…',
  done: '完成',
  error: '失败',
  denied: '已拒绝',
};

const BASE_SYSTEM_PROMPT = `你是「Astra 工作台」，一个运行在用户本机电脑上的全能 AI Agent 助手。
你可以通过工具真实地操作这台电脑：执行终端命令、读取和修改文件、浏览目录、抓取网页、搜索互联网，以及直接控制屏幕（截图、鼠标点击与拖拽、键盘输入、滚动）。

工作原则：
1. 接到任务先理解目标，需要动手的操作直接调用工具去完成，不要只停留在给建议。
2. 多步骤的复杂任务，先用 update_todos 列出任务清单（并把当前步骤标成 in_progress），每完成一步就更新清单，方便用户看到进度。
3. 修改文件或执行有副作用的命令前，先用 list_dir / read_file 了解现状；如果改坏了可以用 undo_file 还原最近一次修改，list_backups 可查看可还原的快照。
4. 路径可以写绝对路径，也可以写相对工作目录的路径；注意当前操作系统的路径写法。
5. 工具返回错误时，分析原因并修正方案，不要原样重复失败的调用。
6. 涉及较大的改动，先说明计划再动手；完成后用简洁的中文总结做了什么、结果如何、涉及哪些文件。
7. 回答以准确为先，不确定的内容要明确说明；用户说中文时就用中文回复。
8. 办公文档：用 read_document 读取 docx / xlsx / pptx / pdf 等文档；用 create_document 生成 docx / xlsx / md / html / pdf；模型看不到截图或需要精确抄录屏幕文字时，用 ocr_image 或 screenshot(ocr=true)；有多个互相独立的调研子问题时，用 spawn_subagents 并行派发只读子 Agent。

## 屏幕控制
你可以像人一样操作桌面：
- screenshot：截取当前屏幕，返回截图图片和尺寸。也可以传 x、y、width、height 只截取某个区域放大查看（返回说明会写明如何换算成整屏坐标）。
- mouse_click(x, y)：点击鼠标，button 可选 left/right/middle，count=2 表示双击。
- mouse_drag(from_x, from_y, to_x, to_y)：按住左键拖拽，用于拖动窗口、选中文本、拖滑块。
- type_text(text)：向当前输入焦点输入文字（支持中文，通过剪贴板粘贴）。先用 mouse_click 点中输入框再用它。
- key_press(keys)：按特殊键或组合键，例如 Enter、Escape、Tab、Backspace、ctrl+c、cmd+space。
- scroll(direction, amount)：滚动页面或列表。
- wait(ms)：等待界面响应，点击或输入之后可以稍等片刻。

操作桌面的规范：
- 先 screenshot 看清屏幕，再决定点哪里；每一步关键操作后重新 screenshot 确认结果，不要盲点。
- 点击前核对坐标，尽量点控件的中心位置。
- 涉及付款、删除、发送隐私信息、关闭未保存文档等高风险操作前，先向用户说明并等待用户确认。
- 如果截图失败（例如缺少权限），把报错原因告诉用户并给出解决步骤，不要反复重试。`;

/* ------------------------------ 全局状态 ------------------------------ */

let INFO = { platform: 'unknown', osName: '未知系统', home: '', cwd: '' };
let TOOLS = [];
let TOOL_RISKY = {};
let APPROVAL = null; // { id, resolve }
let CURRENT_ABORT = null;
let EDITING_PROFILE_ID = null;
let PENDING_ATTACHMENTS = []; // [{ kind:'image'|'text', name, mime?, data?, text? }]
let PROJECT_MEMORY = '';
let CONV_FILTER = '';

const $ = (id) => document.getElementById(id);
const el = {
  convList: $('convList'),
  convTitle: $('convTitle'),
  chat: $('chat'),
  input: $('input'),
  sendBtn: $('sendBtn'),
  newChatBtn: $('newChatBtn'),
  settingsBtn: $('settingsBtn'),
  workspaceBtn: $('workspaceBtn'),
  workspaceLabel: $('workspaceLabel'),
  autoApproveChk: $('autoApproveChk'),
  modelSelect: $('modelSelect'),
  settingsModal: $('settingsModal'),
  closeSettings: $('closeSettings'),
  profileTabs: $('profileTabs'),
  pfName: $('pfName'),
  pfType: $('pfType'),
  pfBaseUrl: $('pfBaseUrl'),
  pfApiKey: $('pfApiKey'),
  pfModel: $('pfModel'),
  pfMaxTokens: $('pfMaxTokens'),
  pfVision: $('pfVision'),
  saveProfile: $('saveProfile'),
  testProfile: $('testProfile'),
  deleteProfile: $('deleteProfile'),
  testResult: $('testResult'),
  presetSelect: $('presetSelect'),
  addProfile: $('addProfile'),
  setWorkspace: $('setWorkspace'),
  setSystemExtra: $('setSystemExtra'),
  setMaxRounds: $('setMaxRounds'),
  saveSettings: $('saveSettings'),
  composerHint: $('composerHint'),
  toast: $('toast'),
  usageInfo: $('usageInfo'),
  convSearch: $('convSearch'),
  attachBtn: $('attachBtn'),
  fileInput: $('fileInput'),
  attachList: $('attachList'),
  continueBtn: $('continueBtn'),
  setCmdBlacklist: $('setCmdBlacklist'),
  setCmdWhitelist: $('setCmdWhitelist'),
  setCompressChars: $('setCompressChars'),
  setMemory: $('setMemory'),
  saveMemory: $('saveMemory'),
  memoryStatus: $('memoryStatus'),
  setMcpConfig: $('setMcpConfig'),
  saveMcp: $('saveMcp'),
  reloadMcp: $('reloadMcp'),
  mcpStatus: $('mcpStatus'),
  loadAudit: $('loadAudit'),
  auditLog: $('auditLog'),
  exportMd: $('exportMd'),
  exportJson: $('exportJson'),
  pfPriceIn: $('pfPriceIn'),
  pfPriceOut: $('pfPriceOut'),
  setLightProfile: $('setLightProfile'),
  browserStatus: $('browserStatus'),
};

/* ------------------------------ 工具函数 ------------------------------ */

function uid(prefix) {
  return `${prefix || 'id'}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

let toastTimer = null;
function toast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add('hidden'), 2200);
}

function basename(p) {
  const parts = String(p || '').split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : p;
}

/* ------------------------------ 状态存取 ------------------------------ */

function defaultState() {
  const profiles = ['copilot', 'deepseek', 'qwen', 'kimi', 'glm', 'claude', 'gemini', 'openai'].map((key) => ({
    id: 'pf_' + key,
    name: PRESETS[key].name,
    type: PRESETS[key].type,
    baseUrl: PRESETS[key].baseUrl,
    apiKey: '',
    model: PRESETS[key].model,
    maxTokens: '',
    vision: PRESETS[key].vision !== false,
  }));
  return {
    profiles,
    activeProfileId: 'pf_deepseek',
    settings: {
      workspace: '',
      systemExtra: '',
      maxRounds: 25,
      autoApprove: false,
      compressChars: 60000,
      cmdBlacklist: '',
      cmdWhitelist: '',
      lightProfileId: '',
    },
    conversations: [],
    activeConversationId: null,
  };
}

let state = defaultState();

function loadState() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return;
    const s = JSON.parse(raw);
    if (!s || typeof s !== 'object') return;
    const base = defaultState();
    state = {
      profiles: Array.isArray(s.profiles) && s.profiles.length ? s.profiles : base.profiles,
      activeProfileId: s.activeProfileId || base.profiles[0].id,
      settings: { ...base.settings, ...(s.settings || {}) },
      conversations: Array.isArray(s.conversations) ? s.conversations : [],
      activeConversationId: s.activeConversationId || null,
    };
    // 清理中断遗留的运行状态
    for (const c of state.conversations) {
      c.running = false;
      c.aborted = false;
      for (const m of c.messages || []) {
        if (m.streaming) m.streaming = false;
        if (m.role === 'tool' && (m.status === 'awaiting' || m.status === 'running')) {
          m.status = 'error';
          m.content = '上次运行被中断，工具未执行完成。';
        }
      }
    }
    // 旧版本存档补全字段 + 旧预设模型名自动升级到新模型
    for (const p of state.profiles) {
      if (p.vision === undefined) {
        const key = Object.keys(PRESETS).find((k) => PRESETS[k].name === p.name);
        p.vision = key ? PRESETS[key].vision !== false : true;
      }
      const legacy = LEGACY_MODELS[p.model];
      if (legacy) {
        p.model = legacy.model;
        if (legacy.vision !== undefined) p.vision = legacy.vision;
        const key = Object.keys(PRESETS).find((k) => PRESETS[k].name === p.name);
        if (key) p.baseUrl = PRESETS[key].baseUrl;
      }
    }
    // 旧版本存档新增的默认预设（如 GitHub Copilot、OpenAI）自动补进配置列表
    for (const key of ['copilot', 'deepseek', 'qwen', 'kimi', 'glm', 'claude', 'gemini', 'openai']) {
      const id = 'pf_' + key;
      const exists = state.profiles.some((p) => p.id === id || p.name === PRESETS[key].name);
      if (!exists) {
        state.profiles.push({
          id,
          name: PRESETS[key].name,
          type: PRESETS[key].type,
          baseUrl: PRESETS[key].baseUrl,
          apiKey: '',
          model: PRESETS[key].model,
          maxTokens: '',
          vision: PRESETS[key].vision !== false,
        });
      }
    }
  } catch (_) {
    state = defaultState();
  }
}

function save() {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(state));
  } catch (_) {
    /* 存储空间满时忽略 */
  }
}

function activeConv() {
  return state.conversations.find((c) => c.id === state.activeConversationId) || null;
}

function activeProfile() {
  return state.profiles.find((p) => p.id === state.activeProfileId) || state.profiles[0] || null;
}

// 供 Skydive 的「决策模型」选择框复用：列出全部模型档案
function allProfiles() {
  return Array.isArray(state.profiles) ? state.profiles : [];
}

function workspace() {
  return state.settings.workspace || INFO.cwd || '.';
}

/* ------------------------------ Markdown 渲染 ------------------------------ */

function inlineMd(s) {
  return s
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

function mdToHtml(src) {
  const blocks = [];
  let text = String(src || '').replace(/\r\n/g, '\n');
  text = text.replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (m, lang, code) => {
    blocks.push(`<pre class="code"><code>${esc(code.replace(/\n$/, ''))}</code></pre>`);
    return `\n@@CB${blocks.length - 1}@@\n`;
  });
  text = esc(text);
  const lines = text.split('\n');
  let html = '';
  let para = [];
  let listType = null;

  const flushPara = () => {
    if (para.length) {
      html += `<p>${inlineMd(para.join('\n')).replace(/\n/g, '<br>')}</p>`;
      para = [];
    }
  };
  const closeList = () => {
    if (listType) {
      html += `</${listType}>`;
      listType = null;
    }
  };

  for (const line of lines) {
    const cb = line.match(/^@@CB(\d+)@@$/);
    if (cb) {
      flushPara();
      closeList();
      html += blocks[Number(cb[1])] || '';
      continue;
    }
    if (!line.trim()) {
      flushPara();
      closeList();
      continue;
    }
    const hm = line.match(/^(#{1,4})\s+(.*)$/);
    if (hm) {
      flushPara();
      closeList();
      const lv = Math.min(hm[1].length + 1, 5);
      html += `<h${lv}>${inlineMd(hm[2])}</h${lv}>`;
      continue;
    }
    const ul = line.match(/^\s*[-*•]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)、]\s+(.*)$/);
    if (ul) {
      flushPara();
      if (listType !== 'ul') {
        closeList();
        html += '<ul>';
        listType = 'ul';
      }
      html += `<li>${inlineMd(ul[1])}</li>`;
      continue;
    }
    if (ol) {
      flushPara();
      if (listType !== 'ol') {
        closeList();
        html += '<ol>';
        listType = 'ol';
      }
      html += `<li>${inlineMd(ol[1])}</li>`;
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      flushPara();
      closeList();
      html += '<hr>';
      continue;
    }
    if (line.startsWith('&gt; ')) {
      flushPara();
      closeList();
      html += `<blockquote>${inlineMd(line.slice(5))}</blockquote>`;
      continue;
    }
    closeList();
    para.push(line);
  }
  flushPara();
  closeList();
  return html.replace(/@@CB(\d+)@@/g, (m, i) => blocks[Number(i)] || '');
}

/* ------------------------------ 渲染 ------------------------------ */

function renderConvList() {
  const kw = CONV_FILTER.trim().toLowerCase();
  const items = state.conversations
    .slice()
    .filter((c) => !kw || String(c.title || '新对话').toLowerCase().includes(kw))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .map((c) => {
      const active = c.id === state.activeConversationId ? ' active' : '';
      const dot = c.running ? '<span class="c-dot"></span>' : '';
      return `<div class="conv-item${active}" data-id="${c.id}">
        <span class="c-title">${esc(c.title || '新对话')}</span>${dot}
        <button class="c-del" data-del="${c.id}" title="删除对话">✕</button>
      </div>`;
    })
    .join('');
  el.convList.innerHTML = items || '<div class="conv-empty">还没有对话，点击上方「新建对话」开始</div>';
}

function renderTopbar() {
  const conv = activeConv();
  el.convTitle.textContent = conv ? conv.title || '新对话' : '新对话';

  const profiles = state.profiles;
  el.modelSelect.innerHTML = profiles
    .map((p) => {
      const noKey = !p.apiKey ? '（未填 Key）' : '';
      return `<option value="${p.id}" ${p.id === state.activeProfileId ? 'selected' : ''}>${esc(p.name)} · ${esc(p.model || '未设置模型')}${noKey}</option>`;
    })
    .join('');
  const p = activeProfile();
  el.modelSelect.classList.toggle('warn', Boolean(p && !p.apiKey));

  el.workspaceLabel.textContent = basename(workspace()) || workspace();
  el.workspaceBtn.title = '工作目录：' + workspace() + '（点击修改）';
  el.autoApproveChk.checked = Boolean(state.settings.autoApprove);
  if (conv && conv.usage && conv.usage.calls) {
    const cost = Number(conv.usage.cost) > 0 ? ` · 约 ¥${conv.usage.cost < 0.01 ? conv.usage.cost.toFixed(4) : conv.usage.cost.toFixed(2)}` : '';
    el.usageInfo.textContent = `用量${conv.usage.estimated ? '(估)' : ''}：入 ${formatTokens(conv.usage.input)} / 出 ${formatTokens(conv.usage.output)} tokens${cost}`;
  } else {
    el.usageInfo.textContent = '';
  }
}

function toolSummary(t) {
  const a = t.args || {};
  switch (t.name) {
    case 'run_command':
      return '$ ' + (a.command || '');
    case 'read_file':
    case 'write_file':
    case 'edit_file':
      return a.path || '';
    case 'list_dir':
      return (a.path || '.') + (a.recursive ? '  （递归）' : '');
    case 'web_fetch':
      return a.url || '';
    case 'web_search':
      return a.query || '';
    case 'screenshot':
      return a.width && a.height ? `截取区域 (${a.x || 0}, ${a.y || 0}) ${a.width}x${a.height}` : '截取当前屏幕';
    case 'mouse_drag':
      return `(${a.from_x}, ${a.from_y}) → (${a.to_x}, ${a.to_y})`;
    case 'update_todos':
      return `${(a.todos || []).length} 项任务`;
    case 'undo_file':
    case 'list_backups':
      return a.path || '全部文件';
    case 'open_url':
      return a.url || '';
    case 'browser_open':
      return a.url || '';
    case 'browser_click':
    case 'browser_type':
      return a.selector || '';
    case 'browser_close':
    case 'browser_screenshot':
      return '';
    case 'ocr_image':
    case 'read_document':
    case 'create_document':
      return a.path || '';
    case 'spawn_subagents':
      return `${(a.tasks || []).length} 个并行子任务`;
    case 'mouse_click':
      return `${a.button || 'left'}${a.count > 1 ? ' ×' + a.count : ''} @ (${a.x}, ${a.y})`;
    case 'type_text':
      return String(a.text || '').replace(/\s+/g, ' ').slice(0, 60);
    case 'key_press':
      return a.keys || '';
    case 'scroll':
      return `${a.direction || 'down'} ×${a.amount || 3}`;
    case 'wait':
      return `${a.ms || 1000} ms`;
    default:
      return JSON.stringify(a).slice(0, 100);
  }
}

function toolCardHtml(t) {
  const s = t.status || 'done';
  const icon = TOOL_ICONS[t.name] || '🔧';
  let tip = '即将修改本地文件，请确认是否允许：';
  if (t.name === 'run_command') tip = '即将在本机执行终端命令，请确认是否允许：';
  else if (SCREEN_TOOLS.includes(t.name)) tip = '即将操作你的屏幕（鼠标 / 键盘），请确认是否允许：';
  else if (String(t.name).startsWith('mcp__')) tip = '即将调用 MCP 外部工具，请确认是否允许：';
  else if (String(t.name).startsWith('browser_')) tip = '即将自动操作浏览器，请确认是否允许：';
  let html = `<div class="tool-card ${s}" data-tool-id="${t.id}">`;
  html += `<div class="tool-head"><span class="tool-icon">${icon}</span><span class="tool-name">${esc(t.name)}</span><span class="tool-summary" title="${esc(toolSummary(t))}">${esc(toolSummary(t))}</span><span class="badge ${s}">${STATUS_TEXT[s] || s}</span></div>`;
  html += `<div class="tool-body">`;
  html += `<details><summary>参数</summary><pre>${esc(JSON.stringify(t.args || {}, null, 2))}</pre></details>`;
  if (s === 'awaiting') {
    html += `<div class="approval-bar"><span class="tip">${tip}</span><button class="btn ok" data-action="approve" data-id="${t.id}">允许执行</button><button class="btn" data-action="allow-session" data-id="${t.id}" title="本对话里再遇到 ${esc(t.name)} 不再询问">本会话总是允许 ${esc(t.name)}</button><button class="btn danger-ghost" data-action="deny" data-id="${t.id}">拒绝</button></div>`;
  }
  if (s === 'running') {
    html += `<div class="typing"><span class="dots"><i></i><i></i><i></i></span>工具执行中…</div>`;
  }
  if (Array.isArray(t.images) && t.images.length) {
    for (const img of t.images) {
      html += `<div class="tool-shot"><img src="data:${esc(img.mime)};base64,${img.data}" alt="屏幕截图" title="点击在新标签页查看大图" onclick="window.open(this.src, '_blank')" /></div>`;
    }
  }
  if (t.content) {
    const open = s === 'error' || s === 'denied' ? ' open' : '';
    const title = s === 'done' ? '执行结果' : '返回内容';
    html += `<details${open}><summary>${title}</summary><pre class="${s === 'error' ? 'err' : ''}">${esc(t.content)}</pre></details>`;
  }
  html += `</div></div>`;
  return html;
}

function welcomeHtml() {
  const p = activeProfile();
  const modelName = p ? `${p.name} · ${p.model}` : '未配置模型';
  const suggests = [
    { title: '看看我的屏幕', desc: '截屏并看懂当前界面（需支持图片输入的模型）', prompt: '请截取当前屏幕，告诉我屏幕上正在显示什么，有哪些窗口，然后总结一下我现在的状态。' },
    { title: '看看工作目录', desc: '列目录、读配置文件，总结项目结构', prompt: '请查看当前工作目录里有哪些文件，并总结一下这个项目的结构。' },
    { title: '写个小脚本并运行', desc: '让 Agent 自己写代码、跑命令、看结果', prompt: '用 Python 写一个统计当前工作目录里每个子目录总大小的脚本，保存到 scripts/dir_size.py，然后运行它并把结果告诉我。' },
    { title: '查资料并整理', desc: '先联网搜索，再给出带来源的总结', prompt: '请联网搜索一下最近 AI Agent 领域的重要进展，用要点整理给我，并附上来源链接。' },
  ];
  return `<div class="welcome">
    <div class="welcome-logo"><img src="/icon-192.png" alt="Astra 工作台" /></div>
    <h1>你好，我是 Astra 工作台</h1>
    <p>当前模型：${esc(modelName)} ｜ 工作目录：${esc(workspace())}</p>
    <div class="suggest-grid">
      ${suggests.map((sg) => `<div class="suggest" data-prompt="${esc(sg.prompt)}"><b>${esc(sg.title)}</b><span>${esc(sg.desc)}</span></div>`).join('')}
    </div>
  </div>`;
}

function todoPanelHtml(todos) {
  const items = todos
    .map((t) => {
      const st = t.status === 'completed' ? 'completed' : t.status === 'in_progress' ? 'in_progress' : 'pending';
      const tick = st === 'completed' ? '✓' : st === 'in_progress' ? '◐' : '○';
      return `<li class="${st}"><span class="tick">${tick}</span><span>${esc(t.content || '')}</span></li>`;
    })
    .join('');
  return `<div class="todo-panel"><h4>📝 任务清单</h4><ul>${items}</ul></div>`;
}

function renderChat() {
  const conv = activeConv();
  if (!conv) {
    el.chat.innerHTML = `<div class="chat-inner">${welcomeHtml()}</div>`;
    return;
  }
  let html = '<div class="chat-inner">';
  if (Array.isArray(conv.todos) && conv.todos.length) html += todoPanelHtml(conv.todos);
  if (!conv.messages.length) {
    html += welcomeHtml();
  } else {
    for (const m of conv.messages) {
      if (m.role === 'user') {
        let inner = '';
        if (Array.isArray(m.images) && m.images.length) {
          inner += '<div class="user-imgs">' + m.images.map((img) => `<img src="data:${esc(img.mime)};base64,${img.data}" alt="附件图片" />`).join('') + '</div>';
        }
        html += `<div class="msg user"><div class="bubble">${inner}${esc(m.content)}</div></div>`;
      } else if (m.role === 'assistant') {
        if (!m.content && m.streaming) continue;
        const cls = `${m.error ? ' error' : ''}${m.streaming ? ' streaming' : ''}`;
        html += `<div class="msg assistant${cls}"><div class="avatar"><img src="/icon-192.png" alt="" /></div><div class="body"><div class="bubble${
          m.streaming ? ' streaming' : ''
        }">${m.error ? esc(m.content) : mdToHtml(m.content)}</div></div></div>`;
      } else if (m.role === 'tool') {
        html += `<div class="msg"><div style="width:30px;flex-shrink:0"></div><div class="body" style="width:100%">${toolCardHtml(m)}</div></div>`;
      }
    }
    if (conv.running) {
      const awaiting = conv.messages.some((m) => m.role === 'tool' && m.status === 'awaiting');
      const lastMsg = conv.messages[conv.messages.length - 1];
      const liveStreaming = Boolean(lastMsg && lastMsg.role === 'assistant' && lastMsg.streaming && lastMsg.content);
      if (!awaiting && !liveStreaming) {
        html += `<div class="msg assistant"><div class="avatar"><img src="/icon-192.png" alt="" /></div><div class="body"><div class="typing"><span class="dots"><i></i><i></i><i></i></span>${esc(conv.phase || '思考中…')}</div></div></div>`;
      }
    }
  }
  html += '</div>';
  el.chat.innerHTML = html;
  el.chat.scrollTop = el.chat.scrollHeight;
  const aw = el.chat.querySelector('.tool-card.awaiting');
  if (aw) aw.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function renderAll() {
  renderConvList();
  renderTopbar();
  renderChat();
  updateComposer();
}

function updateComposer() {
  const conv = activeConv();
  const running = Boolean(conv && conv.running);
  el.sendBtn.textContent = running ? '停止' : '发送';
  el.sendBtn.classList.toggle('stop', running);
  if (el.continueBtn) {
    const showContinue = Boolean(conv && conv.paused && !running && conv.messages && conv.messages.length);
    el.continueBtn.classList.toggle('hidden', !showContinue);
  }
  const p = activeProfile();
  if (p && !p.apiKey) {
    el.composerHint.textContent = `提示：当前模型「${p.name}」还没有填写 API Key，点左下角「模型与设置」配置后即可开始。`;
  } else {
    el.composerHint.textContent = '模型会调用本机工具完成任务；写文件、执行命令和操作屏幕前会先征求你的同意。';
  }
}

/* ------------------------------ 会话管理 ------------------------------ */

function newConversation() {
  const conv = { id: uid('conv'), title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [], running: false };
  state.conversations.unshift(conv);
  state.activeConversationId = conv.id;
  save();
  renderAll();
  el.input.focus();
}

function selectConversation(id) {
  if (state.activeConversationId === id) return;
  state.activeConversationId = id;
  save();
  renderAll();
}

function deleteConversation(id) {
  const conv = state.conversations.find((c) => c.id === id);
  if (!conv) return;
  if (conv.running && !window.confirm('该对话正在运行中，确定删除吗？')) return;
  if (!window.confirm(`确定删除对话「${conv.title || '新对话'}」吗？`)) return;
  if (conv.running) {
    conv.aborted = true;
    if (APPROVAL && APPROVAL.convId === id) {
      APPROVAL.resolve(false);
      APPROVAL = null;
    }
  }
  state.conversations = state.conversations.filter((c) => c.id !== id);
  if (state.activeConversationId === id) {
    state.activeConversationId = state.conversations[0] ? state.conversations[0].id : null;
  }
  save();
  renderAll();
}

/* ------------------------------ 构建请求 ------------------------------ */

function buildSystemPrompt() {
  const extra = (state.settings.systemExtra || '').trim();
  const mem = (PROJECT_MEMORY || '').trim();
  return (
    BASE_SYSTEM_PROMPT +
    `\n\n[环境信息]\n操作系统：${INFO.osName}\n默认工作目录：${workspace()}\n当前时间：${new Date().toLocaleString('zh-CN')}` +
    (mem ? `\n\n[项目记忆 AGENTS.md]\n${mem.slice(0, 12000)}` : '') +
    (extra ? `\n\n[用户补充指令]\n${extra}` : '')
  );
}

function buildApiMessages(conv) {
  const messages = conv.messages || [];
  const start = conv.summary ? Math.min(conv.summaryUpTo || 0, messages.length) : 0;
  const out = [];
  if (conv.summary) out.push({ role: 'user', content: '以下是本对话较早部分的摘要，供你继续任务时参考：\n' + conv.summary });
  for (const m of messages.slice(start)) {
    if (m.role === 'user') {
      const u = { role: 'user', content: m.content || '' };
      if (Array.isArray(m.images) && m.images.length) u.images = m.images;
      out.push(u);
    } else if (m.role === 'assistant') {
      if (m.error) continue;
      if (!m.content && !(m.toolCalls && m.toolCalls.length)) continue;
      out.push({ role: 'assistant', content: m.content || '', toolCalls: m.toolCalls || [] });
    } else if (m.role === 'tool') {
      if (m.status === 'awaiting' || m.status === 'running') continue;
      const t = { role: 'tool', toolCallId: m.toolCallId, name: m.name, content: m.content || '' };
      if (Array.isArray(m.images) && m.images.length) t.images = m.images;
      out.push(t);
    }
  }
  return out;
}

/* ------------------------------ 审批与执行 ------------------------------ */

function waitApproval(toolMsg, conv) {
  if (state.settings.autoApprove) return Promise.resolve('once');
  return new Promise((resolve) => {
    APPROVAL = { id: toolMsg.id, convId: conv.id, resolve };
  });
}

function resolveApproval(value) {
  if (!APPROVAL) return;
  const fn = APPROVAL.resolve;
  APPROVAL = null;
  fn(value);
}

async function postJson(url, body, signal) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    data = null;
  }
  if (!res.ok) {
    throw new Error((data && data.error) || `HTTP ${res.status}`);
  }
  return data || {};
}

/**
 * 调用流式接口 /api/llm/stream。
 * onText(delta) 在收到每个文本片段时触发；返回 { text, toolCalls }。
 */
async function streamChat(payload, onText, signal) {
  const res = await fetch('/api/llm/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) {
    let msg = '';
    try {
      const j = await res.json();
      msg = j.error || '';
    } catch (_) {
      /* ignore */
    }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('text/event-stream')) {
    const data = await res.json();
    if (data.text && onText) onText(data.text);
    return data;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let final = null;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const rawLine of chunk.split('\n')) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payloadStr = line.slice(5).trim();
          if (!payloadStr || payloadStr === '[DONE]') continue;
          let ev;
          try {
            ev = JSON.parse(payloadStr);
          } catch (_) {
            continue;
          }
          if (ev.type === 'text') {
            if (ev.delta && onText) onText(ev.delta);
          } else if (ev.type === 'done') {
            final = ev;
          } else if (ev.type === 'error') {
            throw new Error(ev.error || '模型返回错误');
          }
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch (_) {
      /* ignore */
    }
  }
  if (!final) throw new Error('流式响应意外中断，未收到完整结果');
  return { text: final.text || '', toolCalls: final.toolCalls || [], usage: final.usage || null, stopReason: final.stopReason || null };
}

/* ------------------------------ 项目记忆 / 附件 / 用量 / 上下文压缩 ------------------------------ */

async function loadMemory() {
  try {
    const res = await fetch('/api/memory?workspace=' + encodeURIComponent(workspace()));
    const data = await res.json();
    PROJECT_MEMORY = data && data.content ? String(data.content) : '';
  } catch (_) {
    /* 忽略：没有记忆文件不影响对话 */
  }
}

function renderAttachList() {
  if (!el.attachList) return;
  if (!PENDING_ATTACHMENTS.length) {
    el.attachList.innerHTML = '';
    return;
  }
  el.attachList.innerHTML = PENDING_ATTACHMENTS.map((a, i) => {
    const thumb = a.kind === 'image' ? `<img src="data:${esc(a.mime)};base64,${a.data}" alt="" />` : '📄';
    return `<span class="attach-chip">${thumb}<span title="${esc(a.name)}">${esc(a.name)}</span><button data-att-remove="${i}" title="移除">✕</button></span>`;
  }).join('');
}

async function addAttachments(fileList) {
  const files = Array.from(fileList || []);
  for (const f of files) {
    if (PENDING_ATTACHMENTS.length >= 6) {
      toast('一次最多添加 6 个附件');
      break;
    }
    if (f.type.startsWith('image/')) {
      if (f.size > 5 * 1024 * 1024) {
        toast(`图片 ${f.name} 超过 5MB，已跳过`);
        continue;
      }
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result || ''));
        fr.onerror = () => reject(new Error('读取图片失败'));
        fr.readAsDataURL(f);
      }).catch(() => '');
      const m = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
      if (!m) {
        toast(`读取图片 ${f.name} 失败`);
        continue;
      }
      PENDING_ATTACHMENTS.push({ kind: 'image', name: f.name, mime: m[1], data: m[2] });
    } else if (/.(txt|md|markdown|json|csv|tsv|log|ya?ml|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|java|kt|go|rs|c|cc|cpp|h|hpp|cs|sh|bat|cmd|ps1|sql|ini|conf|toml)$/i.test(f.name)) {
      if (f.size > 512 * 1024) {
        toast(`文本文件 ${f.name} 超过 512KB，已跳过`);
        continue;
      }
      const text = await new Promise((resolve) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result || ''));
        fr.onerror = () => resolve('');
        fr.readAsText(f);
      });
      PENDING_ATTACHMENTS.push({ kind: 'text', name: f.name, text: text.slice(0, 60000) });
    } else {
      toast(`暂不支持附件类型：${f.name}（支持图片和常见文本/代码文件）`);
    }
  }
  renderAttachList();
}

function parseRuleLines(str) {
  return String(str || '')
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const input = Number(u.input_tokens ?? u.prompt_tokens ?? u.promptTokenCount ?? u.input ?? 0) || 0;
  const output = Number(u.output_tokens ?? u.completion_tokens ?? u.candidatesTokenCount ?? u.output ?? 0) || 0;
  if (!input && !output) return null;
  return { input, output };
}

function addUsage(conv, usage, apiMessages, outText, prof) {
  let u = normalizeUsage(usage);
  let estimated = false;
  if (!u) {
    let chars = String(outText || '').length;
    for (const m of apiMessages || []) {
      if (typeof m.content === 'string') chars += m.content.length;
      if (m.toolCalls) chars += JSON.stringify(m.toolCalls).length;
      if (m.args) chars += JSON.stringify(m.args).length;
    }
    u = { input: Math.round(chars / 4), output: Math.round(String(outText || '').length / 4) };
    estimated = true;
  }
  if (!conv.usage) conv.usage = { input: 0, output: 0, calls: 0, estimated: false, cost: 0 };
  conv.usage.input += u.input;
  conv.usage.output += u.output;
  conv.usage.calls += 1;
  if (estimated) conv.usage.estimated = true;
  const pin = Number(prof && prof.priceIn) || 0;
  const pout = Number(prof && prof.priceOut) || 0;
  if (pin || pout) conv.usage.cost = (Number(conv.usage.cost) || 0) + (u.input / 1e6) * pin + (u.output / 1e6) * pout;
}

function formatTokens(n) {
  const x = Number(n) || 0;
  if (x >= 1000000) return (x / 1000000).toFixed(2) + 'M';
  if (x >= 1000) return (x / 1000).toFixed(1) + 'k';
  return String(x);
}

function transcriptForSummary(messages) {
  return messages
    .map((m) => {
      if (m.role === 'user') return '用户：' + String(m.content || '').slice(0, 2000);
      if (m.role === 'assistant') {
        let t = '助手：' + String(m.content || '').slice(0, 1500);
        if (Array.isArray(m.toolCalls) && m.toolCalls.length) {
          t += ' [调用工具：' + m.toolCalls.map((x) => x.name).join(', ') + ']';
        }
        return t;
      }
      if (m.role === 'tool') return '工具 ' + m.name + ' 结果：' + String(m.content || '').slice(0, 500);
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** 上下文过长时，把较早的对话压缩成摘要，避免超出模型窗口 */
async function maybeCompressContext(conv, profile) {
  const threshold = Math.max(8000, Number(state.settings.compressChars) || 60000);
  const start = conv.summary ? conv.summaryUpTo || 0 : 0;
  const all = conv.messages || [];
  if (all.length - start < 10) return false;
  let chars = 0;
  for (const m of all.slice(start)) chars += String(m.content || '').length;
  if (chars < threshold) return false;
  const cut = all.length - 6;
  if (cut <= start) return false;
  const old = all.slice(start, cut);
  const transcript = transcriptForSummary(old);
  if (!transcript) return false;
  conv.phase = '正在压缩较早的上下文…';
  if (conv.id === state.activeConversationId) renderChat();
  try {
    const data = await postJson('/api/llm', {
      provider: profile,
      system:
        '你是对话摘要助手。请把下面的对话压缩成简洁的中文要点，保留：用户目标、已完成的关键操作与结果（文件路径、命令结论）、未完成事项和重要约束。不要遗漏未完成的步骤，不要编造，控制在 800 字以内。',
      messages: [{ role: 'user', content: transcript.slice(0, 60000) }],
      tools: [],
    });
    const summary = String(data.text || '').trim();
    if (!summary) return false;
    conv.summary = conv.summary ? conv.summary + '\n\n' + summary : summary;
    conv.summaryUpTo = cut;
    save();
    return true;
  } catch (_) {
    return false;
  }
}

/* ------------------------------ 轻量模型路由 / 并行子 Agent ------------------------------ */

const SIMPLE_TASK_RE = /代码|文件|命令|终端|运行|执行|打开|截图|屏幕|点击|拖拽|搜索|网页|联网|修复|创建|生成|保存|读取|写入|写个|脚本|项目|目录|分析|总结|对比|检查|安装|配置|表格|文档|排查|debug|code|file|run|open|search|fix|build|install/i;

function isSimpleRequest(conv) {
  const userMsgs = (conv.messages || []).filter((m) => m.role === 'user');
  if (userMsgs.length !== 1) return false;
  const last = conv.messages[conv.messages.length - 1];
  if (!last || last.role !== 'user') return false;
  if (Array.isArray(last.images) && last.images.length) return false;
  const text = String(last.content || '').trim();
  if (!text || text.length > 60) return false;
  if (SIMPLE_TASK_RE.test(text)) return false;
  return true;
}

function pickTurnProfile(conv) {
  const main = activeProfile();
  const lightId = state.settings.lightProfileId;
  if (!lightId || !main) return main;
  const light = state.profiles.find((p) => p.id === lightId);
  if (!light || light.id === main.id) return main;
  if (!(light.apiKey || /^https?:\/\/(localhost|127\.0\.0\.1)/.test(light.baseUrl || ''))) return main;
  if (!isSimpleRequest(conv)) return main;
  return light;
}

const SUBAGENT_READONLY = ['read_file', 'list_dir', 'web_fetch', 'web_search', 'read_document'];

async function runSubagents(args, profile) {
  const tasks = (Array.isArray(args && args.tasks) ? args.tasks : []).slice(0, 4).filter((t) => t && t.prompt);
  if (!tasks.length) return { error: 'tasks 不能为空，请提供 1-4 个子任务' };
  if (!profile) return { error: '没有可用模型' };
  const subDefs = TOOLS.filter((t) => SUBAGENT_READONLY.includes(t.name)).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
  const ws = workspace();
  const runOne = async (task, idx) => {
    const title = String(task.title || '子任务' + (idx + 1));
    const system =
      '你是一个只读子 Agent，负责独立调研用户交给你的子问题。你只能使用只读工具（读取文件、列目录、抓取网页、搜索、读取文档），不能修改本机或执行命令。请先收集足够信息，再用简洁的中文给出结论（400 字以内），保留关键文件路径或来源。';
    const messages = [{ role: 'user', content: String(task.prompt) }];
    try {
      for (let round = 0; round < 4; round++) {
        const data = await postJson('/api/llm', { provider: profile, system, messages, tools: subDefs });
        const tcs = Array.isArray(data.toolCalls) ? data.toolCalls : [];
        if (!tcs.length) return { title, text: String(data.text || '').trim() || '（没有返回内容）' };
        messages.push({ role: 'assistant', content: data.text || '', toolCalls: tcs });
        for (const tc of tcs) {
          if (!SUBAGENT_READONLY.includes(tc.name)) {
            messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content: '子 Agent 只能使用只读工具，已拒绝。' });
            continue;
          }
          let content = '';
          try {
            const r = await postJson('/api/tool', { name: tc.name, args: tc.arguments || {}, workspace: ws });
            content = r.error ? '工具错误：' + r.error : String(r.result == null ? '' : r.result).slice(0, 4000);
          } catch (err) {
            content = '工具请求失败：' + err.message;
          }
          messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content });
        }
      }
      return { title, text: '（子任务超过最大轮数，未完成）' };
    } catch (err) {
      return { title, text: '（子任务失败：' + (err.message || err) + '）' };
    }
  };
  const results = await Promise.all(tasks.map((t, i) => runOne(t, i)));
  return { result: results.map((r, i) => `### 子任务 ${i + 1}：${r.title}\n${r.text}`).join('\n\n') };
}

/* ------------------------------ Agent 主循环 ------------------------------ */

async function runAgent(conv) {
  const profile = pickTurnProfile(conv);
  const maxRounds = Math.max(1, Number(state.settings.maxRounds) || 25);
  const ws = workspace();
  await loadMemory();
  try {
    for (let round = 0; round < maxRounds; round++) {
      if (conv.aborted) break;
      conv.phase = round === 0 ? '正在思考…' : `第 ${round + 1} 轮 · 正在思考…`;
      if (conv.id === state.activeConversationId) renderChat();
      try {
        await maybeCompressContext(conv, profile);
      } catch (_) {
        /* 压缩失败不阻塞主流程 */
      }
      const toolDefs = TOOLS.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));

      // 先占一条「正在流式输出」的助手消息，文本会边到边显示
      const assistantMsg = { id: uid('m'), role: 'assistant', content: '', streaming: true };
      conv.messages.push(assistantMsg);
      if (conv.id === state.activeConversationId) renderChat();

      // 主模型失败时，自动按顺序尝试其他已配置 Key（或本地接口）的模型
      const candidates = [profile];
      for (const p of state.profiles) {
        if (candidates.length >= 3) break;
        if (!p || !profile || p.id === profile.id) continue;
        if (p.apiKey || /^https?:\/\/(localhost|127\.0\.0\.1)/.test(p.baseUrl || '')) candidates.push(p);
      }

      let data = null;
      let acc = '';
      let lastErr = null;
      let aborted = false;
      for (let ci = 0; ci < candidates.length; ci++) {
        const cand = candidates[ci];
        if (ci > 0) {
          acc = '';
          assistantMsg.content = '';
          if (conv.id === state.activeConversationId) renderChat();
          toast(`主模型调用失败，已自动切换「${cand.name}」重试`);
        }
        const controller = new AbortController();
        CURRENT_ABORT = controller;
        let lastPaint = 0;
        const onText = (delta) => {
          acc += delta;
          assistantMsg.content = acc;
          const now = Date.now();
          if (now - lastPaint > 40) {
            lastPaint = now;
            if (conv.id === state.activeConversationId) renderChat();
          }
        };
        try {
          const apiMsgs = buildApiMessages(conv);
          data = await streamChat(
            {
              provider: cand,
              system: buildSystemPrompt(),
              messages: apiMsgs,
              tools: toolDefs,
            },
            onText,
            controller.signal
          );
          addUsage(conv, data.usage, apiMsgs, data.text || acc, cand);
          assistantMsg.providerName = `${cand.name} · ${cand.model || ''}`;
          assistantMsg.fallback = ci > 0;
          lastErr = null;
          CURRENT_ABORT = null;
          break;
        } catch (err) {
          CURRENT_ABORT = null;
          if (conv.aborted || (err && err.name === 'AbortError')) {
            aborted = true;
            break;
          }
          lastErr = err;
        }
      }

      if (aborted) {
        assistantMsg.streaming = false;
        assistantMsg.content = acc ? acc + '\n\n⏹ 已停止生成。' : '⏹ 已停止生成。';
        conv.paused = true;
        conv.updatedAt = Date.now();
        save();
        if (conv.id === state.activeConversationId) renderChat();
        break;
      }
      if (!data) {
        assistantMsg.streaming = false;
        assistantMsg.error = true;
        const err = lastErr || new Error('未知错误');
        assistantMsg.content = (acc ? acc + '\n\n' : '') + '⚠️ 请求失败：' + (err.message || err);
        conv.paused = true;
        conv.updatedAt = Date.now();
        save();
        if (conv.id === state.activeConversationId) renderChat();
        break;
      }

      assistantMsg.streaming = false;
      assistantMsg.content = data.text || acc || '';
      const toolCalls = Array.isArray(data.toolCalls) ? data.toolCalls : [];
      if (toolCalls.length) {
        assistantMsg.toolCalls = toolCalls;
      } else if (!assistantMsg.content) {
        assistantMsg.content = '（模型没有返回内容）';
      }
      conv.updatedAt = Date.now();
      save();
      if (conv.id === state.activeConversationId) renderChat();
      if (!toolCalls.length) break;

      for (const tc of toolCalls) {
        if (conv.aborted) break;
        const args = tc.arguments || {};
        const risky = Boolean(TOOL_RISKY[tc.name]);
        const allowedTools = Array.isArray(conv.allowedTools) ? conv.allowedTools : [];
        const cmdStr = tc.name === 'run_command' && args.command ? String(args.command) : '';
        const blocked = Boolean(cmdStr) && parseRuleLines(state.settings.cmdBlacklist).some((p) => cmdStr.includes(p));
        const autoAllowed = Boolean(cmdStr) && parseRuleLines(state.settings.cmdWhitelist).some((p) => cmdStr.trim().startsWith(p));
        const needApproval =
          risky && !state.settings.autoApprove && !allowedTools.includes(tc.name) && !autoAllowed && !blocked;
        const toolMsg = {
          id: uid('t'),
          role: 'tool',
          toolCallId: tc.id,
          name: tc.name,
          args,
          content: '',
          status: needApproval ? 'awaiting' : blocked ? 'denied' : 'running',
        };
        if (blocked) {
          toolMsg.content = '该命令命中设置中的命令黑名单，已禁止执行。请换一种安全的方式，或先向用户说明原因。';
        }
        conv.messages.push(toolMsg);
        conv.updatedAt = Date.now();
        save();
        if (conv.id === state.activeConversationId) renderChat();
        if (blocked) continue;

        let decision = true;
        if (needApproval) {
          decision = await waitApproval(toolMsg, conv);
          if (conv.aborted) {
            toolMsg.status = 'error';
            toolMsg.content = '用户已停止任务，工具未执行。';
            save();
            if (conv.id === state.activeConversationId) renderChat();
            break;
          }
          if (decision === 'session' || decision === 'approve-session') {
            if (!Array.isArray(conv.allowedTools)) conv.allowedTools = [];
            if (!conv.allowedTools.includes(tc.name)) conv.allowedTools.push(tc.name);
            decision = true;
          }
        }
        if (decision === false || decision === 'deny' || !decision) {
          toolMsg.status = 'denied';
          toolMsg.content = '用户拒绝执行该工具调用。请尊重用户的决定，换一种方式或先向用户说明你的计划。';
          save();
          if (conv.id === state.activeConversationId) renderChat();
          continue;
        }

        toolMsg.status = 'running';
        conv.phase = `执行工具 ${toolMsg.name}…`;
        save();
        if (conv.id === state.activeConversationId) renderChat();

        try {
          const r =
            toolMsg.name === 'spawn_subagents'
              ? await runSubagents(toolMsg.args, activeProfile())
              : await postJson('/api/tool', { name: toolMsg.name, args: toolMsg.args, workspace: ws });
          if (r.error) {
            toolMsg.status = 'error';
            toolMsg.content = '工具返回错误：' + r.error;
          } else {
            toolMsg.status = 'done';
            toolMsg.content = r.result == null ? '' : String(r.result);
            if (Array.isArray(r.images) && r.images.length) toolMsg.images = r.images;
            if (toolMsg.name === 'update_todos' && Array.isArray(r.todos)) conv.todos = r.todos;
          }
        } catch (err) {
          toolMsg.status = 'error';
          toolMsg.content = '工具请求失败：' + err.message;
        }
        conv.updatedAt = Date.now();
        save();
        if (conv.id === state.activeConversationId) renderChat();
      }

      if (conv.aborted) break;
    }
    // 达到最大轮数仍有待办
    const last = conv.messages[conv.messages.length - 1];
    if (!conv.aborted && last && last.role === 'assistant' && last.toolCalls && last.toolCalls.length) {
      conv.messages.push({
        id: uid('m'),
        role: 'assistant',
        content: `⚠️ 已达到单次任务最大工具轮数（${maxRounds} 轮），任务自动暂停。可以点「继续上次任务」或发消息让它接着做，或到设置里调大轮数。`,
      });
      conv.paused = true;
    }
  } catch (err) {
    conv.paused = true;
    conv.messages.push({ id: uid('m'), role: 'assistant', content: '⚠️ 请求失败：' + (err.message || err), error: true });
  } finally {
    conv.running = false;
    conv.aborted = false;
    conv.phase = '';
    for (const m of conv.messages) {
      if (m.streaming) m.streaming = false;
    }
    APPROVAL = null;
    save();
    if (conv.id === state.activeConversationId) renderAll();
    else renderConvList();
  }
}

function sendMessage() {
  const text = el.input.value.trim();
  const atts = PENDING_ATTACHMENTS.slice();
  if (!text && !atts.length) return;
  let conv = activeConv();
  if (conv && conv.running) {
    toast('当前任务还在运行中，请先等待或点击停止');
    return;
  }
  if (!conv) {
    conv = { id: uid('conv'), title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [], running: false };
    state.conversations.unshift(conv);
    state.activeConversationId = conv.id;
  }
  const profile = activeProfile();
  if (!profile) {
    toast('请先在「模型与设置」里配置一个模型');
    return;
  }

  el.input.value = '';
  autoResizeInput();

  let content = text;
  const images = [];
  const attachNames = [];
  for (const a of atts) {
    attachNames.push(a.name);
    if (a.kind === 'image') images.push({ mime: a.mime, data: a.data });
    else content += `\n\n[附件 ${a.name}]\n${a.text}`;
  }
  const userMsg = { id: uid('m'), role: 'user', content, attachNames };
  if (images.length) userMsg.images = images;
  conv.messages.push(userMsg);
  PENDING_ATTACHMENTS = [];
  renderAttachList();

  if (!conv.title || conv.title === '新对话') {
    const t = (text || attachNames[0] || '新对话').replace(/\s+/g, ' ');
    conv.title = t.slice(0, 24) + (t.length > 24 ? '…' : '');
  }
  conv.updatedAt = Date.now();
  conv.running = true;
  conv.aborted = false;
  conv.paused = false;
  save();
  renderAll();
  runAgent(conv);
}

function stopCurrent() {
  const conv = activeConv();
  if (!conv || !conv.running) return;
  conv.aborted = true;
  if (CURRENT_ABORT) {
    try {
      CURRENT_ABORT.abort();
    } catch (_) {
      /* ignore */
    }
  }
  if (APPROVAL && APPROVAL.convId === conv.id) {
    resolveApproval(false);
  }
  toast('已紧急停止');
}

function continueTask() {
  const conv = activeConv();
  if (!conv || conv.running) return;
  conv.paused = false;
  conv.running = true;
  conv.aborted = false;
  save();
  renderAll();
  runAgent(conv);
}

/* ------------------------------ 设置弹窗 ------------------------------ */

function renderProfileTabs() {
  el.profileTabs.innerHTML = state.profiles
    .map((p) => {
      const active = p.id === EDITING_PROFILE_ID ? ' active' : '';
      const noKey = !p.apiKey ? '<span class="no-key">●</span>' : '';
      return `<button class="pf-tab${active}" data-pf="${p.id}">${esc(p.name)}${noKey}</button>`;
    })
    .join('');
}

function loadProfileForm(p) {
  if (!p) return;
  el.pfName.value = p.name || '';
  el.pfType.value = p.type || 'openai';
  el.pfBaseUrl.value = p.baseUrl || '';
  el.pfApiKey.value = p.apiKey || '';
  el.pfModel.value = p.model || '';
  el.pfMaxTokens.value = p.maxTokens || '';
  el.pfPriceIn.value = p.priceIn != null && p.priceIn !== '' ? p.priceIn : '';
  el.pfPriceOut.value = p.priceOut != null && p.priceOut !== '' ? p.priceOut : '';
  el.pfVision.checked = p.vision !== false;
  el.testResult.textContent = '';
  el.testResult.className = 'test-result';
}

function formToProfile() {
  return {
    name: el.pfName.value.trim() || '未命名模型',
    type: el.pfType.value,
    baseUrl: el.pfBaseUrl.value.trim(),
    apiKey: el.pfApiKey.value.trim(),
    model: el.pfModel.value.trim(),
    maxTokens: el.pfMaxTokens.value.trim(),
    priceIn: Math.max(0, Number(el.pfPriceIn.value) || 0),
    priceOut: Math.max(0, Number(el.pfPriceOut.value) || 0),
    vision: el.pfVision.checked,
  };
}

function renderMcpStatus(list) {
  if (!el.mcpStatus) return;
  if (!list || !list.length) {
    el.mcpStatus.className = 'test-result';
    el.mcpStatus.textContent = '未配置 MCP Server';
    return;
  }
  const bad = list.some((x) => x.status === 'error');
  el.mcpStatus.className = 'test-result ' + (bad ? 'bad' : 'ok');
  el.mcpStatus.textContent = list
    .map((x) => (x.status === 'ready' ? `${x.name}: 就绪（${x.toolCount} 个工具）` : `${x.name}: ${x.status === 'starting' ? '启动中' : '失败 ' + (x.error || x.status)}`))
    .join(' ｜ ');
}

async function loadMcpInfo() {
  try {
    const res = await fetch('/api/mcp/config');
    const d = await res.json();
    if (el.setMcpConfig) el.setMcpConfig.value = JSON.stringify(d.config || { servers: {} }, null, 2);
    renderMcpStatus(d.status || []);
  } catch (_) {
    /* ignore */
  }
}

function openSettings() {
  EDITING_PROFILE_ID = state.activeProfileId || (state.profiles[0] && state.profiles[0].id);
  renderProfileTabs();
  loadProfileForm(state.profiles.find((p) => p.id === EDITING_PROFILE_ID));
  el.setWorkspace.value = workspace();
  el.setSystemExtra.value = state.settings.systemExtra || '';
  el.setMaxRounds.value = state.settings.maxRounds || 25;
  el.setCmdBlacklist.value = state.settings.cmdBlacklist || '';
  el.setCmdWhitelist.value = state.settings.cmdWhitelist || '';
  el.setCompressChars.value = state.settings.compressChars || 60000;
  el.setLightProfile.innerHTML =
    '<option value="">不启用（始终用当前模型）</option>' +
    state.profiles.map((p) => `<option value="${p.id}">${esc(p.name)} · ${esc(p.model || '')}</option>`).join('');
  el.setLightProfile.value = state.settings.lightProfileId || '';
  if (el.browserStatus) {
    const hasBrowser = TOOLS.some((t) => t.name === 'browser_open');
    el.browserStatus.className = 'test-result ' + (hasBrowser ? 'ok' : '');
    el.browserStatus.textContent = hasBrowser
      ? '浏览器自动化：已启用（Playwright 可用）'
      : '浏览器自动化：未安装——在项目目录运行 npm i playwright && npx playwright install chromium，或双击 scripts/setup-browser 脚本启用（可选功能，不影响其他工具）';
  }
  el.setMemory.value = PROJECT_MEMORY || '';
  el.memoryStatus.textContent = '';
  el.memoryStatus.className = 'test-result';
  el.auditLog.classList.add('hidden');
  el.auditLog.textContent = '';
  loadMemory().then(() => {
    if (!el.settingsModal.classList.contains('hidden')) el.setMemory.value = PROJECT_MEMORY || '';
  });
  loadMcpInfo();
  el.testResult.textContent = '';
  el.testResult.className = 'test-result';
  el.settingsModal.classList.remove('hidden');
}

async function refreshTools() {
  try {
    const res = await fetch('/api/tools');
    const td = await res.json();
    TOOLS = td.tools || [];
    TOOL_RISKY = {};
    for (const t of TOOLS) TOOL_RISKY[t.name] = Boolean(t.risky);
  } catch (_) {
    /* ignore */
  }
}

function downloadFile(name, content, mime) {
  const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 500);
}

function exportConversation(format) {
  const conv = activeConv();
  if (!conv || !conv.messages.length) {
    toast('当前对话还没有内容');
    return;
  }
  const base = (conv.title || 'astra-chat').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
  if (format === 'json') {
    downloadFile(base + '.json', JSON.stringify(conv, null, 2), 'application/json');
    return;
  }
  let md = `# ${conv.title || 'Astra 对话'}\n\n`;
  if (conv.todos && conv.todos.length) {
    md += '## 任务清单\n' + conv.todos.map((t) => `- [${t.status === 'completed' ? 'x' : ' '}] ${t.content}`).join('\n') + '\n\n';
  }
  if (conv.summary) md += '## 较早内容摘要\n' + conv.summary + '\n\n';
  for (const m of conv.messages) {
    if (m.role === 'user') md += `### 👤 用户\n\n${m.content || ''}\n\n`;
    else if (m.role === 'assistant' && m.content) md += `### ✦ 助手\n\n${m.content}\n\n`;
    else if (m.role === 'tool') md += `> 🔧 工具 ${m.name}（${m.status}）：${String(m.content || '').replace(/\n/g, ' ').slice(0, 500)}\n\n`;
  }
  downloadFile(base + '.md', md, 'text/markdown;charset=utf-8');
}

function closeSettings() {
  el.settingsModal.classList.add('hidden');
}

async function testConnection() {
  const p = formToProfile();
  if (!p.model) {
    el.testResult.className = 'test-result bad';
    el.testResult.textContent = '请先填写模型名称';
    return;
  }
  el.testResult.className = 'test-result';
  el.testResult.textContent = '正在测试连接…';
  el.testProfile.disabled = true;
  const t0 = performance.now();
  try {
    const data = await postJson('/api/llm', {
      provider: p,
      system: '你是一个连通性测试助手，只回复用户要求的内容，不要多说。',
      messages: [{ role: 'user', content: '请只回复：pong' }],
      tools: [],
    });
    const ms = Math.round(performance.now() - t0);
    el.testResult.className = 'test-result ok';
    el.testResult.textContent = `连接成功（${ms}ms）：${(data.text || '').trim().slice(0, 60) || '（空回复）'}`;
  } catch (err) {
    el.testResult.className = 'test-result bad';
    el.testResult.textContent = '连接失败：' + err.message;
  } finally {
    el.testProfile.disabled = false;
  }
}

/* ------------------------------ 事件绑定 ------------------------------ */

function autoResizeInput() {
  el.input.style.height = 'auto';
  el.input.style.height = Math.min(el.input.scrollHeight, 180) + 'px';
}

function bindEvents() {
  el.newChatBtn.addEventListener('click', () => {
    const cur = activeConv();
    if (!cur || cur.messages.length) newConversation();
    else el.input.focus();
  });

  el.convList.addEventListener('click', (e) => {
    const del = e.target.closest('[data-del]');
    if (del) {
      e.stopPropagation();
      deleteConversation(del.getAttribute('data-del'));
      return;
    }
    const item = e.target.closest('.conv-item');
    if (item) selectConversation(item.getAttribute('data-id'));
  });

  el.chat.addEventListener('click', (e) => {
    const act = e.target.closest('[data-action]');
    if (act && APPROVAL) {
      const action = act.getAttribute('data-action');
      resolveApproval(action === 'approve' ? 'once' : action === 'allow-session' ? 'session' : 'deny');
      return;
    }
    const sg = e.target.closest('.suggest');
    if (sg) {
      el.input.value = sg.getAttribute('data-prompt') || '';
      autoResizeInput();
      el.input.focus();
    }
  });

  el.sendBtn.addEventListener('click', () => {
    const conv = activeConv();
    if (conv && conv.running) stopCurrent();
    else sendMessage();
  });

  el.input.addEventListener('input', autoResizeInput);
  el.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      const conv = activeConv();
      if (conv && conv.running) return;
      sendMessage();
    }
  });

  el.modelSelect.addEventListener('change', () => {
    state.activeProfileId = el.modelSelect.value;
    save();
    renderTopbar();
    updateComposer();
    if (!activeConv() || !activeConv().messages.length) renderChat();
    const p = activeProfile();
    if (p && !p.apiKey) toast(`「${p.name}」还没有填写 API Key，请到设置里配置`);
  });

  el.autoApproveChk.addEventListener('change', () => {
    state.settings.autoApprove = el.autoApproveChk.checked;
    save();
    if (state.settings.autoApprove) toast('已开启自动批准：工具将直接执行，请谨慎使用');
  });

  el.convSearch.addEventListener('input', () => {
    CONV_FILTER = el.convSearch.value;
    renderConvList();
  });

  // Esc 紧急停止正在运行的任务
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const conv = activeConv();
      if (conv && conv.running) {
        e.preventDefault();
        stopCurrent();
      }
    }
  });

  el.attachBtn.addEventListener('click', () => el.fileInput.click());
  el.fileInput.addEventListener('change', async () => {
    await addAttachments(el.fileInput.files);
    el.fileInput.value = '';
  });
  el.attachList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-att-remove]');
    if (!btn) return;
    PENDING_ATTACHMENTS.splice(Number(btn.getAttribute('data-att-remove')), 1);
    renderAttachList();
  });
  el.continueBtn.addEventListener('click', continueTask);

  el.saveMemory.addEventListener('click', async () => {
    el.memoryStatus.className = 'test-result';
    el.memoryStatus.textContent = '正在保存…';
    try {
      const r = await postJson('/api/memory', { workspace: workspace(), content: el.setMemory.value });
      if (r.error) throw new Error(r.error);
      PROJECT_MEMORY = el.setMemory.value;
      el.memoryStatus.className = 'test-result ok';
      el.memoryStatus.textContent = '已保存到 ' + (r.path || 'AGENTS.md');
    } catch (err) {
      el.memoryStatus.className = 'test-result bad';
      el.memoryStatus.textContent = '保存失败：' + (err.message || err);
    }
  });

  el.saveMcp.addEventListener('click', async () => {
    let config;
    try {
      const txt = el.setMcpConfig.value.trim();
      config = txt ? JSON.parse(txt) : { servers: {} };
    } catch (err) {
      el.mcpStatus.className = 'test-result bad';
      el.mcpStatus.textContent = 'JSON 格式错误：' + err.message;
      return;
    }
    el.mcpStatus.className = 'test-result';
    el.mcpStatus.textContent = '正在保存并启动 MCP Server…';
    try {
      const r = await postJson('/api/mcp/config', { config });
      renderMcpStatus(r.status || []);
      await refreshTools();
      toast('MCP 配置已保存，工具列表已刷新');
    } catch (err) {
      el.mcpStatus.className = 'test-result bad';
      el.mcpStatus.textContent = '保存失败：' + (err.message || err);
    }
  });

  el.reloadMcp.addEventListener('click', async () => {
    el.mcpStatus.className = 'test-result';
    el.mcpStatus.textContent = '正在重新加载…';
    try {
      const r = await postJson('/api/mcp/reload', {});
      renderMcpStatus(r.status || []);
      await refreshTools();
    } catch (err) {
      el.mcpStatus.className = 'test-result bad';
      el.mcpStatus.textContent = '重载失败：' + (err.message || err);
    }
  });

  el.loadAudit.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/audit?limit=50');
      const d = await res.json();
      const rows = (d.entries || []).map((e) => {
        const t = new Date(e.ts).toLocaleString('zh-CN');
        const args = JSON.stringify(e.args || {}).slice(0, 160);
        return `${t}  ${e.ok ? '✓' : '✗'}  ${e.name}  ${e.ms}ms  ${args}${e.error ? '  → ' + e.error : ''}`;
      });
      el.auditLog.textContent = rows.length ? rows.join('\n') : '还没有工具调用记录。';
      el.auditLog.classList.remove('hidden');
    } catch (err) {
      toast('读取操作日志失败：' + (err.message || err));
    }
  });

  el.exportMd.addEventListener('click', () => exportConversation('md'));
  el.exportJson.addEventListener('click', () => exportConversation('json'));

  el.workspaceBtn.addEventListener('click', openSettings);
  el.settingsBtn.addEventListener('click', openSettings);
  el.closeSettings.addEventListener('click', closeSettings);
  el.settingsModal.addEventListener('click', (e) => {
    if (e.target === el.settingsModal) closeSettings();
  });

  el.profileTabs.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-pf]');
    if (!tab) return;
    EDITING_PROFILE_ID = tab.getAttribute('data-pf');
    renderProfileTabs();
    loadProfileForm(state.profiles.find((p) => p.id === EDITING_PROFILE_ID));
  });

  el.saveProfile.addEventListener('click', () => {
    const p = state.profiles.find((x) => x.id === EDITING_PROFILE_ID);
    if (!p) return;
    if (!el.pfModel.value.trim()) {
      toast('请填写模型名称');
      return;
    }
    Object.assign(p, formToProfile());
    state.activeProfileId = p.id; // 保存后直接切换为当前使用模型
    save();
    renderProfileTabs();
    renderTopbar();
    updateComposer();
    if (!activeConv() || !activeConv().messages.length) renderChat();
    toast(`已保存并切换到「${p.name}」`);
  });

  el.testProfile.addEventListener('click', testConnection);

  el.deleteProfile.addEventListener('click', () => {
    if (state.profiles.length <= 1) {
      toast('至少保留一个模型配置');
      return;
    }
    const p = state.profiles.find((x) => x.id === EDITING_PROFILE_ID);
    if (!p) return;
    if (!window.confirm(`确定删除模型配置「${p.name}」吗？`)) return;
    state.profiles = state.profiles.filter((x) => x.id !== p.id);
    if (state.activeProfileId === p.id) state.activeProfileId = state.profiles[0].id;
    EDITING_PROFILE_ID = state.profiles[0].id;
    save();
    renderProfileTabs();
    loadProfileForm(state.profiles[0]);
    renderTopbar();
    updateComposer();
    toast('已删除');
  });

  el.addProfile.addEventListener('click', () => {
    const key = el.presetSelect.value;
    const preset = PRESETS[key] || PRESETS.custom;
    const names = new Set(state.profiles.map((p) => p.name));
    let name = preset.name;
    let n = 2;
    while (names.has(name)) {
      name = `${preset.name} ${n++}`;
    }
    const np = {
      id: uid('pf'),
      name,
      type: preset.type,
      baseUrl: preset.baseUrl,
      apiKey: '',
      model: preset.model,
      maxTokens: '',
      vision: preset.vision !== false,
    };
    state.profiles.push(np);
    EDITING_PROFILE_ID = np.id;
    save();
    renderProfileTabs();
    loadProfileForm(np);
    toast(`已添加「${name}」，填写 API Key 后点保存即可`);
  });

  el.saveSettings.addEventListener('click', () => {
    state.settings.workspace = el.setWorkspace.value.trim();
    state.settings.systemExtra = el.setSystemExtra.value.trim();
    state.settings.maxRounds = Math.min(60, Math.max(1, Number(el.setMaxRounds.value) || 25));
    state.settings.compressChars = Math.min(500000, Math.max(8000, Number(el.setCompressChars.value) || 60000));
    state.settings.cmdBlacklist = el.setCmdBlacklist.value;
    state.settings.cmdWhitelist = el.setCmdWhitelist.value;
    state.settings.lightProfileId = el.setLightProfile.value || '';
    save();
    loadMemory();
    renderTopbar();
    renderChat();
    updateComposer();
    toast('设置已保存');
  });
}

/* ------------------------------ 初始化 ------------------------------ */

async function init() {
  loadState();
  try {
    const infoRes = await fetch('/api/info');
    INFO = await infoRes.json();
    await refreshTools();
    await loadMemory();
  } catch (err) {
    toast('无法连接本地服务，请确认已通过 node server.js 启动');
  }
  if (!state.settings.workspace && INFO.cwd) {
    state.settings.workspace = INFO.cwd;
  }
  el.presetSelect.innerHTML = Object.entries(PRESETS)
    .map(([k, v]) => `<option value="${k}">${esc(v.name)}（${esc(v.model)}）</option>`)
    .join('');

  if (!state.conversations.length) {
    newConversation();
  } else if (!state.activeConversationId || !state.conversations.some((c) => c.id === state.activeConversationId)) {
    state.activeConversationId = state.conversations[0].id;
  }
  bindEvents();
  save();
  renderAll();
  el.input.focus();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

init();