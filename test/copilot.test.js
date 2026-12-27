'use strict';

// GitHub Copilot 官方账号授权接入测试（使用本地 fetch mock，不访问外网）
const assert = require('assert');
const providers = require('../src/providers');

let calls = [];
let pollCount = 0;
let tokenExchangeCount = 0;
let chatCount = 0;

function jsonResponse(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { 'content-type': 'application/json' } });
}

global.fetch = async (url, options) => {
  const u = String(url);
  const opt = options || {};
  const headers = opt.headers || {};
  const body = opt.body ? JSON.parse(opt.body) : null;
  calls.push({ url: u, method: opt.method || 'GET', headers, body });

  if (u === 'https://github.com/login/device/code') {
    return jsonResponse({
      device_code: 'dev_code_1',
      user_code: 'ABCD-1234',
      verification_uri: 'https://github.com/login/device',
      verification_uri_complete: 'https://github.com/login/device?user_code=ABCD-1234',
      expires_in: 900,
      interval: 5,
    });
  }
  if (u === 'https://github.com/login/oauth/access_token') {
    pollCount += 1;
    if (pollCount === 1) return jsonResponse({ error: 'authorization_pending' });
    if (pollCount === 2) return jsonResponse({ error: 'slow_down', interval: 7 });
    return jsonResponse({ access_token: 'ghu_test_token', token_type: 'bearer', scope: 'read:user' });
  }
  if (u === 'https://api.github.com/user') {
    assert.ok(/^token (ghu_|gho_|ghp_|github_pat_)/.test(String(headers.authorization)), '账户查询必须携带 GitHub 令牌');
    return jsonResponse({ login: 'mona', name: 'Mona Lisa Octocat' });
  }
  if (u === 'https://api.github.com/copilot_internal/v2/token') {
    tokenExchangeCount += 1;
    assert.strictEqual(headers.authorization, 'token ghu_test_token');
    // 企业 Copilot 策略校验编辑器最低版本，上报的版本号必须保持跟随 VS Code 稳定版更新
    const evMatch = /^vscode\/(\d+)\.(\d+)\.(\d+)$/.exec(String(headers['editor-version']));
    assert.ok(evMatch && (Number(evMatch[1]) > 1 || Number(evMatch[2]) >= 110), 'editor-version 需为较新的 VS Code 版本（>=1.110），实际：' + headers['editor-version']);
    assert.strictEqual(headers['x-github-api-version'], '2025-04-01');
    return jsonResponse({
      token: 'tid=abc;proxy-ep=proxy.individual.githubcopilot.com;exp=9999999999',
      refresh_in: 1800,
      expires_at: Math.floor(Date.now() / 1000) + 1800,
    });
  }
  if (u === 'https://api.individual.githubcopilot.com/models') {
    assert.strictEqual(headers.Authorization, 'Bearer tid=abc;proxy-ep=proxy.individual.githubcopilot.com;exp=9999999999');
    assert.strictEqual(headers['copilot-integration-id'], 'vscode-chat');
    return jsonResponse({ data: [{ id: 'gpt-6.3-astra' }, { id: 'claude-sonnet-4-6' }, { id: 'gpt-6.3-astra' }] });
  }
  if (u === 'https://api.individual.githubcopilot.com/chat/completions') {
    chatCount += 1;
    if (body && body.model === 'gpt-9-locked') {
      // 模拟服务端：该模型仅支持 Responses API，拒绝 /chat/completions
      return jsonResponse({ error: { message: 'model "gpt-9-locked" is not accessible via the /chat/completions endpoint' } }, 400);
    }
    if (body && body.model === 'gpt-6.3-novision') {
      // 模拟企业 Copilot 策略：视觉被禁用，带 copilot-vision-request 头就拒绝
      if (headers['copilot-vision-request'] === 'true') {
        return jsonResponse({ error: { message: 'Vision has been disabled for your enterprise, organization, or user.' } }, 400);
      }
      if (body.stream) {
        const sse =
          'data: {"choices":[{"delta":{"content":"你"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n' +
          'data: [DONE]\n\n';
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return jsonResponse({
        choices: [{ message: { role: 'assistant', content: 'pong-novision' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    }
    if (body && body.stream) {
      const sse =
        'data: {"choices":[{"delta":{"content":"你"}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return jsonResponse({
      choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  }
  if (u === 'https://api.individual.githubcopilot.com/responses') {
    assert.strictEqual(headers.Authorization.startsWith('Bearer tid=abc;'), true);
    assert.strictEqual(headers['copilot-integration-id'], 'vscode-chat');
    if (body && body.stream) {
      const sse =
        'data: {"type":"response.output_text.delta","delta":"你"}\n\n' +
        'data: {"type":"response.output_text.delta","delta":"好"}\n\n' +
        'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"你好"}]},{"type":"function_call","call_id":"call_x","name":"list_dir","arguments":"{}"}],"usage":{"input_tokens":2,"output_tokens":3}}}\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return jsonResponse({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'pong-responses' }] }],
      usage: { input_tokens: 1, output_tokens: 2 },
    });
  }
  throw new Error('unexpected URL: ' + u);
};

(async () => {
  console.log('GitHub Copilot official auth tests');

  // 1) 基础工具函数
  assert.strictEqual(
    providers._internal.copilotBaseFromTokenPayload({ endpoints: { api: 'https://example.test/v1/' } }, ''),
    'https://example.test/v1'
  );
  assert.strictEqual(providers._internal.copilotBaseFromTokenPayload({}, 'tid=x;proxy-ep=proxy.business.githubcopilot.com;'), 'https://api.business.githubcopilot.com');
  assert.strictEqual(providers._internal.copilotBaseFromTokenPayload({}, ''), 'https://api.githubcopilot.com');
  console.log('  ✓ Copilot Base URL 解析（endpoints / proxy-ep / 默认）');

  // 2) 没有令牌时给出明确登录提示，不发请求
  const before = calls.length;
  await assert.rejects(
    () => providers.copilot.getAuth({ type: 'copilot', apiKey: '' }),
    /需要先登录 GitHub 账号授权/
  );
  await assert.rejects(
    () => providers.chat({ type: 'copilot', apiKey: '', model: 'gpt-6.3-astra' }, '', [{ role: 'user', content: 'hi' }], null),
    /需要先登录 GitHub 账号授权/
  );
  assert.strictEqual(calls.length, before, '缺少令牌时不应发出网络请求');
  console.log('  ✓ 未授权时提示先登录 GitHub');

  // 3) Device Flow：start / poll pending / slow_down / authorized
  const dev = await providers.copilot.startDeviceFlow();
  assert.strictEqual(dev.device_code, 'dev_code_1');
  assert.strictEqual(dev.user_code, 'ABCD-1234');
  assert.strictEqual(dev.verification_uri, 'https://github.com/login/device');
  const devReq = calls.find((c) => c.url === 'https://github.com/login/device/code');
  assert.strictEqual(devReq.headers.Accept, 'application/json');
  assert.strictEqual(devReq.body.client_id, 'Iv1.b507a08c87ecfe98');
  assert.strictEqual(devReq.body.scope, 'read:user');

  const p1 = await providers.copilot.pollDeviceFlow('dev_code_1');
  assert.deepStrictEqual(p1, { status: 'pending', interval: 5 });
  const p2 = await providers.copilot.pollDeviceFlow('dev_code_1');
  assert.strictEqual(p2.status, 'pending');
  assert.ok(p2.interval > 5, 'slow_down 应增大轮询间隔');
  const p3 = await providers.copilot.pollDeviceFlow('dev_code_1');
  assert.strictEqual(p3.status, 'authorized');
  assert.strictEqual(p3.token, 'ghu_test_token');
  const pollReq = calls.filter((c) => c.url === 'https://github.com/login/oauth/access_token')[0];
  assert.strictEqual(pollReq.body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
  assert.strictEqual(pollReq.body.device_code, 'dev_code_1');
  console.log('  ✓ Device Flow 设备码 / 轮询 pending / slow_down / authorized');

  // 4) 拉取官方模型列表（自动用 GitHub token 换 Copilot Token）
  const provider = { type: 'copilot', apiKey: 'ghu_test_token', model: 'gpt-6.3-astra', vision: true };
  const models = await providers.copilot.listModels(provider);
  assert.deepStrictEqual(models, ['gpt-6.3-astra', 'claude-sonnet-4-6']);
  assert.strictEqual(tokenExchangeCount, 1);
  assert.ok(!calls.some((c) => c.url.includes('localhost') || c.url.includes('127.0.0.1')), '不应访问本地代理地址');
  console.log('  ✓ 拉取官方模型列表并去重（不走 localhost:4141）');

  // 5) 非流式聊天：官方端点 + Copilot 请求头 + 短效 Token 缓存
  const out = await providers.chat(provider, '系统提示', [{ role: 'user', content: 'ping' }], [{ name: 'list_dir', description: '列目录', parameters: { type: 'object', properties: {} } }]);
  assert.strictEqual(out.text, 'pong');
  assert.strictEqual(out.usage.prompt_tokens, 1);
  assert.strictEqual(tokenExchangeCount, 1, 'Copilot Token 应命中缓存');
  const chatReq = calls.filter((c) => c.url.endsWith('/chat/completions'))[0];
  assert.strictEqual(chatReq.url, 'https://api.individual.githubcopilot.com/chat/completions');
  assert.strictEqual(chatReq.headers.Authorization.startsWith('Bearer tid=abc;'), true);
  assert.strictEqual(chatReq.headers['copilot-integration-id'], 'vscode-chat');
  assert.strictEqual(chatReq.headers['openai-intent'], 'conversation-panel');
  assert.strictEqual(chatReq.headers['copilot-vision-request'], 'true');
  assert.strictEqual(chatReq.body.model, 'gpt-6.3-astra');
  assert.ok(Array.isArray(chatReq.body.tools) && chatReq.body.tools[0].type === 'function');
  console.log('  ✓ 非流式聊天走官方端点并携带 Copilot 请求头（Token 缓存生效）');

  // 6) 流式聊天：SSE 增量拼接 + vision=false 不发送 copilot-vision-request
  let streamed = '';
  const streamOut = await providers.chatStream({ ...provider, vision: false }, '', [{ role: 'user', content: 'hi' }], null, (d) => (streamed += d));
  assert.strictEqual(streamOut.text, '你好');
  assert.strictEqual(streamed, '你好');
  const streamReq = calls.filter((c) => c.url.endsWith('/chat/completions'))[chatCount - 1];
  assert.strictEqual(streamReq.body.stream, true);
  assert.strictEqual(streamReq.headers['copilot-vision-request'], undefined);
  console.log('  ✓ 流式 SSE 聊天正常，vision=false 时不带视觉请求头');

  // 7) 纯函数：统一消息 → Responses API input（含图片与工具链）
  const conv = providers._internal.toCopilotResponsesInput(
    [
      { role: 'user', content: '看图' },
      { role: 'assistant', content: '好的', toolCalls: [{ id: 't1', name: 'shot', arguments: { a: 1 } }] },
      { role: 'tool', toolCallId: 't1', content: 'done', images: [{ mime: 'image/png', data: 'QUJD' }] },
    ],
    true
  );
  assert.strictEqual(conv[0].role, 'user');
  assert.strictEqual(conv[0].content[0].type, 'input_text');
  assert.strictEqual(conv[1].role, 'assistant');
  assert.strictEqual(conv[1].content[0].type, 'output_text');
  assert.strictEqual(conv[2].type, 'function_call');
  assert.strictEqual(conv[2].call_id, 't1');
  assert.strictEqual(conv[2].arguments, '{"a":1}');
  assert.strictEqual(conv[3].type, 'function_call_output');
  assert.strictEqual(conv[3].call_id, 't1');
  assert.strictEqual(conv[3].output, 'done');
  assert.strictEqual(conv[4].role, 'user');
  assert.strictEqual(conv[4].content[0].text, '（以上工具返回了截图，请查看图片。）');
  assert.strictEqual(conv[4].content[1].type, 'input_image');
  assert.strictEqual(conv[4].content[1].image_url, 'data:image/png;base64,QUJD');
  console.log('  ✓ 统一消息 → Responses API input 转换（用户/助手/工具调用/工具结果/截图）');

  // 8) Responses API 请求体与输出解析
  const rbody = providers._internal.copilotResponsesBody(
    { model: 'gpt-5.3-codex', maxTokens: 4096 },
    'sys',
    [{ role: 'user', content: 'hi' }],
    [{ name: 'f', description: 'd', parameters: { type: 'object' } }],
    false
  );
  assert.strictEqual(rbody.model, 'gpt-5.3-codex');
  assert.strictEqual(rbody.instructions, 'sys');
  assert.strictEqual(rbody.max_output_tokens, 4096);
  assert.strictEqual(rbody.stream, false);
  assert.deepStrictEqual(rbody.tools, [{ type: 'function', name: 'f', description: 'd', parameters: { type: 'object' } }]);
  const rParsed = providers._internal.parseCopilotResponsesOutput({
    output: [
      { type: 'message', content: [{ type: 'output_text', text: 'A' }, { type: 'output_text', text: 'B' }] },
      { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{"x":1}' },
    ],
  });
  assert.strictEqual(rParsed.text, 'AB');
  assert.strictEqual(rParsed.toolCalls[0].id, 'c1');
  assert.deepStrictEqual(rParsed.toolCalls[0].arguments, { x: 1 });
  assert.ok(providers._internal.usesCopilotResponsesApi('gpt-5.3-codex'));
  assert.ok(!providers._internal.usesCopilotResponsesApi('gpt-6.3-astra'));
  assert.ok(
    providers._internal.isResponsesEndpointError(new Error('model "gpt-5.3-codex" is not accessible via the /chat/completions endpoint'))
  );
  console.log('  ✓ Responses API 请求体 / 输出解析 / codex 模型识别 / 改道错误识别');

  // 9) codex 模型直接走 /responses，不先撞 /chat/completions
  const codexOut = await providers.chat(
    { type: 'copilot', apiKey: 'ghu_test_token', model: 'gpt-5.3-codex' },
    '',
    [{ role: 'user', content: 'ping' }],
    null
  );
  assert.strictEqual(codexOut.text, 'pong-responses');
  assert.ok(
    calls.some((c) => c.url.endsWith('/responses') && c.body && c.body.model === 'gpt-5.3-codex'),
    'codex 模型应请求 /responses'
  );
  assert.ok(
    !calls.some((c) => c.url.endsWith('/chat/completions') && c.body && c.body.model === 'gpt-5.3-codex'),
    'codex 模型不应请求 /chat/completions'
  );
  console.log('  ✓ codex 模型直接路由到 /responses');

  // 10) /chat/completions 被拒（not accessible）→ 自动改道 /responses
  const fb = await providers.chat(
    { type: 'copilot', apiKey: 'ghu_test_token', model: 'gpt-9-locked' },
    '',
    [{ role: 'user', content: 'ping' }],
    null
  );
  assert.strictEqual(fb.text, 'pong-responses');
  assert.ok(calls.some((c) => c.url.endsWith('/responses') && c.body && c.body.model === 'gpt-9-locked'));
  console.log('  ✓ chat/completions 被拒时自动改走 /responses');

  // 11) 流式 /responses：SSE 增量 + response.completed 结构化输出
  let sr = '';
  const sOut = await providers.chatStream(
    { type: 'copilot', apiKey: 'ghu_test_token', model: 'gpt-5.3-codex' },
    '',
    [{ role: 'user', content: 'hi' }],
    null,
    (d) => (sr += d)
  );
  assert.strictEqual(sOut.text, '你好');
  assert.strictEqual(sr, '你好');
  assert.strictEqual(sOut.toolCalls[0].name, 'list_dir');
  assert.strictEqual(sOut.usage.output_tokens, 3);
  console.log('  ✓ 流式 Responses API（文本增量 + function_call + usage）');

  // 12) Vision 被企业策略禁用 → 自动剥图重试并缓存状态
  const novisionCalls = () => calls.filter((c) => c.url.endsWith('/chat/completions') && c.body && c.body.model === 'gpt-6.3-novision');
  const novision = { type: 'copilot', apiKey: 'ghu_test_token', model: 'gpt-6.3-novision', vision: true };
  const nvOut = await providers.chat(
    novision,
    '',
    [{ role: 'user', content: '看这张图', images: [{ mime: 'image/png', data: 'QUJD' }] }],
    null
  );
  assert.strictEqual(nvOut.text, 'pong-novision', '剥图重试后应成功');
  const nvReqs = novisionCalls();
  assert.strictEqual(nvReqs.length, 2, '应恰好发起两次请求（带图失败 + 剥图成功），实际 ' + nvReqs.length);
  assert.strictEqual(nvReqs[0].headers['copilot-vision-request'], 'true');
  assert.ok(Array.isArray(nvReqs[0].body.messages[0].content), '第一次请求应包含图片内容');
  assert.strictEqual(nvReqs[1].headers['copilot-vision-request'], undefined, '重试不应再带视觉请求头');
  assert.strictEqual(nvReqs[1].body.messages[0].content, '看这张图', '重试应剥离图片');
  console.log('  ✓ Vision 被禁用 → 自动剥图重试成功（请求头与图片内容均已剥离）');

  // 13) 状态缓存后，后续流式请求直接不带图不发视觉头
  let nvStream = '';
  const nvStreamOut = await providers.chatStream(novision, '', [{ role: 'user', content: 'hi' }], null, (d) => (nvStream += d));
  assert.strictEqual(nvStreamOut.text, '你好');
  const nvLast = novisionCalls()[novisionCalls().length - 1];
  assert.strictEqual(nvLast.body.stream, true);
  assert.strictEqual(nvLast.headers['copilot-vision-request'], undefined);
  assert.ok(providers._internal.isVisionDisabledError(new Error('Vision has been disabled for your enterprise, organization, or user.')));
  assert.strictEqual(providers._internal.copilotVisionDisabled(novision), true);
  console.log('  ✓ Vision 禁用状态已缓存（后续请求不再带图 / 发视觉头）');

  // 多账户接入：同一应用可登录多个 GitHub 账号，按账户身份区分
  const acc = await providers.copilot.whoAmI('ghu_test_token');
  assert.ok(acc && acc.login === 'mona' && acc.name === 'Mona Lisa Octocat', 'whoAmI 返回 GitHub 账户身份');
  const accCached = await providers.copilot.whoAmI('ghu_test_token');
  assert.strictEqual(accCached.login, 'mona', '同一令牌二次查询走缓存');
  assert.strictEqual(await providers.copilot.whoAmI(''), null, '空令牌直接返回 null');
  console.log('  ✓ 多账户：GitHub 账户身份查询（whoAmI + 缓存 + 空令牌）');

  // 配额 / 鉴权 / 限流类错误：不再继续兜底切换到其他账号
  const Q = providers._internal.isQuotaError;
  assert.ok(Q({ status: 402, message: '余额不足' }));
  assert.ok(Q({ status: 403, message: 'Forbidden' }));
  assert.ok(Q({ status: 429, message: 'rate limit' }));
  assert.ok(Q({ status: 401, message: 'unauthorized' }));
  assert.ok(Q({ message: '余额不足或无可用资源包,请充值' }));
  assert.ok(Q({ message: 'insufficient balance' }));
  assert.strictEqual(Q({ status: 500, message: 'internal error' }), false);
  assert.strictEqual(Q({ message: '请求超时，请检查网络' }), false);
  console.log('  ✓ 配额/鉴权/限流错误识别为不可切换');

  console.log('Copilot 官方授权测试全部通过');
})().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
