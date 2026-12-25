'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(ROOT, 'bridge', 'bin', 'astra-bridge.js');
const NODE_BIN = process.env.ASTRA_NODE_BIN || 'node';

const ALIASES = {
  claude: 'claude-code',
  claudecode: 'claude-code',
  'claude-code': 'claude-code',
  trae: 'trae',
  'trae-cn': 'trae',
  workbuddy: 'workbuddy',
  work_buddy: 'workbuddy',
  'work-buddy': 'workbuddy',
  doubao: 'doubao',
  'doubao-work': 'doubao',
  豆包: 'doubao',
  豆包工作: 'doubao',
  deepseek: 'deepseek',
  'deepseek-harness': 'deepseek',
  cursor: 'cursor',
  vscode: 'vscode',
  'vs-code': 'vscode',
  generic: 'generic',
  通用: 'generic',
};

function clientKey(name) {
  const raw = String(name || '').trim();
  return ALIASES[raw] || ALIASES[raw.toLowerCase()] || 'generic';
}

function buildConfig(client, opts = {}) {
  const port = Number(opts.port || 18791);
  const host = opts.host || '127.0.0.1';
  const endpoint = `http://${host}:${port}/mcp`;
  const key = clientKey(client);
  const httpServer = { url: endpoint };
  const stdioServer = { command: NODE_BIN, args: [BIN, 'stdio'] };

  const base = {
    client: key,
    endpoint,
    stdio: stdioServer,
    steps: [
      `1) 启动服务（保持运行）：node "${BIN}" serve --port ${port}`,
      `   也可在 Astra 工作台项目目录执行：npm run bridge`,
      '2) 在 Agent 中按下面的配置添加 MCP 服务',
      '3) 让 Agent 先调用 observe，再用一次 act 提交完整操作计划',
    ],
  };

  if (key === 'claude-code') {
    return {
      ...base,
      format: 'claude-cli',
      http: {
        command: `claude mcp add --transport http astra-bridge ${endpoint}`,
      },
      stdio: {
        command: `claude mcp add astra-bridge -- "${NODE_BIN}" "${BIN}" stdio`,
      },
      noteKey: 'bridgeNote_claude',
      note: 'Claude Code 优先用 HTTP 命令；如果网络传输受限，用 stdio 命令。已启动服务时先运行 `claude mcp list` 确认。',
    };
  }

  if (key === 'cursor') {
    return {
      ...base,
      format: 'json',
      configPath: path.join(os.homedir(), '.cursor', 'mcp.json'),
      json: { mcpServers: { 'astra-bridge': httpServer } },
      stdioJson: { mcpServers: { 'astra-bridge': stdioServer } },
      noteKey: 'bridgeNote_cursor',
      note: '写入 ~/.cursor/mcp.json，或 Cursor 设置 → MCP → Add new MCP server。',
    };
  }
  if (key === 'vscode') {
    return {
      ...base,
      format: 'json',
      configPath: path.join(os.homedir(), '.vscode', 'mcp.json'),
      json: { servers: { 'astra-bridge': { type: 'http', url: endpoint } } },
      stdioJson: { servers: { 'astra-bridge': { type: 'stdio', command: NODE_BIN, args: [BIN, 'stdio'] } } },
      noteKey: 'bridgeNote_vscode',
      note: 'VS Code / Copilot Chat 使用 settings 或 mcp.json（servers 字段）；不同版本字段名略有差异。',
    };
  }
  if (key === 'trae') {
    return {
      ...base,
      format: 'json',
      configPath: path.join(os.homedir(), '.trae', 'mcp.json'),
      json: { mcpServers: { 'astra-bridge': httpServer } },
      stdioJson: { mcpServers: { 'astra-bridge': stdioServer } },
      noteKey: 'bridgeNote_trae',
      note: 'TRAE → 设置 → MCP → 添加，或把 mcpServers 内容合并到 TRAE 的 MCP 配置（路径以你本机版本为准；--write 会尝试写入 ~/.trae/mcp.json）。',
    };
  }
  if (key === 'workbuddy') {
    return {
      ...base,
      format: 'json',
      json: { mcpServers: { 'astra-bridge': httpServer } },
      stdioJson: { mcpServers: { 'astra-bridge': stdioServer } },
      noteKey: 'bridgeNote_workbuddy',
      note: 'WorkBuddy → 设置 → MCP / 工具 → 添加自定义 MCP：选 HTTP（url 填 endpoint），或选 stdio（command/args 填 stdioJson 的值）。',
    };
  }
  if (key === 'doubao') {
    return {
      ...base,
      format: 'json',
      json: { mcpServers: { 'astra-bridge': httpServer } },
      stdioJson: { mcpServers: { 'astra-bridge': stdioServer } },
      noteKey: 'bridgeNote_doubao',
      note: '豆包工作 → MCP 设置 → 添加自定义 MCP：选 HTTP（填 endpoint），或 stdio（command/args 填 stdioJson 的值）。',
    };
  }
  if (key === 'deepseek') {
    return {
      ...base,
      format: 'json',
      json: { mcpServers: { 'astra-bridge': httpServer } },
      stdioJson: { mcpServers: { 'astra-bridge': stdioServer } },
      noteKey: 'bridgeNote_deepseek',
      note: 'DeepSeek Harness → MCP 配置 → 添加 HTTP server 或 stdio server；任选一种即可。',
    };
  }

  return {
    ...base,
    format: 'generic',
    json: { mcpServers: { 'astra-bridge': httpServer } },
    stdioJson: { mcpServers: { 'astra-bridge': stdioServer } },
    noteKey: 'bridgeNote_generic',
    note: '任何支持 MCP 的客户端都可用：优先 HTTP Streamable（POST endpoint），只支持 stdio 的客户端用 stdioJson。',
  };
}

function mergeConfigFile(filePath, keyName, entry) {
  let existing = {};
  if (fs.existsSync(filePath)) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (raw) existing = JSON.parse(raw);
    } catch (err) {
      throw new Error(`现有配置文件不是合法 JSON，未修改：${filePath}（${err.message}）`);
    }
    const backup = `${filePath}.bak-${Date.now()}`;
    try { fs.copyFileSync(filePath, backup); } catch (_) {}
  }
  const field = keyName === 'vscode' ? 'servers' : 'mcpServers';
  if (!existing[field] || typeof existing[field] !== 'object') existing[field] = {};
  existing[field]['astra-bridge'] = entry;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
  return filePath;
}

module.exports = { buildConfig, clientKey, mergeConfigFile, BIN, ROOT };