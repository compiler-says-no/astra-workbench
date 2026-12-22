/* Astra 工作台界面文案目录（i18n catalog）
 * 设计原则（借鉴 DeskDive）：
 * - 文案集中在一个 catalog，不散落在 HTML/JS；
 * - 机器可读输出（JSON / API / 日志）始终保持英文或结构化，不随界面语言变化；
 * - 未收录的文案保持中文原样，渐进式覆盖，不强行全量翻译。
 */
(function (global) {
  'use strict';

  const CATALOG = {
    'zh-CN': {
      appName: 'Astra 工作台',
      settings: '模型与设置',
      tabModel: '模型配置',
      tabWorkspace: '工作区与行为',
      tabMcp: 'MCP 工具扩展',
      tabBridge: 'Astra Bridge',
      tabPrivacy: '数据边界',
      tabLogs: '日志与向导',
      save: '保存',
      cancel: '取消',
      confirm: '确认',
      delete: '删除',
      close: '关闭',
      loading: '加载中…',
      ready: '就绪',
      error: '错误',
      ok: '成功',
    },
    en: {
      appName: 'Astra Workbench',
      settings: 'Models & settings',
      tabModel: 'Models',
      tabWorkspace: 'Workspace & behavior',
      tabMcp: 'MCP tools',
      tabBridge: 'Astra Bridge',
      tabPrivacy: 'Data boundary',
      tabLogs: 'Logs & wizard',
      save: 'Save',
      cancel: 'Cancel',
      confirm: 'Confirm',
      delete: 'Delete',
      close: 'Close',
      loading: 'Loading…',
      ready: 'Ready',
      error: 'Error',
      ok: 'OK',
    },
  };

  const STORAGE_KEY = 'astra.locale';
  let locale = 'zh-CN';
  try {
    const saved = global.localStorage && global.localStorage.getItem(STORAGE_KEY);
    if (saved && CATALOG[saved]) locale = saved;
  } catch (_) { /* ignore */ }

  function t(key) {
    const dict = CATALOG[locale] || CATALOG['zh-CN'];
    return dict[key] !== undefined ? dict[key] : (CATALOG['zh-CN'][key] !== undefined ? CATALOG['zh-CN'][key] : key);
  }

  function setLocale(next) {
    if (!CATALOG[next]) return false;
    locale = next;
    try { if (global.localStorage) global.localStorage.setItem(STORAGE_KEY, next); } catch (_) {}
    if (typeof document !== 'undefined') {
      if (document.documentElement && typeof document.documentElement.setAttribute === 'function') {
        document.documentElement.setAttribute('lang', next);
      }
      if (typeof document.querySelectorAll === 'function') {
        document.querySelectorAll('[data-i18n]').forEach((el) => {
          el.textContent = t(el.getAttribute('data-i18n'));
        });
      }
    }
    return true;
  }

  function getLocale() { return locale; }
  function locales() { return Object.keys(CATALOG); }

  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('lang', locale);
  }

  global.AstraI18n = { t, setLocale, getLocale, locales, CATALOG };
})(window);
