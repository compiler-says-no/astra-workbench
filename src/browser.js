'use strict';

/**
 * 可选的浏览器自动化（依赖 Playwright）：
 * 如果工作台目录下安装了 playwright（npm i playwright && npx playwright install chromium），
 * 会自动多出 browser_* 工具；没安装时不影响其他功能，也不会把工具暴露给模型。
 * 工具面：open（命名标签复用）/ click / type / screenshot / upload / download /
 * console / network（遥测回看）/ close（单标签或全部，句柄池释放）。
 */

const path = require('path');

let pw = null;
let browser = null;
let page = null;

// 标签句柄池与遥测（网络/控制台环形缓冲），跨动作复用、关闭即释放
const ops = require('./browser-ops');
const tabPool = ops.createTabPool();
let telemetry = null; // 绑定到"当前页"的遥测收集器

const DATA_DIR = process.env.ASTRA_DATA_DIR ? path.resolve(process.env.ASTRA_DATA_DIR) : path.join(__dirname, '..', 'data');
const DOWNLOAD_DIR = path.join(DATA_DIR, 'downloads');

function available() {
  if (pw) return true;
  try {
    pw = require('playwright');
    return true;
  } catch (_) {
    pw = null;
    return false;
  }
}

function toolAvailable() {
  return available();
}

const TOOL_PREFIX = 'browser_';

function toolDefsExtra() {
  return [
    {
      name: 'browser_upload',
      description: '把本地文件上传到内置浏览器页面里的文件选择框（file input）。selector 指向 input[type=file]，paths 为绝对路径文件列表（≤10 个，单个 ≤50MB）。',
      risky: true,
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'file input 的 CSS 选择器' },
          paths: { type: 'array', items: { type: 'string' }, description: '本地文件的绝对路径列表' },
        },
        required: ['selector', 'paths'],
      },
    },
    {
      name: 'browser_download',
      description: '直链下载文件落盘（data/downloads/），文件名自动清洗防覆盖。url 为 http(s) 直链；不依赖浏览器页面，适合把模型需要的文件抓到工作目录。',
      risky: true,
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'http:// 或 https:// 直链' }, filename: { type: 'string', description: '可选保存文件名，默认从 URL 推断' } },
        required: ['url'],
      },
    },
    {
      name: 'browser_console',
      description: '回看内置浏览器页面的控制台日志/页面错误（环形缓冲最近 300 条）。可按 type（error/warning/log）与子串过滤。',
      risky: false,
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', description: '按级别过滤：error / warning / log' },
          q: { type: 'string', description: '按文本子串过滤' },
          limit: { type: 'number', description: '最多返回条数，默认 50' },
        },
      },
    },
    {
      name: 'browser_network',
      description: '回看内置浏览器页面的网络请求/响应（环形缓冲最近 400 条）。可按 URL 子串、kind（request/response）、statusMin 过滤。',
      risky: false,
      parameters: {
        type: 'object',
        properties: {
          q: { type: 'string', description: '按 URL 子串过滤' },
          kind: { type: 'string', description: 'request 或 response' },
          statusMin: { type: 'number', description: '只看响应状态码 ≥ 该值的（如 400 看失败请求）' },
          limit: { type: 'number', description: '最多返回条数，默认 50' },
        },
      },
    },
  ];
}

function getToolDefs() {
  if (!available()) return [];
  return [
    {
      name: 'browser_open',
      description:
        '用内置浏览器（Playwright Chromium）打开一个网址，返回页面标题。适合需要登录态、点击、填表的网页自动化；操作后可用 browser_screenshot 看页面。传 name 可给标签命名，后续操作自动复用该标签；browser_close 带 name 只关这一个标签并释放句柄。',
      risky: true,
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '以 http:// 或 https:// 开头的网址' },
          name: { type: 'string', description: '可选标签名；同名再次打开会复用已绑定的标签页，不重复开' },
        },
        required: ['url'],
      },
    },
    {
      name: 'browser_click',
      description: '在浏览器当前页面中点击匹配 CSS 选择器（或可见文字）的元素。selector 可以是 CSS 选择器，或 text=按钮文字。',
      risky: true,
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS 选择器，或 text=文字 形式' },
        },
        required: ['selector'],
      },
    },
    {
      name: 'browser_type',
      description: '在浏览器当前页面的输入框中填写文字（会先点击输入框再输入）。selector 可以是 CSS 选择器或 text=文字。',
      risky: true,
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: '输入框的 CSS 选择器' },
          text: { type: 'string', description: '要输入的文字' },
          enter: { type: 'boolean', description: '填完后是否按回车，默认 false' },
        },
        required: ['selector', 'text'],
      },
    },
    {
      name: 'browser_screenshot',
      description: '截取内置浏览器当前页面并返回图片，用于确认页面状态。',
      risky: false,
      parameters: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'browser_close',
      description: '关闭内置浏览器并释放全部标签句柄；带 name 时只关这一个标签页并从句柄池释放。',
      risky: false,
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '要关闭的标签名（browser_open 时的 name）' } },
      },
    },
    ...toolDefsExtra(),
  ];
}

async function ensurePage() {
  if (!available()) throw new Error('未安装 Playwright：请在 astra-workbench 目录执行 npm i playwright && npx playwright install chromium');
  if (!browser) browser = await pw.chromium.launch({ headless: false });
  if (!page || page.isClosed()) {
    const ctx = browser.contexts()[0] || (await browser.newContext({ viewport: { width: 1280, height: 800 } }));
    page = await ctx.newPage();
  }
  return page;
}

