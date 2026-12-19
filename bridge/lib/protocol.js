'use strict';

const engineApi = require('./engine');
const { VERSION } = engineApi;

const VERIFY_SCHEMA = {
  type: 'object',
  description: '断言条件：{contains, not_contains, app, element_exists, element_gone, window_changed, min_elements, ocr_contains, ocr_not_contains, screenshot_changed, element_attr, focused_title, timeout_ms}',
  properties: {
    contains: { type: 'string' },
    not_contains: { type: 'string' },
    app: { type: 'string' },
    element_exists: {},
    element_gone: {},
    not_element_exists: {},
    window_changed: { type: 'boolean' },
    min_elements: { type: 'integer' },
    ocr_contains: { type: 'string' },
    ocr_not_contains: { type: 'string' },
    screenshot_changed: { type: 'boolean' },
    pixel_diff: { type: 'boolean' },
    focused_title: { type: 'string' },
    element_attr: { type: 'object' },
    timeout_ms: { type: 'integer' },
  },
};

const TOOLS = [
  {
    name: 'observe',
    description:
      '读取目标电脑应用/窗口的当前状态：一次调用返回应用/窗口信息、带序号的无障碍控件树（macOS Accessibility / Windows UI Automation）、窗口列表、窗口截图（默认）、可选 OCR 文字与 OCR 坐标框。默认读取当前前台应用；传 app 可在后台读取指定应用，不切换前台、不移动真实鼠标。控件树首读为空会自动重试并降级截图+OCR。拿到 observation 后用 act 一次提交完整计划。',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: '可选：目标应用名称、进程名或 bundle id（如 "Calculator"、"notepad"、"Safari"），不传则读取当前前台应用' },
        window: { type: 'string', description: '可选：多窗口时指定目标窗口（窗口 id、序号、或标题片段）；传 "list" 只列出该应用所有窗口' },
        list_windows: { type: 'boolean', description: '是否在结果中列出目标应用的所有窗口（含隐藏/其他桌面），默认 false' },
        include_screenshot: { type: 'boolean', description: '是否返回目标窗口截图，默认 true' },
        include_elements: { type: 'boolean', description: '是否返回无障碍控件树，默认 true' },
        max_elements: { type: 'integer', description: '最多返回控件数，默认 80，范围 10-300' },
        offset: { type: 'integer', description: '控件分页起始序号，默认 0' },
        interactive_only: { type: 'boolean', description: '只返回可交互控件（按钮/输入框/菜单等），默认 false' },
        fields: { type: 'array', items: { type: 'string' }, description: '可选：只保留这些控件字段（如 ["role","title","value","x","y","w","h"]）减少返回体积' },
        ocr: { type: 'boolean', description: '是否返回 OCR 文字及 OCR 坐标框（用于 click_text 按文字点击），默认 false' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'act',
    description:
      '一次调用执行完整操作计划（steps 数组），本地逐步执行、等待和校验，只返回一次汇总结果。支持 click / click_text（OCR 文字点击）/ double_click / right_click / type（mode: replace|append|clear）/ key / scroll / drag / wait / wait_for（条件等待）/ open_app / activate / verify。macOS 默认后台模式（AX + 定向事件到目标 PID，不移动真实鼠标、不抢焦点）；Windows 使用 UI Automation + 窗口级截图 + PostMessage。每一步后刷新控件树本地校验，verify 支持超时重试；失败自动附当前截图与最新控件树。同一时间只允许一个 act 执行，其他会排队或返回占用提示。',
    inputSchema: {
      type: 'object',
      properties: {
        observation_id: { type: 'string', description: '可选：observe 返回的 observation_id；不传用最近一次 observe' },
        app: { type: 'string', description: '可选：目标应用名称；不传沿用观察到的应用或当前前台应用' },
        window: { type: 'string', description: '可选：指定目标窗口（id/序号/标题片段），覆盖 observe 的窗口' },
        background: { type: 'boolean', description: '是否后台静默执行（macOS/Windows 默认 true）' },
        fallback_foreground: { type: 'boolean', description: '后台动作失败时是否自动退回前台操作，默认 false' },
        dry_run: { type: 'boolean', description: '只校验计划与解析坐标，不实际执行，默认 false' },
        approve: { type: 'boolean', description: '开启危险动作审批时，确认后传 true 执行含危险步骤的计划' },
        verify: { type: 'boolean', description: '每步执行后是否本地刷新控件树校验，默认 true' },
        verify_timeout_ms: { type: 'integer', description: '步骤 verify 断言的超时重试时长，默认 1200' },
        settle_ms: { type: 'integer', description: '每步后等待界面稳定的毫秒数，默认 120' },
        stop_on_error: { type: 'boolean', description: '某步失败后是否停止后续步骤，默认 true' },
        include_screenshot: { type: 'boolean', description: '结束后是否返回最终截图，默认 false（失败时仍自动附诊断截图）' },
        include_diagnostics: { type: 'boolean', description: '失败时是否附带最新控件树与截图，默认 true' },
        lock_timeout_ms: { type: 'integer', description: '其他任务占用操作锁时最长排队等待毫秒数，默认 30000' },
        coord_space: { type: 'string', enum: ['screen', 'image'], description: '默认坐标空间，screen（整屏坐标，默认）或 image（observe 截图内坐标）' },
        steps: {
          type: 'array',
          description: '按顺序执行的操作列表，最多 60 步',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', description: 'click | click_text | double_click | right_click | type | key | scroll | drag | wait | wait_for | open_app | activate | verify' },
              element: { description: '来自 observe 的控件序号（数字）、对象选择器 {role:"Button", title:"OK"}、文本匹配，或 {ocr_text:"..."}；click_text 请直接用 text/ocr_text' },
              ocr_text: { type: 'string', description: '按 OCR 文字点击：匹配最近一次 observe（ocr:true）或当前截图 OCR 中的文字' },
              role: { type: 'string', description: '按控件角色查找，如 Button / TextField / TextArea / MenuItem' },
              title: { type: 'string', description: '按控件标题/文本匹配（模糊）' },
              x: { type: 'number', description: '整屏横坐标（或 coord:"image" 时的截图坐标）' },
              y: { type: 'number', description: '整屏纵坐标（或 coord:"image" 时的截图坐标）' },
              coord: { type: 'string', enum: ['screen', 'image'], description: '本步坐标空间' },
              button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标按键' },
              count: { type: 'integer', description: '点击次数 1-3' },
              text: { type: 'string', description: 'type 操作要输入的文字；click_text 时为目标文字' },
              mode: { type: 'string', enum: ['replace', 'append', 'clear'], description: 'type 输入模式：replace 覆盖（默认）/ append 追加 / clear 清空' },
              keys: { type: 'string', description: 'key 操作，如 Return / Tab / cmd+c / ctrl+shift+t' },
              direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'scroll 方向' },
              amount: { type: 'integer', description: 'scroll 格数 1-50' },
              from_x: { type: 'number', description: 'drag 起点 x' },
              from_y: { type: 'number', description: 'drag 起点 y' },
              to_x: { type: 'number', description: 'drag 终点 x' },
              to_y: { type: 'number', description: 'drag 终点 y' },
              ms: { type: 'integer', description: 'wait 毫秒数 10-10000' },
              name: { type: 'string', description: 'open_app 要打开的应用名' },
              timeout_ms: { type: 'integer', description: 'wait_for / verify 的超时毫秒数（默认 wait_for 5000，verify 1000）' },
              interval_ms: { type: 'integer', description: 'wait_for 的轮询间隔，默认 180ms' },
              element_exists: {},
              element_gone: {},
              contains: { type: 'string' },
              not_contains: { type: 'string' },
              ocr_contains: { type: 'string' },
              ocr_not_contains: { type: 'string' },
              window_changed: { type: 'boolean' },
              screenshot_changed: { type: 'boolean' },
              min_elements: { type: 'integer' },
              background: { type: 'boolean', description: '本步覆盖后台/前台模式' },
              fallback_foreground: { type: 'boolean', description: '本步后台失败时退回前台' },
              click_first: { type: 'boolean', description: '前台 type 时是否先点击目标控件（默认 true）' },
              verify_input: { type: 'boolean', description: 'type 后是否用控件树校验输入内容，默认 true' },
              strict_input_verify: { type: 'boolean', description: '输入校验未读到内容时是否判定失败，默认 false' },
              dangerous: { type: 'boolean', description: '标记为危险操作（开启审批时需要 approve:true）' },
              verify: VERIFY_SCHEMA,
            },
            required: ['type'],
          },
        },
      },
      required: ['steps'],
      additionalProperties: true,
    },
  },
  {
    name: 'control',
    description: 'Astra Bridge 全局控制：stop 停止并阻止后续 act、resume 恢复、cancel 取消当前运行中的 act、status 查看操作锁/当前任务状态。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['stop', 'resume', 'cancel', 'status'], description: '控制动作' },
        reason: { type: 'string', description: '可选：停止/取消原因' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
];

const INSTRUCTIONS = [
  'Astra Bridge 是本地电脑操作基础设施（类似 OpenSkydive）：一个意图一次调用，主工具为 observe 和 act（另有 control 用于全局停止/取消/状态）。',
  '推荐流程：',
  '1) 先调用 observe（可传 app 指定后台应用、window 指定窗口；默认当前前台应用）获取控件序号、窗口位置、截图和 OCR 框；',
  '2) 在本地规划完整步骤，然后用一次 act 提交 steps 数组；act 会在本机逐步执行并本地校验，只返回一次结果；',
  '3) macOS/Windows 默认 background=true：click 走 AX/UIA 或定向事件，type 走 set-value（失败回退剪贴板粘贴并恢复），key/scroll 定向发送，不会移动真实鼠标或切换前台；双击/右键/拖拽也可后台执行；',
  '4) 需要前台键鼠时可给对应步骤加 background:false，或整体传 background:false；',
  '5) 优先用 element 序号或 {role,title} 选择器；界面变化后重新 observe；点击屏幕文字可用 {type:"click_text", text:"..."}（需先 observe ocr:true）；',
  '6) 条件等待用 {type:"wait_for", element_exists/contains/ocr_contains/window_changed/screenshot_changed..., timeout_ms}；每步 verify 带超时重试；',
  '7) act 同一时间只跑一个，其他会排队；同一 Agent 多个请求共享本地操作锁；可用 control action=cancel 取消。',
].join('\n');

function textResult(text, isError) {
  return { content: [{ type: 'text', text: String(text == null ? '' : text) }], isError: Boolean(isError) };
}

function normalizeResult(res) {
  if (!res) return textResult('（无返回）', true);
  if (res.error) {
    const extra = [];
    if (res.code) extra.push(`code: ${res.code}`);
    if (res.hint) extra.push(`提示：${res.hint}`);
    if (res.needs_approval) extra.push('需要审批：确认后传 approve:true 重新调用');
    if (res.dangerous_steps) extra.push('危险步骤：' + res.dangerous_steps.map((d) => `#${d.i + 1} ${d.why}`).join('；'));
    return textResult('错误：' + res.error + (extra.length ? '\n' + extra.join('\n') : ''), true);
  }
  let text = res.text;
  if (text === undefined || text === null) {
    try { text = JSON.stringify(res, null, 2); } catch (_) { text = String(res); }
  }
  const content = [{ type: 'text', text: String(text) }];
  if (Array.isArray(res.images)) {
    for (const im of res.images.slice(0, 4)) {
      if (im && im.data) content.push({ type: 'image', data: im.data, mimeType: im.mime || 'image/jpeg' });
    }
  }
  return { content, isError: Boolean(res.isError) };
}

/**
 * @param engine
 * @param msg
 * @param ctx { sendNotification(method, params), source, clientName, requestId, onTask? }
 */
async function handleRpc(engine, msg, ctx = {}) {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const id = msg.id;
  const isNotification = id === undefined || id === null;
  const method = String(msg.method || '');
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  if (isNotification) {
    if (method === 'notifications/cancelled') {
      const reason = params.reason || '客户端取消请求';
      try { engineApi.cancelActiveAction(reason); } catch (_) {}
      if (ctx.onCancel) { try { ctx.onCancel(params); } catch (_) {} }
    }
    return null;
  }

  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message, data) => ({ jsonrpc: '2.0', id, error: data !== undefined ? { code, message, data } : { code, message } });

  try {
    if (method === 'initialize') {
      return reply({
        protocolVersion: params.protocolVersion || '2025-03-26',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'astra-bridge', version: VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: TOOLS });
    if (method === 'resources/list') return reply({ resources: [] });
    if (method === 'prompts/list') return reply({ prompts: [] });
    if (method === 'tools/call') {
      const name = String(params.name || '');
      const args = params.arguments && typeof params.arguments === 'object' ? { ...params.arguments } : {};
      if (!['observe', 'act', 'control'].includes(name)) {
        return fail(-32602, `未知工具：${name}（提供 observe / act / control）`);
      }
      const token = params._meta && (params._meta.progressToken !== undefined ? params._meta.progressToken : params._meta.progress_token);
      args._source = ctx.source || 'mcp';
      args._client = ctx.clientName || '';
      args._owner = ctx.clientName || ctx.sessionId || (ctx.source || 'mcp');
      if (token !== undefined && token !== null && typeof ctx.sendNotification === 'function' && name === 'act') {
        let seq = 0;
        args._onProgress = (p) => {
          seq += 1;
          const total = p.total || 0;
          const progress = p.phase === 'done' ? total || seq : (p.phase === 'step' ? p.index + 1 : seq);
          ctx.sendNotification('notifications/progress', {
            progressToken: token, progress, total: total || undefined, message: p.message || '',
          });
        };
      }
      try {
        let res;
        if (name === 'observe') res = await engine.observe(args);
        else if (name === 'act') res = await engine.act(args);
        else res = await engine.control(args);
        return reply(normalizeResult(res));
      } catch (err) {
        return reply(textResult('执行异常：' + ((err && err.stack) || err), true));
      }
    }
    return fail(-32601, `未知方法：${method}`);
  } catch (err) {
    return fail(-32603, (err && err.message) || String(err));
  }
}

module.exports = { TOOLS, INSTRUCTIONS, handleRpc, normalizeResult, textResult };
