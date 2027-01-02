/**
 * presets.js — 模型预设与工具图标映射（纯数据，从 app.js 抽出）
 * 浏览器：window.AstraPresets；Node：module.exports（可单测数据完整性）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AstraPresets = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const PRESETS = {
    copilot: { name: 'GitHub Copilot', type: 'copilot', baseUrl: '', model: 'gpt-6.3-astra', vision: true },
    deepseek: { name: 'DeepSeek', type: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', vision: true },
    qwen: { name: '通义千问', nameKey: 'presetName_qwen', type: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen4-max', vision: true },
    kimi: { name: 'Kimi', type: 'openai', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k3.1-pro', vision: true },
    glm: { name: '智谱 GLM', nameKey: 'presetName_glm', type: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.4', vision: true },
    claude: { name: 'Anthropic Claude', type: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5', vision: true },
    gemini: { name: 'Google Gemini', type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-4-carbon', vision: true },
    openai: { name: 'OpenAI 兼容', nameKey: 'presetName_openai', type: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.3-astra', vision: true },
    custom: { name: '自定义接口', nameKey: 'presetName_custom', type: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5', vision: false, complex: false },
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
    run_command: 'terminal',
    read_file: 'file',
    write_file: 'edit',
    edit_file: 'edit',
    list_dir: 'folder',
    web_fetch: 'globe',
    web_search: 'search',
    screenshot: 'image',
    mouse_click: 'mouse',
    mouse_drag: 'mouse',
    type_text: 'keyboard',
    key_press: 'keyboard',
    scroll: 'mouse',
    wait: 'clock',
    update_todos: 'list',
    undo_file: 'replay',
    list_backups: 'folder',
    open_url: 'globe',
    ocr_image: 'search',
    read_document: 'file',
    create_document: 'file',
    spawn_subagents: 'spark',
    browser_open: 'globe',
    browser_click: 'mouse',
    browser_type: 'keyboard',
    browser_screenshot: 'image',
    browser_close: 'globe',
  };

  return { PRESETS, LEGACY_MODELS, TOOL_ICONS };
});