async function execute(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  try {
    if (name === 'browser_open') {
      if (!/^https?:\/\//i.test(a.url || '')) return { error: 'url 必须以 http:// 或 https:// 开头' };
      const tabName = String(a.name || '').trim();
      const pooled = tabName ? tabPool.get(tabName) : null;
      if (pooled && pooled.target && !pooled.target.isClosed()) {
        await pooled.target.goto(a.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await pooled.target.waitForTimeout(600);
        tabPool.touch(tabName);
        return { result: `已复用标签「${tabName}」打开 ${a.url}\n标题：${await pooled.target.title() || '(无标题)'}\n当前地址：${pooled.target.url()}` };
      }
      const p = await ensurePage();
      await p.goto(a.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await p.waitForTimeout(600);
      if (!telemetry) telemetry = ops.attachTelemetry(p);
      if (tabName) {
        tabPool.bind(tabName, { target: p, url: a.url, title: await p.title() });
        return { result: `已打开 ${a.url}（标签「${tabName}」已入池）\n标题：${await p.title() || '(无标题)'}\n当前地址：${p.url()}` };
      }
      return { result: `已打开 ${a.url}\n标题：${await p.title() || '(无标题)'}\n当前地址：${p.url()}` };
    }
    if (name === 'browser_click') {
      const p = await ensurePage();
      const sel = String(a.selector || '');
      const target = sel.startsWith('text=') ? p.getByText(sel.slice(5)) : p.locator(sel);
      await target.first().click({ timeout: 15000 });
      await p.waitForTimeout(500);
      return { result: `已点击 ${sel}，当前地址：${p.url()}` };
    }
    if (name === 'browser_type') {
      const p = await ensurePage();
      const target = p.locator(String(a.selector || ''));
      await target.first().fill(String(a.text ?? ''), { timeout: 15000 });
      if (a.enter) await target.first().press('Enter');
      await p.waitForTimeout(300);
      return { result: `已在 ${a.selector} 输入 ${String(a.text ?? '').length} 个字符` };
    }
    if (name === 'browser_screenshot') {
      const p = await ensurePage();
      const buf = await p.screenshot({ type: 'jpeg', quality: 80 });
      return {
        result: `已截取浏览器页面（${p.url()}）`,
        images: [{ mime: 'image/jpeg', data: buf.toString('base64') }],
      };
    }
    if (name === 'browser_upload') {
      const p = await ensurePage();
      const v = ops.validateUploadTargets(a.paths);
      if (!v.ok) return { error: v.error };
      const sel = String(a.selector || 'input[type=file]');
      const target = p.locator(sel).first();
      await target.setInputFiles(v.files.map((f) => f.path), { timeout: 15000 });
      return { result: `已向 ${sel} 上传 ${v.files.length} 个文件（${v.files.map((f) => path.basename(f.path)).join('、')}）` };
    }
    if (name === 'browser_download') {
      const r = await ops.downloadDirect(a.url, { dir: DOWNLOAD_DIR, filename: a.filename });
      if (!r.ok) return { error: r.error };
      return { result: `已下载到 ${r.path}（${(r.bytes / 1024).toFixed(1)} KB${r.contentType ? '，' + r.contentType : ''}）`, path: r.path };
    }
    if (name === 'browser_console') {
      if (!telemetry) return { result: '还没有任何控制台记录（先做一次页面操作后回看）', entries: [] };
      const entries = telemetry.getConsole({ type: a.type, q: a.q, limit: a.limit });
      return { result: entries.length ? entries.map((e) => `[${e.type}] ${e.text}`).join('\n') : '（没有匹配的控制台记录）', entries };
    }
    if (name === 'browser_network') {
      if (!telemetry) return { result: '还没有任何网络记录（先做一次页面操作后回看）', entries: [] };
      const entries = telemetry.getNetwork({ q: a.q, kind: a.kind, statusMin: a.statusMin, limit: a.limit });
      return { result: entries.length ? entries.map((e) => e.kind === 'response' ? `[${e.status}] ${e.method} ${e.url}` : `[→] ${e.method} ${e.url}`).join('\n') : '（没有匹配的网络记录）', entries };
    }
    if (name === 'browser_close') {
      const tabName = String(a.name || '').trim();
      if (tabName) {
        const r = await tabPool.close(tabName, async (t) => { if (t.target && !t.target.isClosed()) await t.target.close(); });
        if (!r.closed) return { result: `标签「${tabName}」未在池中` };
        if (r.closeError) return { result: `标签句柄已释放，但关闭页面时报错：${r.closeError}` };
        return { result: `已关闭标签「${tabName}」并释放句柄（池中剩余 ${tabPool.size()} 个）` };
      }
      if (browser) {
        try { await browser.close(); } catch (_) { /* ignore */ }
      }
      await tabPool.releaseAll();
      telemetry = null;
      browser = null;
      page = null;
      return { result: '已关闭内置浏览器并释放全部标签句柄' };
    }
    return { error: `未知浏览器工具：${name}` };
  } catch (err) {
    return { error: `浏览器操作失败：${err.message || err}` };
  }
}

module.exports = { toolAvailable, getToolDefs, execute, tabPool, isToolName: (n) => String(n || '').startsWith(TOOL_PREFIX) };