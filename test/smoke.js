'use strict';

/**
 * 冒烟测试：用本地 Mock 模型服务验证 服务端 + 三类模型协议（流式/非流式）+ 工具执行 的端到端链路。
 * 运行：node test/smoke.js
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { _internal } = require(path.join(ROOT, 'src', 'providers.js'));

const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: Boolean(cond), extra: extra || '' });
  console.log(`${cond ? '  ✅' : '  ❌'} ${name}${extra ? ' — ' + extra : ''}`);
}

function startMock(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let json = null;
        try {
          json = body ? JSON.parse(body) : null;
        } catch (_) {}
        handler(req, res, json);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function sendSSE(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  for (const c of chunks) res.write(c);
  res.end();
}

function mcpResOk(res, name, status, toolCount) {
  const st = (res && res.status) || [];
  const hit = st.find((x) => x.name === name);
  return Boolean(hit && hit.status === status && (toolCount == null || hit.toolCount === toolCount));
}

const openaiSSE = (objs) => objs.map((o) => `data: ${typeof o === 'string' ? o : JSON.stringify(o)}\n\n`);

function anthropicSSE(events) {
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
}

async function waitFor(url, tries) {
  for (let i = 0; i < (tries || 60); i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function postSSE(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  const events = [];
  for (const line of text.split('\n')) {
    const l = line.trim();
    if (!l.startsWith('data:')) continue;
    try {
      events.push(JSON.parse(l.slice(5).trim()));
    } catch (_) {}
  }
  return { res, events, text };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-test-'));
  fs.writeFileSync(path.join(tmp, 'hello.txt'), 'line1\nline2\nhello world\nline4\n', 'utf8');
  fs.mkdirSync(path.join(tmp, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'sub', 'a.js'), 'console.log(1);\n', 'utf8');

  let openaiSawSystemTool = false;
  let openaiSawImage = null;
  let anthropicSawShape = false;
  let anthropicSawImageInToolResult = false;
  let geminiSawShape = false;
  let geminiSawInlineData = false;

  /* ------------------ Mock: OpenAI 兼容 ------------------ */
  const mockOpenAI = await startMock((req, res, body) => {
    if (req.headers.authorization !== 'Bearer test-key') {
      return sendJson(res, 401, { error: { message: 'invalid api key' } });
    }
    if (body.messages[0].role === 'system' && Array.isArray(body.tools) && body.tools[0].type === 'function') {
      openaiSawSystemTool = true;
    }
    const imgMsg = (body.messages || []).find((m) => Array.isArray(m.content) && m.content.some((c) => c.type === 'image_url'));
    openaiSawImage = imgMsg ? imgMsg.content.find((c) => c.type === 'image_url').image_url.url : null;
    const toolMsg = (body.messages || []).find((m) => m.role === 'tool');

    if (body.stream) {
      if (toolMsg) {
        return sendSSE(
          res,
          openaiSSE([
            { choices: [{ delta: { role: 'assistant', content: '流式' } }] },
            { choices: [{ delta: { content: '完成：' + toolMsg.content.slice(0, 12) } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] },
            '[DONE]',
          ])
        );
      }
      return sendSSE(
        res,
        openaiSSE([
          { choices: [{ delta: { role: 'assistant', content: '我先' } }] },
          { choices: [{ delta: { content: '看看目录' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_s1', type: 'function', function: { name: 'list_dir', arguments: '' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"."}' } }] } }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ])
      );
    }

    if (toolMsg) {
      return sendJson(res, 200, {
        choices: [{ message: { role: 'assistant', content: '完成，工具结果显示：' + toolMsg.content.slice(0, 30) }, finish_reason: 'stop' }],
        usage: {},
      });
    }
    return sendJson(res, 200, {
      choices: [
        {
          message: {
            role: 'assistant',
            content: '我先列一下目录',
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: {},
    });
  });

  /* ------------------ Mock: Anthropic ------------------ */
  const mockAnthropic = await startMock((req, res, body) => {
    if (req.headers['x-api-key'] !== 'ak-test') {
      return sendJson(res, 401, { error: { message: 'invalid x-api-key' } });
    }
    if (typeof body.system === 'string' && Array.isArray(body.tools) && body.tools[0].input_schema) {
      anthropicSawShape = true;
    }
    const hasToolResult = (body.messages || []).some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
    if (hasToolResult) {
      const tr = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b) => b.type === 'tool_result');
      anthropicSawImageInToolResult = Boolean(tr && Array.isArray(tr.content) && tr.content.some((b) => b.type === 'image'));
    }

    if (body.stream) {
      if (hasToolResult) {
        return sendSSE(
          res,
          anthropicSSE([
            { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Anthropic ' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '流式完成' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } },
            { type: 'message_stop' },
          ])
        );
      }
      return sendSSE(
        res,
        anthropicSSE([
          { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '看看目录' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_s1', name: 'list_dir', input: {} } },
          { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
          { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: ' "."}' } },
          { type: 'content_block_stop', index: 1 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } },
          { type: 'message_stop' },
        ])
      );
    }

    if (hasToolResult) {
      return sendJson(res, 200, {
        content: [{ type: 'text', text: 'Anthropic 完成' }],
        stop_reason: 'end_turn',
        usage: {},
      });
    }
    return sendJson(res, 200, {
      content: [
        { type: 'text', text: '看看目录' },
        { type: 'tool_use', id: 'toolu_1', name: 'list_dir', input: { path: '.' } },
      ],
      stop_reason: 'tool_use',
      usage: {},
    });
  });

  /* ------------------ Mock: Gemini ------------------ */
  const mockGemini = await startMock((req, res, body) => {
    if (req.headers['x-goog-api-key'] !== 'gk-test') {
      return sendJson(res, 403, { error: { message: 'invalid gemini key' } });
    }
    if (body.systemInstruction && Array.isArray(body.tools) && body.tools[0].functionDeclarations) {
      geminiSawShape = true;
    }
    const contents = body.contents || [];
    const hasResp = contents.some((c) => (c.parts || []).some((p) => p.functionResponse));
    if (contents.some((c) => (c.parts || []).some((p) => p.inlineData))) geminiSawInlineData = true;

    if (String(req.url).includes('streamGenerateContent')) {
      if (hasResp) {
        return sendSSE(res, openaiSSE([
          { candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini ' }] } }] },
          { candidates: [{ content: { role: 'model', parts: [{ text: '流式完成' }] }, finishReason: 'STOP' }] },
        ]));
      }
      return sendSSE(res, openaiSSE([
        { candidates: [{ content: { role: 'model', parts: [{ text: '看看目录' }] } }] },
        { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'list_dir', args: { path: '.' } } }] }, finishReason: 'STOP' }] },
      ]));
    }

    if (hasResp) {
      return sendJson(res, 200, {
        candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini 完成' }] }, finishReason: 'STOP' }],
      });
    }
    return sendJson(res, 200, {
      candidates: [
        {
          content: { role: 'model', parts: [{ functionCall: { name: 'list_dir', args: { path: '.' } } }] },
          finishReason: 'STOP',
        },
      ],
    });
  });

  /* ------------------ 启动被测服务 ------------------ */
  const PORT = 3299;
  const app = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), ASTRA_NO_OPEN: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let appLog = '';
  app.stdout.on('data', (d) => (appLog += d));
  app.stderr.on('data', (d) => (appLog += d));

  const base = `http://127.0.0.1:${PORT}`;
  const up = await waitFor(`${base}/api/info`);
  check('服务启动并可访问 /api/info', up);
  if (!up) {
    console.error(appLog);
    process.exit(1);
  }

  const info = await (await fetch(`${base}/api/info`)).json();
  check('info 返回平台与 Node 版本', info.platform && info.node, `${info.osName} ${info.node}`);

  const toolsData = await (await fetch(`${base}/api/tools`)).json();
  const toolNames = (toolsData.tools || []).map((t) => t.name);
  const expectedTools = ['run_command', 'read_file', 'write_file', 'edit_file', 'list_dir', 'web_fetch', 'web_search', 'screenshot', 'mouse_click', 'mouse_drag', 'type_text', 'key_press', 'scroll', 'wait', 'update_todos', 'undo_file', 'list_backups', 'open_url', 'ocr_image', 'read_document', 'create_document', 'spawn_subagents'];
  check('工具列表包含全部 22 个内置工具（含 OCR、文档读写、并行子 Agent）', expectedTools.every((n) => toolNames.includes(n)) && toolNames.length >= 22, toolNames.join(','));
  const risky = {};
  for (const t of toolsData.tools || []) risky[t.name] = t.risky;
  check('鼠标/键盘/拖拽工具标记为高风险，截图/等待/待办为低风险', risky.mouse_click && risky.mouse_drag && risky.type_text && risky.key_press && risky.scroll && !risky.screenshot && !risky.wait && !risky.update_todos);

  const homeRes = await fetch(base + '/');
  const homeHtml = await homeRes.text();
  check('静态首页可访问', homeRes.ok && homeHtml.includes('Astra 工作台'));

  /* ------------------ 工具执行 ------------------ */
  const callTool = async (name, args) => {
    const r = await fetch(`${base}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, args, workspace: tmp }),
    });
    return r.json();
  };

  let r = await callTool('list_dir', { path: '.' });
  check('list_dir 列出文件', r.result && r.result.includes('hello.txt') && r.result.includes('sub/'), (r.result || '').split('\n')[1]);

  r = await callTool('read_file', { path: 'hello.txt', offset: 2, limit: 2 });
  check('read_file 支持行范围', r.result && r.result.includes('2\tline2') && r.result.includes('3\thello world') && !r.result.includes('4\tline4'));

  r = await callTool('write_file', { path: 'nested/new.txt', content: 'abc\n' });
  check('write_file 自动建目录并写入', fs.existsSync(path.join(tmp, 'nested', 'new.txt')));

  r = await callTool('edit_file', { path: 'hello.txt', old_text: 'hello world', new_text: 'HELLO ASTRA' });
  const edited = fs.readFileSync(path.join(tmp, 'hello.txt'), 'utf8');
  check('edit_file 精确替换', r.result && edited.includes('HELLO ASTRA'));

  r = await callTool('edit_file', { path: 'hello.txt', old_text: 'line', new_text: 'x' });
  check('edit_file 多处匹配时报错', Boolean(r.error));

  r = await callTool('run_command', { command: 'node -e "console.log(6*7)"' });
  check('run_command 执行命令', r.result && r.result.includes('42') && r.result.includes('exit_code: 0'), (r.result || '').replace(/\n/g, ' | ').slice(0, 60));

  r = await callTool('read_file', { path: path.join(tmp, 'hello.txt') });
  check('read_file 支持绝对路径', r.result && r.result.includes('HELLO ASTRA'));

  r = await callTool('read_file', { path: 'no-such-file.txt' });
  check('read_file 不存在文件返回错误', Boolean(r.error));

  r = await callTool('wait', { ms: 120 });
  check('wait 工具生效', r.result && r.result.includes('120 毫秒'));

  r = await callTool('mouse_click', { x: 'abc', y: 1 });
  check('mouse_click 坐标非法时报错', Boolean(r.error));

  r = await callTool('mouse_drag', { from_x: 'a', from_y: 1, to_x: 2, to_y: 2 });
  check('mouse_drag 坐标非法时报错', Boolean(r.error));

  r = await callTool('update_todos', { todos: [{ content: '第一步', status: 'completed' }, { content: '第二步', status: 'in_progress' }] });
  check('update_todos 返回规范化清单', Array.isArray(r.todos) && r.todos.length === 2 && r.todos[1].status === 'in_progress' && /已完成 1 项/.test(r.result || ''), r.result);

  r = await callTool('list_backups', { path: 'hello.txt' });
  check('list_backups 列出文件修改快照', r.result && r.result.includes('hello.txt'));

  r = await callTool('undo_file', { path: 'hello.txt' });
  const restored = fs.readFileSync(path.join(tmp, 'hello.txt'), 'utf8');
  check('undo_file 还原到修改前内容', r.result && restored.includes('hello world') && !restored.includes('HELLO ASTRA'), r.result);

  r = await callTool('undo_file', { path: 'nested/new.txt' });
  check('undo_file 撤销新建文件（删除该文件）', r.result && !fs.existsSync(path.join(tmp, 'nested', 'new.txt')), r.result);

  // 项目记忆
  let memRes = await fetch(`${base}/api/memory`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace: tmp, content: '项目使用 Node 18，不要引入第三方依赖' }),
  });
  let memGet = await (await fetch(`${base}/api/memory?workspace=${encodeURIComponent(tmp)}`)).json();
  check('项目记忆 AGENTS.md 可保存并读取', memRes.ok && memGet.exists && memGet.content.includes('Node 18'));

  // 操作日志
  let auditData = await (await fetch(`${base}/api/audit?limit=100`)).json();
  check('操作日志记录了工具调用', Array.isArray(auditData.entries) && auditData.entries.some((e) => e.name === 'run_command' && e.ok));

  // 防跨站调用：外部 Origin 被拒绝，本机 Origin 放行
  let evilRes = await fetch(`${base}/api/tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
    body: JSON.stringify({ name: 'wait', args: { ms: 50 }, workspace: tmp }),
  });
  let goodRes = await fetch(`${base}/api/tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ name: 'wait', args: { ms: 50 }, workspace: tmp }),
  });
  check('只允许本机页面调用 /api/tool（Origin 校验 + Content-Type 校验）', evilRes.status === 403 && goodRes.ok, `evil=${evilRes.status} good=${goodRes.status}`);

  if (info.platform === 'darwin' || info.platform === 'win32') {
    r = await callTool('screenshot', {});
    const shotOk = Array.isArray(r.images) && r.images.length === 1 && /^image\//.test(r.images[0].mime) && r.images[0].data.length > 1000 && /(\d+)x(\d+)/.test(r.result || '');
    check('screenshot 返回压缩截图与尺寸（画质/权限不足时视为跳过）', shotOk, r.error ? r.error.slice(0, 60) : (r.result || '').slice(0, 50));
    if (shotOk) {
      const size = Buffer.from(r.images[0].data, 'base64').length;
      check('screenshot 图片大小合理（< 1.5MB）', size > 1000 && size < 1500 * 1024, `${(size / 1024).toFixed(0)} KB`);
    }
  } else {
    console.log('  （非 macOS/Windows，跳过截图测试）');
  }

  /* ------------------ OpenAI 兼容（非流式） ------------------ */
  const openaiProvider = {
    type: 'openai',
    baseUrl: `http://127.0.0.1:${mockOpenAI.port}/v1`,
    apiKey: 'test-key',
    model: 'mock-model',
  };

  let r1 = await fetch(`${base}/api/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: openaiProvider, system: 'test', messages: [{ role: 'user', content: 'hi' }], tools: [] }),
  });
  let d1 = await r1.json();
  check('OpenAI 兼容：返回 toolCalls', r1.ok && d1.toolCalls && d1.toolCalls[0].name === 'list_dir' && d1.toolCalls[0].arguments.path === '.');

  const openaiMsgs = [
    { role: 'user', content: '看看目录' },
    { role: 'assistant', content: '我先列一下目录', toolCalls: d1.toolCalls },
    { role: 'tool', toolCallId: d1.toolCalls[0].id, name: 'list_dir', content: 'd sub/\n- hello.txt' },
  ];
  let r2 = await fetch(`${base}/api/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: openaiProvider, system: 'test', messages: openaiMsgs, tools: toolsData.tools }),
  });
  let d2 = await r2.json();
  check('OpenAI 兼容：工具结果回传后返回文本', r2.ok && (d2.text || '').startsWith('完成'), d2.text);
  check('OpenAI 兼容：system 与 tools 格式正确', openaiSawSystemTool);

  /* ------------------ OpenAI 兼容（流式） ------------------ */
  let s1 = await postSSE(`${base}/api/llm/stream`, {
    provider: openaiProvider,
    system: 'test',
    messages: [{ role: 'user', content: '看看目录' }],
    tools: toolsData.tools,
  });
  const s1Text = s1.events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
  const s1Done = s1.events.find((e) => e.type === 'done');
  check('流式 OpenAI：文本增量拼接正确', s1Text === '我先看看目录', s1Text);
  check('流式 OpenAI：增量解析 tool_calls 参数', s1Done && s1Done.toolCalls.length === 1 && s1Done.toolCalls[0].id === 'call_s1' && s1Done.toolCalls[0].arguments.path === '.', JSON.stringify(s1Done && s1Done.toolCalls));

  let s2 = await postSSE(`${base}/api/llm/stream`, {
    provider: openaiProvider,
    system: 'test',
    messages: [
      { role: 'user', content: '看看目录' },
      { role: 'assistant', content: '我先看看目录', toolCalls: s1Done.toolCalls },
      { role: 'tool', toolCallId: 'call_s1', name: 'list_dir', content: 'd sub/\n- hello.txt' },
    ],
    tools: toolsData.tools,
  });
  const s2Done = s2.events.find((e) => e.type === 'done');
  check('流式 OpenAI：带工具结果后返回最终文本', s2Done && s2Done.text.startsWith('流式完成：'), s2Done && s2Done.text);

  // 错误 Key 的流式错误事件
  let sErr = await postSSE(`${base}/api/llm/stream`, {
    provider: { ...openaiProvider, apiKey: 'bad' },
    system: 't',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
  });
  const errEv = sErr.events.find((e) => e.type === 'error');
  check('流式错误 Key：返回 error 事件并透传原因', Boolean(errEv && /invalid api key/.test(errEv.error)), errEv && errEv.error);

  // 非流式错误 Key
  let r3 = await fetch(`${base}/api/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: { ...openaiProvider, apiKey: 'bad' }, system: 't', messages: [{ role: 'user', content: 'hi' }], tools: [] }),
  });
  let d3 = await r3.json();
  check('非流式错误 Key：返回可读的错误信息', r3.status === 502 && /invalid api key/.test(d3.error || ''), d3.error);

  /* ------------------ Anthropic ------------------ */
  const anthropicProvider = {
    type: 'anthropic',
    baseUrl: `http://127.0.0.1:${mockAnthropic.port}/v1`,
    apiKey: 'ak-test',
    model: 'claude-mock',
  };
  let a1 = await (await fetch(`${base}/api/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: anthropicProvider, system: 'test', messages: [{ role: 'user', content: '看看目录' }], tools: toolsData.tools }),
  })).json();
  check('Anthropic：解析 tool_use 块', a1.toolCalls && a1.toolCalls[0].id === 'toolu_1' && a1.toolCalls[0].arguments.path === '.', JSON.stringify(a1.toolCalls));
  const anthMsgs = [
    { role: 'user', content: '看看目录' },
    { role: 'assistant', content: '看看目录', toolCalls: a1.toolCalls },
    { role: 'tool', toolCallId: 'toolu_1', name: 'list_dir', content: 'd sub/\n- hello.txt' },
  ];
  let a2 = await (await fetch(`${base}/api/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: anthropicProvider, system: 'test', messages: anthMsgs, tools: toolsData.tools }),
  })).json();
  check('Anthropic：tool_result 回传后返回文本', a2.text === 'Anthropic 完成', a2.text);
  check('Anthropic：system/tools/header 格式正确', anthropicSawShape);

  // 带图片的 tool_result
  const anthImgMsgs = [
    { role: 'user', content: '截图' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'toolu_s', name: 'screenshot', arguments: {} }] },
    { role: 'tool', toolCallId: 'toolu_s', name: 'screenshot', content: '截图成功', images: [{ mime: 'image/jpeg', data: 'AAAA' }] },
  ];
  const aImg = await (await fetch(`${base}/api/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: anthropicProvider, system: 'test', messages: anthImgMsgs, tools: [] }),
  })).json();
  check('Anthropic：tool_result 可携带截图 image 块', anthropicSawImageInToolResult && aImg.text === 'Anthropic 完成');

  // 流式
  let as1 = await postSSE(`${base}/api/llm/stream`, {
    provider: anthropicProvider,
    system: 'test',
    messages: [{ role: 'user', content: '看看目录' }],
    tools: toolsData.tools,
  });
  const as1Text = as1.events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
  const as1Done = as1.events.find((e) => e.type === 'done');
  check('流式 Anthropic：文本增量拼接正确', as1Text === '看看目录', as1Text);
  check('流式 Anthropic：拼接 input_json_delta 参数', as1Done && as1Done.toolCalls.length === 1 && as1Done.toolCalls[0].id === 'toolu_s1' && as1Done.toolCalls[0].arguments.path === '.', JSON.stringify(as1Done && as1Done.toolCalls));

  let as2 = await postSSE(`${base}/api/llm/stream`, {
    provider: anthropicProvider,
    system: 'test',
    messages: [
      { role: 'user', content: '看看目录' },
      { role: 'assistant', content: '看看目录', toolCalls: as1Done.toolCalls },
      { role: 'tool', toolCallId: 'toolu_s1', name: 'list_dir', content: 'd sub/\n- hello.txt' },
    ],
    tools: toolsData.tools,
  });
  const as2Done = as2.events.find((e) => e.type === 'done');
  check('流式 Anthropic：带工具结果后返回最终文本', as2Done && as2Done.text === 'Anthropic 流式完成', as2Done && as2Done.text);

  /* ------------------ Gemini ------------------ */
  const geminiProvider = {
    type: 'gemini',
    baseUrl: `http://127.0.0.1:${mockGemini.port}/v1beta`,
    apiKey: 'gk-test',
    model: 'gemini-mock',
  };
  let g1 = await (await fetch(`${base}/api/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: geminiProvider, system: 'test', messages: [{ role: 'user', content: '看看目录' }], tools: toolsData.tools }),
  })).json();
  check('Gemini：解析 functionCall', g1.toolCalls && g1.toolCalls[0].name === 'list_dir' && g1.toolCalls[0].arguments.path === '.', JSON.stringify(g1.toolCalls));
  const gemMsgs = [
    { role: 'user', content: '看看目录' },
    { role: 'assistant', content: '', toolCalls: g1.toolCalls },
    { role: 'tool', toolCallId: g1.toolCalls[0].id, name: 'list_dir', content: 'd sub/\n- hello.txt' },
  ];
  let g2 = await (await fetch(`${base}/api/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: geminiProvider, system: 'test', messages: gemMsgs, tools: toolsData.tools }),
  })).json();
  check('Gemini：functionResponse 回传后返回文本', g2.text === 'Gemini 完成', g2.text);
  check('Gemini：systemInstruction/tools 格式正确', geminiSawShape);

  // 带图片的 functionResponse（inlineData）
  const gemImgMsgs = [
    { role: 'user', content: '截图' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'gem_x', name: 'screenshot', arguments: {} }] },
    { role: 'tool', toolCallId: 'gem_x', name: 'screenshot', content: '截图成功', images: [{ mime: 'image/jpeg', data: 'AAAA' }] },
  ];
  await fetch(`${base}/api/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: geminiProvider, system: 'test', messages: gemImgMsgs, tools: [] }),
  });
  check('Gemini：工具截图转换为 inlineData', geminiSawInlineData);

  // 流式
  let gs1 = await postSSE(`${base}/api/llm/stream`, {
    provider: geminiProvider,
    system: 'test',
    messages: [{ role: 'user', content: '看看目录' }],
    tools: toolsData.tools,
  });
  const gs1Text = gs1.events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
  const gs1Done = gs1.events.find((e) => e.type === 'done');
  check('流式 Gemini：文本增量拼接正确', gs1Text === '看看目录', gs1Text);
  check('流式 Gemini：解析 functionCall', gs1Done && gs1Done.toolCalls.length === 1 && gs1Done.toolCalls[0].name === 'list_dir' && gs1Done.toolCalls[0].arguments.path === '.', JSON.stringify(gs1Done && gs1Done.toolCalls));

  let gs2 = await postSSE(`${base}/api/llm/stream`, {
    provider: geminiProvider,
    system: 'test',
    messages: [
      { role: 'user', content: '看看目录' },
      { role: 'assistant', content: '', toolCalls: gs1Done.toolCalls },
      { role: 'tool', toolCallId: gs1Done.toolCalls[0].id, name: 'list_dir', content: 'd sub/\n- hello.txt' },
    ],
    tools: toolsData.tools,
  });
  const gs2Done = gs2.events.find((e) => e.type === 'done');
  check('流式 Gemini：带工具结果后返回最终文本', gs2Done && gs2Done.text === 'Gemini 流式完成', gs2Done && gs2Done.text);

  /* ------------------ 图片开关（vision=false） ------------------ */
  const noVisionProvider = { ...openaiProvider, vision: false };
  openaiSawImage = null;
  await fetch(`${base}/api/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: noVisionProvider,
      system: 't',
      messages: [
        { role: 'user', content: '截图' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'screenshot', arguments: {} }] },
        { role: 'tool', toolCallId: 'c1', name: 'screenshot', content: '截图成功', images: [{ mime: 'image/jpeg', data: 'AAAA' }] },
      ],
      tools: [],
    }),
  });
  check('vision=false 时不向模型发送图片', openaiSawImage === null);

  const visionProvider = { ...openaiProvider, vision: true };
  openaiSawImage = null;
  await fetch(`${base}/api/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: visionProvider,
      system: 't',
      messages: [
        { role: 'user', content: '截图' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'screenshot', arguments: {} }] },
        { role: 'tool', toolCallId: 'c1', name: 'screenshot', content: '截图成功', images: [{ mime: 'image/jpeg', data: 'AAAA' }] },
      ],
      tools: [],
    }),
  });
  check('vision=true 时工具截图以 image_url 发送', typeof openaiSawImage === 'string' && openaiSawImage.startsWith('data:image/jpeg;base64,AAAA'), String(openaiSawImage).slice(0, 40));

  /* ------------------ 内部转换函数单测 ------------------ */
  check(
    '内部转换：OpenAI 连续工具消息后合并一条图片 user 消息',
    (() => {
      const out = _internal.toOpenAIMessages('sys', [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'x', arguments: {} }] },
        { role: 'tool', toolCallId: '1', name: 'x', content: 'ok', images: [{ mime: 'image/png', data: 'QQ==' }] },
      ], true);
      return out.length === 5 && out[4].role === 'user' && out[4].content[1].type === 'image_url';
    })()
  );

  /* ------------------ 用户上传图片附件 ------------------ */
  openaiSawImage = null;
  await fetch(`${base}/api/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: visionProvider,
      system: 't',
      messages: [{ role: 'user', content: '看看这张图', images: [{ mime: 'image/png', data: 'QUJD' }] }],
      tools: [],
    }),
  });
  check('用户消息里的图片以 image_url 发送给 OpenAI 兼容模型', typeof openaiSawImage === 'string' && openaiSawImage.startsWith('data:image/png;base64,QUJD'), String(openaiSawImage).slice(0, 40));

  check(
    '内部转换：Anthropic / Gemini 用户图片附件格式正确',
    (() => {
      const a = _internal.toAnthropicMessages([{ role: 'user', content: 'x', images: [{ mime: 'image/png', data: 'QQ==' }] }], true);
      const g = _internal.toGeminiContents([{ role: 'user', content: 'x', images: [{ mime: 'image/png', data: 'QQ==' }] }], true);
      return (
        a[0].content.some((b) => b.type === 'image' && b.source.data === 'QQ==') &&
        g[0].parts.some((p) => p.inlineData && p.inlineData.data === 'QQ==')
      );
    })()
  );

  /* ------------------ MCP stdio 工具扩展 ------------------ */
  const mcpServerPath = path.join(tmp, 'mock-mcp.js');
  fs.writeFileSync(
    mcpServerPath,
    `let buf = '';
process.stdin.on('data', (c) => {
  buf += c.toString();
  let i;
  while ((i = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id == null) continue;
    if (m.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } } }) + '\\n');
    } else if (m.method === 'tools/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo', description: '回显文本', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } }) + '\\n');
    } else if (m.method === 'tools/call') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'mcp echo: ' + (m.params.arguments.text || '') }] } }) + '\\n');
    }
  }
});
`,
    'utf8'
  );
  const mcpCfgRes = await fetch(`${base}/api/mcp/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: { servers: { demo: { command: process.execPath, args: [mcpServerPath] } } } }),
  });
  const mcpCfg = await mcpCfgRes.json();
  check('MCP：配置保存后 Server 就绪并发现工具', mcpResOk(mcpCfg, 'demo', 'ready', 1), JSON.stringify(mcpCfg));
  const tools2 = await (await fetch(`${base}/api/tools`)).json();
  const mcpTool = (tools2.tools || []).find((t) => t.name === 'mcp__demo__echo');
  check('MCP：工具列表出现 mcp__demo__echo 且标记为高风险', Boolean(mcpTool && mcpTool.risky));
  const mcpCall = await fetch(`${base}/api/tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'mcp__demo__echo', args: { text: '你好' }, workspace: tmp }),
  }).then((x) => x.json());
  check('MCP：调用外部 stdio 工具返回结果', mcpCall.result === 'mcp echo: 你好', JSON.stringify(mcpCall));
  // 清空 MCP 配置，避免影响后续
  await fetch(`${base}/api/mcp/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: { servers: {} } }),
  });

  /* ------------------ v0.4 文档读写（docx / xlsx） ------------------ */
  const tool = async (name, args) => (await fetch(`${base}/api/tool`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, args, workspace: tmp }) })).json();

  const docxPath = path.join(tmp, '报告.docx');
  const docW1 = await tool('create_document', { path: docxPath, content: '# 季度报告\n\n这是第一段，包含**重点**。\n\n- 要点一\n- 要点二', format: 'docx' });
  check('create_document 生成 docx 成功', Boolean(docW1.result) && fs.existsSync(docxPath) && fs.statSync(docxPath).size > 500, JSON.stringify(docW1).slice(0, 120));
  const docR1 = await tool('read_document', { path: docxPath });
  check('read_document 读取 docx 纯文本正确', typeof docR1.result === 'string' && docR1.result.includes('季度报告') && docR1.result.includes('要点一'), String(docR1.result).slice(0, 120));

  const xlsxPath = path.join(tmp, '数据.xlsx');
  const xlsW2 = await tool('create_document', { path: xlsxPath, content: '姓名\t分数\n张三\t95\n李四\t88', format: 'xlsx' });
  check('create_document 生成 xlsx 成功', Boolean(xlsW2.result) && fs.existsSync(xlsxPath) && fs.statSync(xlsxPath).size > 500, JSON.stringify(xlsW2).slice(0, 120));
  const xlsR2 = await tool('read_document', { path: xlsxPath });
  check('read_document 读取 xlsx 表格为 TSV', typeof xlsR2.result === 'string' && xlsR2.result.includes('张三') && xlsR2.result.includes('88'), String(xlsR2.result).slice(0, 120));

  const txtPath = path.join(tmp, '说明.txt');
  fs.writeFileSync(txtPath, '纯文本内容 123', 'utf8');
  const txtR3 = await tool('read_document', { path: txtPath });
  check('read_document 读取纯文本文件', typeof txtR3.result === 'string' && txtR3.result.includes('纯文本内容 123'));

  const ovW3 = await tool('write_file', { path: docxPath, content: '覆盖前会被快照' });
  const bkList = await tool('list_backups', {});
  check('create_document 的 docx 被覆盖前有快照备份', Boolean(ovW3.result) && typeof bkList.result === 'string' && bkList.result.includes(docxPath), String(bkList.result).slice(0, 160));

  if (process.platform === 'darwin') {
    const pdfPath = path.join(tmp, '测试.pdf');
    const pdfW4 = await tool('create_document', { path: pdfPath, content: '# PDF 标题\n\n这是一份测试 PDF 文档。', format: 'pdf' });
    if (pdfW4.result && fs.existsSync(pdfPath)) {
      const pdfR4 = await tool('read_document', { path: pdfPath });
      check('create_document 生成 pdf 并可读取文本', typeof pdfR4.result === 'string' && (pdfR4.result.includes('PDF') || pdfR4.result.includes('测试')), String(pdfR4.result).slice(0, 120));
    } else {
      console.log('  （跳过 PDF 测试：' + JSON.stringify(pdfW4).slice(0, 100) + '）');
    }
  }

  /* ------------------ 收尾 ------------------ */
  app.kill();
  await new Promise((r) => setTimeout(r, 200));
  mockOpenAI.srv.close();
  mockAnthropic.srv.close();
  mockGemini.srv.close();
  fs.rmSync(tmp, { recursive: true, force: true });

  const failed = results.filter((x) => !x.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    console.error('失败项：', failed.map((f) => f.name).join('；'));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});