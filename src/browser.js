'use strict';

/**
 * 可选的浏览器自动化（依赖 Playwright）：
 * 如果工作台目录下安装了 playwright（npm i playwright && npx playwright install chromium），
 * 会自动多出 browser_open / browser_click / browser_type / browser_screenshot / browser_close 五个工具；
 * 没安装时不影响其他功能，也不会把工具暴露给模型。
 */

let pw = null;
let browser = null;
let page = null;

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

function getToolDefs() {
  if (!available()) return [];
  return [
    {
      name: 'browser_open',
      description:
        '用内置浏览器（Playwright Chromium）打开一个网址，返回页面标题。适合需要登录态、点击、填表的网页自动化；操作后可用 browser_screenshot 看页面。',
      risky: true,
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '以 http:// 或 https:// 开头的网址' } },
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
      description: '关闭内置浏览器，释放资源。',
      risky: false,
      parameters: { type: 'object', properties: {}, required: [] },
    },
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
      const p = await ensurePage();
      await p.goto(a.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await p.waitForTimeout(600);
      const title = await p.title();
      return { result: `已打开 ${a.url}\n标题：${title || '(无标题)'}\n当前地址：${p.url()}` };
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
    if (name === 'browser_close') {
      if (browser) {
        try {
          await browser.close();
        } catch (_) {
          /* ignore */
        }
      }
      browser = null;
      page = null;
      return { result: '已关闭内置浏览器' };
    }
    return { error: `未知浏览器工具：${name}` };
  } catch (err) {
    return { error: `浏览器操作失败：${err.message || err}` };
  }
}

module.exports = { toolAvailable, getToolDefs, execute, isToolName: (n) => String(n || '').startsWith(TOOL_PREFIX) };