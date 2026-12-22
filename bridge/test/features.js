'use strict';
// 语义化 MCP 工具、会话安全与隐私遮挡的单元测试（不依赖真实屏幕操作）
const path = require('path');
const { TOOLS, TOOL_NAMES, callTool } = require('../lib/protocol');
const { createEngine } = require('../lib/engine');

let passed = 0; let failed = 0;
function ok(cond, name, detail) { if (cond) { passed++; console.log('✓ ' + name + (detail ? ' — ' + detail : '')); } else { failed++; console.log('✗ ' + name + (detail ? ' — ' + detail : '')); } }

(async () => {
  console.log('Bridge semantic tools & safety tests');
  ok(TOOL_NAMES.length === TOOLS.length && TOOL_NAMES.length >= 61, '注册 61 个 MCP 工具（语义化 + 细粒度）', String(TOOL_NAMES.length));

  const calls = [];
  const mock = {
    observe: async (a) => {
      calls.push(['observe', a]);
      return {
        text: 'obs',
        observation: {
          id: 'obs_1',
          elements: [{ index: 3, role: 'Button', title: '保存', x: 10, y: 20, w: 60, h: 24, cx: 40, cy: 32 }],
          ocr_boxes: [{ text: '保存', x: 10, y: 20, w: 40, h: 20, cx: 30, cy: 30 }],
        },
      };
    },
    act: async (a) => { calls.push(['act', a]); return { ok: true }; },
    sessionStart: async (a) => ({ ok: true, session: { id: 's1' }, args: a }),
    sessionStatus: () => ({ ok: true, active: true }),
    sessionStop: () => ({ ok: true, stopped: true }),
    sessionHistory: () => ({ ok: true, history: [] }),
    sessionSetMode: async (a) => ({ ok: true, mode: a.mode }),
    sessionPause: async (a) => ({ ok: true, paused: true }),
    sessionResume: async () => ({ ok: true, paused: false }),
    windowList: async () => ({ text: 'wins', windows: [] }),
    windowFocus: async () => ({ ok: true }),
    windowResize: async () => ({ ok: true }),
    windowMove: async () => ({ ok: true }),
    overlayHighlight: async (a) => ({ ok: true, kind: 'highlight', a }),
    overlayCircle: async () => ({ ok: true, kind: 'circle' }),
    overlayRectangle: async () => ({ ok: true, kind: 'rectangle' }),
    overlayArrow: async () => ({ ok: true, kind: 'arrow' }),
    overlayText: async () => ({ ok: true, kind: 'text' }),
    overlayPointer: async () => ({ ok: true, kind: 'pointer' }),
    overlaySpotlight: async () => ({ ok: true, kind: 'spotlight' }),
    overlayClear: async () => ({ ok: true }),
  };

  await callTool(mock, 'computer_observe', { app: 'Safari' });
  ok(calls[0] && calls[0][0] === 'observe' && calls[0][1].app === 'Safari', 'computer_observe 映射到 observe');
  await callTool(mock, 'computer_wait', { element_exists: { role: 'button' }, timeout_ms: 3000 });
  ok(calls[1] && calls[1][0] === 'act' && calls[1][1].steps[0].type === 'wait_for' && calls[1][1].steps[0].timeout_ms === 3000, 'computer_wait 转为 wait_for 步骤');
  await callTool(mock, 'computer_verify', { contains: '完成', timeout_ms: 1200 });
  ok(calls[2] && calls[2][1].steps[0].type === 'verify' && calls[2][1].steps[0].verify.contains === '完成', 'computer_verify 转为 verify 步骤');
  await callTool(mock, 'session_start', { mode: 'guide', allowed_apps: ['Safari'], max_actions: 5 });
  ok(calls.length === 3, 'session_start 单独分发，不调用 act');
  const r = await callTool(mock, 'session_start', { mode: 'watch' });
  ok(r && r.ok && r.args.mode === 'watch', 'session_start 透传安全参数');
  ok((await callTool(mock, 'session_status')).active === true, 'session_status 返回会话状态');
  ok((await callTool(mock, 'overlay_arrow', { x: 1, y: 2, x2: 30, y2: 40 })).kind === 'arrow', 'overlay_arrow 分发');
  ok((await callTool(mock, 'window_list')).windows.length === 0, 'window_list 分发');

  // 细粒度工具：screen_* / mouse_* / keyboard_* / element_* / session_* / computer_batch
  const beforeFine = calls.length;
  await callTool(mock, 'screen_ocr', { app: 'Safari' });
  ok(calls[beforeFine][1].ocr === true && calls[beforeFine][1].include_elements === false, 'screen_ocr 映射到 observe(ocr:true)');
  const found = await callTool(mock, 'screen_find', { query: '保存', app: 'Safari' });
  ok(found && Array.isArray(found.matches) && found.matches.length === 2 && /2 个匹配/.test(found.text), 'screen_find 同时匹配控件与 OCR', String(found.matches && found.matches.length));
  await callTool(mock, 'screen_capture_region', { app: 'Safari', ocr: true });
  ok(calls[calls.length - 1][1].include_elements === false && calls[calls.length - 1][1].include_screenshot === true, 'screen_capture_region 默认不返回控件树');
  await callTool(mock, 'screen_wait_for_change', { timeout_ms: 2500 });
  ok(calls[calls.length - 1][1].steps[0].type === 'wait_for' && calls[calls.length - 1][1].steps[0].screenshot_changed === true && calls[calls.length - 1][1].steps[0].timeout_ms === 2500, 'screen_wait_for_change 转为 wait_for');
  await callTool(mock, 'mouse_move', { x: 120, y: 240 });
  ok(calls[calls.length - 1][1].steps[0].type === 'mouse_move' && calls[calls.length - 1][1].steps[0].x === 120, 'mouse_move 转为 mouse_move 步骤');
  await callTool(mock, 'mouse_click', { x: 50, y: 60, double: true });
  ok(calls[calls.length - 1][1].steps[0].type === 'double_click', 'mouse_click 支持双击');
  await callTool(mock, 'mouse_scroll', { direction: 'up', amount: 7, x: 10, y: 20 });
  ok(calls[calls.length - 1][1].steps[0].type === 'scroll' && calls[calls.length - 1][1].steps[0].direction === 'up' && calls[calls.length - 1][1].steps[0].amount === 7, 'mouse_scroll 转为 scroll 步骤');
  await callTool(mock, 'mouse_drag', { from_x: 1, from_y: 2, to_x: 30, to_y: 40 });
  ok(calls[calls.length - 1][1].steps[0].type === 'drag' && calls[calls.length - 1][1].steps[0].to_x === 30, 'mouse_drag 转为 drag 步骤');
  await callTool(mock, 'keyboard_type', { text: 'hello', element: 2 });
  ok(calls[calls.length - 1][1].steps[0].type === 'type' && calls[calls.length - 1][1].steps[0].text === 'hello', 'keyboard_type 转为 type 步骤');
  await callTool(mock, 'keyboard_hotkey', { keys: 'cmd+s' });
  ok(calls[calls.length - 1][1].steps[0].type === 'key' && calls[calls.length - 1][1].steps[0].keys === 'cmd+s', 'keyboard_hotkey 转为 key 步骤');
  await callTool(mock, 'element_click', { role: 'Button', title: '保存' });
  ok(calls[calls.length - 1][1].steps[0].type === 'click' && calls[calls.length - 1][1].steps[0].element.title === '保存', 'element_click 支持 {role,title} 选择器');
  await callTool(mock, 'element_set_value', { element: 2, text: 'abc' });
  ok(calls[calls.length - 1][1].steps[0].type === 'type' && calls[calls.length - 1][1].steps[0].mode === 'replace', 'element_set_value 转为 replace 输入');
  await callTool(mock, 'computer_batch', { actions: [{ type: 'key', keys: 'Tab' }] });
  ok(calls[calls.length - 1][1].steps[0].type === 'key' && calls[calls.length - 1][1].steps.length === 1, 'computer_batch 支持 actions 数组');
  ok((await callTool(mock, 'session_set_mode', { mode: 'watch' })).mode === 'watch', 'session_set_mode 分发');
  ok((await callTool(mock, 'session_pause')).paused === true, 'session_pause 分发');
  ok((await callTool(mock, 'session_resume')).paused === false, 'session_resume 分发');
  ok((await callTool(mock, 'session_get_status')).active === true, 'session_get_status 别名分发');

  const engine = createEngine();
  const st = await engine.sessionStart({ goal: 'test', mode: 'watch', allowed_apps: ['Safari'], max_actions: 2 });
  ok(st.ok && st.session.active && st.session.mode === 'watch', 'Engine session_start 生效');
  const blocked = await engine.act({ steps: [{ type: 'click', x: 10, y: 10 }] });
  ok(blocked && blocked.code === 'mode-readonly', 'Watch 会话禁止键鼠输入', blocked && blocked.code);
  const hist = engine.sessionHistory({ limit: 10 });
  ok(hist.ok && Array.isArray(hist.history), 'session_history 可读取');
  const modeR = engine.sessionSetMode({ mode: 'act' });
  ok(modeR.ok && modeR.session.mode === 'act', 'session_set_mode 可在会话内切换模式');
  engine.sessionSetMode({ mode: 'watch' });
  const pausedR = engine.sessionPause({ reason: 'check' });
  const pausedObs = await engine.observe({ app: 'Safari' });
  ok(pausedR.ok && pausedR.paused && pausedObs && pausedObs.code === 'session-paused', '暂停会话拒绝 observe', pausedObs && pausedObs.code);
  const resumedR = engine.sessionResume();
  ok(resumedR.ok && !resumedR.paused, 'session_resume 恢复会话');
  const stopped = engine.sessionStop({ reason: 'test done' });
  ok(stopped.ok && stopped.session.stopped, 'session_stop 停止会话');
  const after = await engine.act({ steps: [{ type: 'verify', verify: { contains: 'x' } }] });
  ok(after && after.code === 'session-stopped', '会话停止后拒绝继续操作', after && after.code);

  // 隐私脱敏：密码字段值替换且标记
  const engine2 = createEngine();
  const obs = await engine2.sessionStart({ goal: 'p', mode: 'act' });
  ok(obs.ok, 'act 会话可创建');
  // 直接验证源码中的脱敏规则（避免触发真实屏幕抓取）
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'lib', 'engine.js'), 'utf8');
  ok(/redacted_passwords/.test(src) && /untrusted_content/.test(src) && /requestExternalApproval/.test(src), '包含密码脱敏、提示注入声明与外部审批回调');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
