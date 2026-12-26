/* Astra 工作台 · Skydive 模式（一期 + 二期语音 + 三期感知 + 四期全面优化）
 * 核心循环：屏幕截图 → 视觉模型单步/批处理 JSON 动作 → 立即执行 → 下一步
 * 桌面端能力：全屏动作光圈叠加层、悬浮控制条、全局急停/暂停快捷键、主窗口自动避让、macOS 权限自检。
 * 二期：系统语音识别输入指令/插话（主面板 + 悬浮条）、语音播报。
 * 三期：每步把屏幕 OCR 文字坐标 + 前台应用控件树喂给模型，支持 click_text 按文字点击、支持一次输出多个动作批处理执行。
 * 依赖 app.js 暴露的全局函数：postJson / activeProfile / workspace / toast / esc。
 */
(function () {
  'use strict';

function sdIcon(name) {
  return typeof window.astraIcon === 'function' ? window.astraIcon(name) : '';
}

function setBtnIco(btn, name, label) {
  if (!btn) return;
  btn.innerHTML = sdIcon(name) + ' <span>' + label + '</span>';
}

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  const SKYDIVE_SYSTEM_PROMPT = `你是 Astra 工作台的 Skydive 模式，一个实时电脑操作引擎：根据用户目标、当前主屏幕截图（以及可选的屏幕 OCR 文字坐标、前台应用控件树），决定接下来要执行的电脑操作，让任务一步步完成。

【输出格式（必须严格）】
只输出一个 JSON 对象，不要 markdown 代码块，不要输出 JSON 以外的任何文字，也不要一次输出两个 JSON 对象。可以是单动作，也可以是批处理：
- 单个动作：{"action":"click","x":整数,"y":整数}
- 批处理（接下来 2~5 个动作非常确定时使用，可大幅提速）：
  {"actions":[{"action":"click","x":100,"y":200},{"action":"type","text":"你好"},{"action":"key","keys":"Enter"}],"say":"在搜索框里搜索"}
可以额外加一个 "say":"给用户的一句很短的进度说明" 字段。

【可用动作（字段名必须严格一致）】
{"action":"click","x":整数,"y":整数}
{"action":"double_click","x":整数,"y":整数}
{"action":"right_click","x":整数,"y":整数}
{"action":"click_text","text":"屏幕上清晰可见的文字"}  推荐：按 OCR 文字/控件树/浏览器 DOM 自动找到位置并点击其中心，最准确
{"action":"open_app","name":"文本编辑器"}  直接打开本机应用（macOS 支持中文别名：文本编辑器/计算器/系统设置/终端/访达/备忘录/Safari 等；Windows 支持记事本/计算器等）。打开应用优先用这个，一步到位
{"action":"drag","from_x":整数,"from_y":整数,"to_x":整数,"to_y":整数}
{"action":"type","text":"要输入的文字"}
{"action":"key","keys":"Enter"}  例如 Enter、Tab、Escape、Backspace、Delete、Up、Down、PageDown、F5、ctrl+c、cmd+space（macOS）、ctrl+shift+t
{"action":"scroll","direction":"up|down|left|right","amount":整数}
{"action":"wait","ms":整数}
{"action":"say","say":"直接朗读给用户的一句话"}  仅用于口头回答/播报，执行后自动结束任务；回答提问优先用 done
{"action":"ask","question":"需要用户确认或补充的问题","options":["选项1","选项2"]}  向用户提问（options 可省略）；系统会暂停并把问题朗读出来，等用户用语音或输入回答后，把回答放进下一步提示里继续执行
{"action":"done","summary":"任务完成情况或无法完成的原因"}  执行后结束任务，summary 会被语音播报
{"action":"see"}  请求查看当前屏幕截图：当本次提示里没有截图、只有控件树/DOM/OCR，而文字信息不足以判断界面时输出它；系统下一步会截图发给你（不会执行鼠标键盘操作）
{"action":"project_analyze","path":"项目目录"}  一次扫描技术栈、入口、模块关系、测试和 Git 变更；项目分析优先用它，不要截图或反复读目录
{"action":"list_dir","path":"目录"} / {"action":"read_file","path":"文件"} / {"action":"search_files","path":"目录","pattern":"关键词"}
{"action":"run_command","command":"只读或任务明确要求的命令"}  代码与文件任务优先使用共享文件/命令工具，不必操作终端界面

【操作规则（非常重要）】
- 截图坐标：x、y 必须是当前截图的像素坐标（左上角为 0,0，右下角约为 宽-1, 高-1），不是归一化坐标。若提示说明截图是“活动窗口区域”，坐标就是窗口内局部坐标，系统会自动换算到整屏，直接按图中坐标写即可。
- 如果提示里提供了【屏幕文字 OCR】【前台应用控件树】或【浏览器 DOM】，优先用 click_text 点击清晰可见的文字，或直接使用这些提示里给出的坐标中心 click；没有截图时不要凭空猜像素坐标。
- 本次提示可能没有截图（系统按需截图以节省时间和流量）：如果能根据控件树/DOM/OCR 确定下一步，就直接输出动作；如果确实需要看图（例如画布、图片、颜色、位置不确定），输出 {"action":"see"} 请求截图。
- 输入文字前必须先 click 让输入框获得焦点；输入后可用 Enter 或点击提交按钮。
- 批处理只用于连续且确定的动作（例如 点击输入框 → 输入文字 → 按 Enter）；不确定、需要等待界面变化时只输出一个动作，需要时用 wait 等待加载。
- 若上一步失败，换一种方式，不要重复同样的失败操作。
- 先确认当前截图/OCR/控件树里真实存在你要点的目标和输入框；不要点击画面里不存在或凭印象猜测的位置（例如空白桌面上的「搜索框」）。如果没有输入焦点，type 输入的文字不会生效。
- 注意当前操作系统：macOS 上没有 notepad / 记事本 / Windows 开始菜单；打开应用优先直接用 {"action":"open_app","name":"应用名"}（如「文本编辑器」「计算器」「系统设置」），失败再用 cmd+space 聚焦搜索；Windows 打开应用优先用 open_app（如 notepad），失败再用 Win 键开始菜单搜索。
- 网页任务：如果提示里有【浏览器 DOM】块，说明前台是浏览器且已读到网页结构，优先按 DOM 给出的文字/坐标使用 click_text 或 click 其中心，不要凭像素盲猜；搜索/填写后注意用 Enter 或点击 DOM 里的提交按钮。
- 高风险操作（发送消息、提交表单、删除、支付、购买、发布、覆盖保存、退出登录等）照常输出动作，工作台会自动弹出确认框让用户审批，不需要你反复询问。
- 需要用户做选择或补充信息才能继续时，用 {"action":"ask","question":"...","options":["..."]}，不要自己猜测。
- 如果「最近操作记录」提示连续重复、屏幕没有变化，绝不能继续重复同样的动作，必须换方法；确实做不到就输出 done 并在 summary 说明原因，不要空转到步数上限。
- 如果用户只是向你提问或闲聊（例如「现在几点」「今天星期几」「你好」），不需要操作电脑：直接输出 {"action":"done","summary":"给用户的简短回答"}，提示里会给出当前本机时间，可直接采用；summary 会被语音播报。
- 如果提示中没有截图、只有 OCR 文字/控件树/DOM（纯文本/按需模式），请仅依据这些文字和坐标决策，优先用 click_text 或提示里给出的坐标中心 click；信息不足时用 {"action":"see"} 请求截图。
- 判断任务已经完成时输出 done（summary 写简短结果）；遇到登录、权限、验证码等无法继续的情况也输出 done 并在 summary 说明原因。`;

  const LINE_MODE_PROMPT = `

【逐行输出模式（当前开启，优先级高于上面的批处理写法）】
不要使用 {"actions":[...]} 数组，也不要输出 markdown 代码块。每次只输出一个动作 JSON，一个动作占一行，按顺序换行写出；系统会在你写出第一个完整动作后立刻执行它，你不必等全部想完。
可以额外输出一行 {"action":"say","say":"进度说明"}，但不要重复已经说过的内容。`;

  const state = {
    open: false,
    running: false,
    paused: false,
    stopped: false,
    token: 0,
    goal: '',
    step: 0,
    maxSteps: 30,
    profile: null,
    history: [],
    interjections: [],
    controller: null,
    lastDone: false,
    perm: { platform: '', screen: 'granted', functionalScreen: null, screenError: '', accessibility: true },
    lastOcr: [],
    lastAx: null,
    lastDom: [],
    voiceBusy: false,
    voiceNotice: '',
    lastSig: '',
    sameSigCount: 0,
    lastShotFp: '',
    lastFrameMeta: null,
    lastFrameOcr: null,
    captureOffset: { x: 0, y: 0 },
    screenW: 0,
    screenH: 0,
    shareSources: { displays: [], windows: [] },
    shareTarget: { kind: 'auto', key: 'auto', name: '自动（当前活动窗口 / 主屏）', bounds: null },
    itp: { id: '', targetLang: 'en-US', speak: false },
    shareWindowLost: false,
    shotMode: 'auto',
    needVisualNext: false,
    firstShotDone: false,
    stats: {},
    speaking: false,
    guideSwitch: false,
    allowedApps: [],
    deadlineAt: 0,
    maxDurationTimer: null,
    demo: { recording: false, events: [], workflow: null, narration: null, narrTimer: 0 },
    pttMode: 'hold',
    pttHold: false,
    pttReleaseTimer: null,
    pendingSayResolve: null,
    perf: null,
    perfBusy: false,
    macroActions: [],
    macroInvalid: false,
    macroReplay: false,
    textOnly: false,
    autoTextOnly: false,
    runId: '',
    runStart: 0,
    runFrames: [],
    askResolver: null,
    pendingVerify: null,
    fastPathUsed: false,
    // v0.6.0：Freefall 借鉴项
    runMode: 'act', // act | background | watch | dry | guide
    lineMode: true, // 逐行流式执行
    frameWatch: true, // 变化帧感知
    fullDuplex: true, // v0.14.0：全双工默认开启（可手动关闭退回半双工）
    duplex: null, // 全双工运行时（事件总线 / 协调器 / 三角色状态）
    plan: [], // 任务级计划骨架：{ id, title, accept, status: pending|in_progress|completed|blocked }
    privateMode: false, // 只截前台窗口 + 过滤密码框
    calmGuardMs: 0, // Calm 守卫：点击前 N ms 内指针移动过则取消；0=关闭（opt-in）
    deciderEnabled: true, // 决策模型复核
    deciderProfile: null,
    decideCount: 0,
    planDecideCount: 0, // 逐项计划验收复核计数（独立于总目标复核）
    lastActionOk: null, // 最近一次动作是否成功：true/false/null（无动作）
    watch: { timer: null, last: null, seq: 0 },
    stepW: 1728,
    stepH: 1117,
  };

  let cmdUnsubscribe = null;
  let voiceCmdUnsubscribe = null;
  let openPanelUnsubscribe = null;

  function desktop() {
    return window.astraDesktop && window.astraDesktop.isDesktop ? window.astraDesktop : null;
  }

  function clientIsMac() {
    if (typeof isMacOS === 'function') return isMacOS();
    return /Mac/i.test((typeof navigator !== 'undefined' && navigator.platform) || '');
  }

  // 按当前操作系统刷新 Skydive 面板里的快捷键、权限与语音引擎文案
  function applyPlatformCopy() {
    const mac = clientIsMac();
    const stop = typeof globalShortcutLabel === 'function' ? globalShortcutLabel('Space') : mac ? '⌘ + Shift + Space' : 'Ctrl + Shift + Space';
    const pause = typeof globalShortcutLabel === 'function' ? globalShortcutLabel('P') : mac ? '⌘ + Shift + P' : 'Ctrl + Shift + P';
    const ptt = typeof globalShortcutLabel === 'function' ? globalShortcutLabel('U') : mac ? '⌘ + Shift + U' : 'Ctrl + Shift + U';
    const hint = $('sdShortcutHint');
    if (hint) hint.innerHTML = '<b>' + T('sdHintStop') + '：' + stop + '</b> · <b>' + T('sdHintPauseResume') + '：' + pause + '</b> · <b>' + T('sdHintPtt') + '：' + ptt + ' ' + T('sdHintPttTail') + '</b>';
    const permTitle = $('sdPermTitle');
    const permTip = $('sdPermTip');
    if (mac) {
      if (permTitle) permTitle.textContent = T('sdPermTitleMac');
      if (permTip) {
        permTip.innerHTML = T('sdPermTipMac');
      }
    } else {
      if (permTitle) permTitle.textContent = T('sdPermTitleWin');
      if (permTip) {
        permTip.textContent = T('sdPermTipWin');
      }
    }
    const voiceLabel = $('sdVoiceEngineLabel');
    if (voiceLabel) {
      voiceLabel.title = mac ? T('sdEngineMac') : T('sdEngineWin');
    }
    const barLabel = $('sdBarChkLabel');
    if (barLabel) {
      barLabel.title = T('sdBarLabelTip', { stop, pause });
    }
  }

  // P1：按任务目标推荐运行模式（Watch / Guide / Act / 后台 / 预演）
  function recommendModeForGoal(goal) {
    const g = String(goal || '').trim();
    if (!g) return { mode: 'act', label: T('recLabelAct'), reason: T('recReasonAct') };
    if (/(预演|试运行|先别点|别真的|只看不点|演练一下|dry[ -]?run)/i.test(g)) {
      return { mode: 'dry', label: T('recLabelDry'), reason: T('recReasonDry') };
    }
    if (/(教我|怎么|如何|步骤|指导|带我|一步步|讲解|演示给我看)/i.test(g)) {
      return { mode: 'guide', label: T('recLabelGuide'), reason: T('recReasonGuide') };
    }
    if (/(后台|不要动鼠标|别动鼠标|静默|批量整理|批量重命名|批量转换|整理文件|归档)/i.test(g)) {
      return { mode: 'background', label: T('recLabelBg'), reason: T('recReasonBg') };
    }
    if (/^(看看|看一下|帮我看看|告诉我|现在屏幕|屏幕上是什么|这是什么|识别一下|读一下|翻译|解释)/.test(g) || /(是什么|写的什么|什么内容|什么意思)/.test(g)) {
      return { mode: 'watch', label: T('recLabelWatch'), reason: T('recReasonWatch') };
    }
    return { mode: 'act', label: T('recLabelAct'), reason: T('recReasonAct2') };
  }

  function applyModeRecommendation(applyToSelect) {
    const goalEl = els().goal;
    const rec = recommendModeForGoal(goalEl ? goalEl.value : '');
    const tip = $('sdModeRecommend');
    if (tip) tip.textContent = T('sdRecTip', { label: rec.label, reason: rec.reason });
    if (applyToSelect) {
      const rm = $('sdRunMode');
      if (rm && ['act', 'background', 'watch', 'dry', 'guide'].includes(rec.mode)) {
        rm.value = rec.mode;
        state.runMode = rec.mode;
        toast(T('sdRecSwitched', { label: rec.label }));
        log('模式', `按任务目标推荐并切换到 ${rec.label}（${rec.reason}）`, 'info');
      }
    }
    return rec;
  }

  function fillShortcutInputs(cfg) {
    const map = { sdShortcutStop: 'stop', sdShortcutPause: 'pause', sdShortcutPtt: 'ptt' };
    for (const [id, key] of Object.entries(map)) {
      const el = $(id);
      if (el && cfg && cfg[key]) el.value = cfg[key];
    }
  }

  function refreshShortcutHintFromConfig(cfg) {
    if (!cfg) return;
    const mac = clientIsMac();
    const pretty = (v, fallback) => {
      if (!v) return fallback;
      return String(v).replace(/CommandOrControl/gi, mac ? '⌘' : 'Ctrl').replace(/Shift/gi, 'Shift').replace(/Alt|Option/gi, mac ? '⌥' : 'Alt').replace(/Control/gi, 'Ctrl').replace(/\+/g, ' + ');
    };
    const hint = $('sdShortcutHint');
    if (hint) {
      const escHint = (v) => String(v || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      hint.innerHTML = '<b>' + T('sdHintStop') + '：' + escHint(pretty(cfg.stop, mac ? '⌘ + Shift + Space' : 'Ctrl + Shift + Space')) + '</b> · <b>' + T('sdHintPauseResume') + '：' + escHint(pretty(cfg.pause, mac ? '⌘ + Shift + P' : 'Ctrl + Shift + P')) + '</b> · <b>' + T('sdHintPtt') + '：' + escHint(pretty(cfg.ptt, mac ? '⌘ + Shift + U' : 'Ctrl + Shift + U')) + '</b>';
    }
  }

  async function loadShortcutConfigUI() {
    const d = desktop();
    try {
      if (d && d.skydive && typeof d.skydive.getShortcuts === 'function') {
        const r = await d.skydive.getShortcuts();
        if (r && r.config) {
          fillShortcutInputs(r.config);
          refreshShortcutHintFromConfig(r.config);
          state.shortcutDefaults = r.defaults || null;
        }
      }
    } catch (_) {}
  }

  function screenshotErrorHint() {
    return clientIsMac() ? T('sdShotErrMac') : T('sdShotErrWin');
  }

  function els() {
    return {
      modal: $('skydiveModal'),
      btn: $('skydiveBtn'),
      close: $('sdClose'),
      preview: $('sdPreview'),
      previewEmpty: $('sdPreviewEmpty'),
      previewBadge: $('sdPreviewBadge'),
      log: $('sdLog'),
      status: $('sdStatus'),
      goal: $('sdGoal'),
      maxSteps: $('sdMaxSteps'),
      start: $('sdStart'),
      pause: $('sdPause'),
      stop: $('sdStop'),
      sayInput: $('sdSayInput'),
      sayBtn: $('sdSayBtn'),
      voiceGoal: $('sdVoiceGoal'),
      voiceSay: $('sdVoiceSay'),
      ocrChk: $('sdOcrChk'),
      axChk: $('sdAxChk'),
      speakChk: $('sdSpeakChk'),
      voiceEngine: $('sdVoiceEngine'),
      voiceStatus: $('sdVoiceStatus'),
      shotMode: $('sdShotMode'),
      stats: $('sdStats'),
      clearMacros: $('sdClearMacros'),
      model: $('sdModel'),
      overlay: $('sdOverlay'),
      hint: $('sdHint'),
      perm: $('sdPerm'),
      permText: $('sdPermText'),
      permScreen: $('sdPermScreen'),
      permAx: $('sdPermAx'),
      permGrant: $('sdPermGrant'),
      permRelaunch: $('sdPermRelaunch'),
      permRecheck: $('sdPermRecheck'),
    };
  }

  function optChecked(id, dflt) {
    const el = $(id);
    return el ? Boolean(el.checked) : dflt;
  }

  function log(stepTag, text, kind) {
    const box = $('sdLog');
    if (!box) return;
    const row = document.createElement('div');
    row.className = 'sd-log-item' + (kind ? ' sd-log-' + kind : '');
    const tag = document.createElement('span');
    tag.className = 'sd-log-tag';
    tag.textContent = stepTag;
    const body = document.createElement('span');
    body.className = 'sd-log-text';
    body.textContent = text;
    row.appendChild(tag);
    row.appendChild(body);
    box.appendChild(row);
    while (box.children.length > 120) box.removeChild(box.firstChild);
    box.scrollTop = box.scrollHeight;
  }

  function setStatus(text, kind) {
    const st = $('sdStatus');
    if (!st) return;
    st.textContent = text;
    st.className = 'sd-status' + (kind ? ' sd-status-' + kind : '');
  }

  function resetStats() {
    state.stats = { screenshots: 0, textSteps: 0, ocr: 0, ax: 0, reused: 0, shotMs: 0, perceptionMs: 0, modelMs: 0, axVerify: 0, macro: 0, frames: 0, frameReuse: 0, decide: 0, silent: 0, preview: 0, guard: 0, duplexPlans: 0, duplexPreempts: 0, duplexStale: 0, duplexObserve: 0, duplexPerception: 0, guideWaits: 0, bargeIns: 0, ptt: 0, refs: 0 };
    renderStats();
  }

  function renderStats() {
    const el = $('sdStats');
    if (!el) return;
    const st = state.stats || {};
    const sec = (ms) => (Number(ms || 0) / 1000).toFixed(1) + 's';
    el.textContent =
      T('statsPrefix', { step: state.step || 0, shots: st.screenshots || 0, text: st.textSteps || 0 }) +
      T('statsMain', { ocr: st.ocr || 0, reused: st.reused || 0, shot: sec(st.shotMs), model: sec(st.modelMs) }) +
      (st.axVerify ? T('sAx', { n: st.axVerify }) : '') +
      (st.frameReuse ? T('sFrameReuse', { n: st.frameReuse }) : '') +
      (st.frames ? T('sFrames', { n: st.frames }) : '') +
      (st.decide ? T('sDecide', { n: st.decide }) : '') +
      (st.silent ? T('sSilent', { n: st.silent }) : '') +
      (st.preview ? T('sPreview', { n: st.preview }) : '') +
      (st.guard ? T('sGuard', { n: st.guard }) : '') +
      (st.duplexPlans ? T('sDuplex', { p: st.duplexPlans, pre: st.duplexPreempts || 0, stale: st.duplexStale || 0, obs: st.duplexObserve ? T('sDuplexObs', { n: st.duplexObserve }) : '' }) : '') +
      (st.guideWaits ? T('sGuide', { n: st.guideWaits }) : '') +
      (st.bargeIns ? T('sBarge', { n: st.bargeIns }) : '') +
      (st.ptt ? T('sPtt', { n: st.ptt }) : '') +
      (st.refs ? T('sRefs', { n: st.refs }) : '') +
      (st.macro ? T('sMacro', { n: st.macro }) : '');
  }

  /* ------------------------------ 任务级计划骨架 ------------------------------ */
  function normalizePlanList(raw) {
    let arr = Array.isArray(raw) ? raw : null;
    if (!arr && raw && typeof raw === 'object') arr = raw.plan || raw.steps || raw.items;
    if (!Array.isArray(arr)) return [];
    return arr
      .map((x, i) => {
        const title = x && typeof x === 'object' ? x.title || x.text || x.content || x.label : x;
        const accept = x && typeof x === 'object' ? x.accept || x.acceptance || x.criteria || x.note : '';
        const t = String(title == null ? '' : title).trim();
        if (!t) return null;
        return { id: 'p' + state.runId + '-' + i, title: t.slice(0, 120), accept: String(accept || '').trim().slice(0, 120), status: i === 0 ? 'in_progress' : 'pending', fails: 0 };
      })
      .filter(Boolean)
      .slice(0, 20);
  }

  const PLAN_STATUS = ['pending', 'in_progress', 'completed', 'blocked'];

  function applyPlan(raw) {
    const list = normalizePlanList(raw);
    if (!list.length) return false;
    state.plan = list;
    renderPlan();
    return true;
  }

  function advancePlan() {
    const plan = state.plan;
    if (!Array.isArray(plan) || !plan.length) return;
    // 当前进行项完成后，自动推进到下一个待办项
    const idx = plan.findIndex((p) => p.status === 'in_progress');
    if (idx >= 0 && plan[idx].status === 'completed') {
      const next = plan.findIndex((p, k) => k > idx && p.status === 'pending');
      if (next >= 0) plan[next].status = 'in_progress';
    }
    // 没有进行项且仍有待办：把最前的待办置为进行中
    if (!plan.some((p) => p.status === 'in_progress')) {
      const next = plan.findIndex((p) => p.status === 'pending');
      if (next >= 0) plan[next].status = 'in_progress';
    }
  }

  const PLAN_ITEM_MAX_FAILS = 3; // 软失败最多尝试次数：1 换方法、2 换策略、3 受阻
  // 失败分类：transient 瞬时环境（不扣额度，等重看屏）/ hard 确定性硬失败（直接受阻）/ soft 结果不符（计次换方法）
  const FAIL_KIND_HARD = new Set(['coord', 'ver', 'riskCancel', 'blockedApp', 'unsupported']);

  function classifyActionFailure(err, kind) {
    if (FAIL_KIND_HARD.has(kind)) return 'hard';
    if (kind === 'typeVerify') return 'soft';
    const m = String(err || '');
    if (/截图|screencapture|超时|timeout|限流|访问量过大|429|503|529|过载|未加载/.test(m)) return 'transient';
    return 'soft';
  }

  function currentPlanItem() {
    const plan = state.plan;
    if (!Array.isArray(plan) || !plan.length) return null;
    const idx = plan.findIndex((p) => p.status === 'in_progress');
    return idx >= 0 ? { idx, item: plan[idx] } : null;
  }

  function notePlanItemFail(reason, kind) {
    const cur = currentPlanItem();
    state.lastActionOk = false;
    if (!cur) return;
    const cls = classifyActionFailure(reason, kind);
    if (cls === 'transient') return; // 瞬时错误：不占计划项失败额度，下一步重新感知
    if (cls === 'hard') cur.item.fails = PLAN_ITEM_MAX_FAILS;
    else cur.item.fails = (cur.item.fails || 0) + 1;
    if (cur.item.fails >= PLAN_ITEM_MAX_FAILS) {
      cur.item.status = 'blocked';
      const why = String(reason || '多次执行失败').slice(0, 60);
      cur.item.accept = cur.item.accept ? cur.item.accept + ' · ' + why : why;
      advancePlan();
      renderPlan();
    } else if (cls === 'soft') {
      if (cur.item.fails === 1) {
        state.history.push('⚠️ 这一步结果不符，换一种操作方法或目标重试，不要原样重复。');
      } else {
        state.history.push('⚠️ 连续两次未成功，换策略：改用不同动作类型（换入口/快捷键/目标元素）再试一次；仍不行就标 blocked。');
      }
    }
  }

  function notePlanItemOk() {
    state.lastActionOk = true;
    const cur = currentPlanItem();
    if (cur) cur.item.fails = 0;
  }

  function currentPlanBrief() {
    const cur = currentPlanItem();
    if (!cur) return '';
    const p = cur.item;
    return `当前计划项：${p.title}${p.accept ? '（验收点：' + p.accept + '）' : ''}`;
  }

  async function verifyPlanItem(item) {
    if (!item) return true;
    state.planDecideCount = (state.planDecideCount || 0) + 1;
    const verd = await askDecider(`请判断计划项「${item.title}」的验收点「${item.accept}」是否已在当前界面达成；只看当前界面与最近操作记录，不要把尚未执行成功的动作算作完成。`);
    if (!verd) return true; // 复核不可用（弱模型/无 decider）不阻塞流程
    return verd.done === true;
  }

  async function applyPlanUpdate(raw) {
    const plan = state.plan;
    if (!Array.isArray(plan) || !plan.length || !raw || typeof raw !== 'object') return false;
    // 带完整清单时按整体覆盖处理
    if (Array.isArray(raw.plan) || Array.isArray(raw.steps) || Array.isArray(raw.items)) return applyPlan(raw);
    const idx = Number(raw.index ?? raw.step ?? raw.i);
    if (!Number.isInteger(idx) || idx < 0 || idx >= plan.length) return false;
    const st = String(raw.status || raw.state || '').trim().toLowerCase();
    if (!PLAN_STATUS.includes(st)) return false;
    if (st === 'completed') {
      // 前置校验：最近一步动作未成功，不采纳完成回写，避免把失败步标成完成
      if (state.lastActionOk === false) {
        state.history.push('⚠️ 上一步动作未成功，暂不能标完成；先确认结果再回写。');
        renderPlan();
        return false;
      }
      // 逐项验收复核：仅当前进行项、带验收点且未超复核上限时调决策模型
      const cur = currentPlanItem();
      if (cur && cur.idx === idx && plan[idx].accept && (state.planDecideCount || 0) < 4) {
        const ok = await verifyPlanItem(plan[idx]);
        if (state.stopped) { plan[idx].status = st; advancePlan(); renderPlan(); return true; }
        if (!ok) {
          state.history.push(`⚠️ 验收点未达成：${plan[idx].accept}；保持进行中，补齐后再标完成。`);
          renderPlan();
          return false;
        }
      }
    }
    plan[idx].status = st;
    const note = String(raw.note || raw.accept || '').trim();
    if (note) plan[idx].accept = note.slice(0, 120);
    advancePlan();
    renderPlan();
    return true;
  }

  function finalizePlan(status, message) {
    const plan = Array.isArray(state.plan) ? state.plan : [];
    if (!plan.length) return;
    const timedOut = /已达到最大步数|超过最长运行时间/.test(String(message || ''));
    if (status === 'done' && !timedOut) {
      // 未确认项保留待办，不在收尾批量勾完成；blocked 保持受阻
      plan.forEach((p) => {
        if (p.status === 'in_progress' || p.status === 'pending') p.status = 'pending';
      });
    } else if (status === 'error' || timedOut) {
      // 异常/超限：进行中项标受阻，其余保持
      plan.forEach((p) => { if (p.status === 'in_progress') p.status = 'blocked'; });
    }
    renderPlan();
  }

  function planPendingSummary() {
    const plan = Array.isArray(state.plan) ? state.plan : [];
    const rest = plan.filter((p) => p.status !== 'completed' && p.status !== 'blocked');
    if (!rest.length) return '';
    return rest.map((p) => `  - [${p.status}] ${p.title}${p.accept ? '（验收：' + p.accept + '）' : ''}`).join('\n');
  }

  function planReplanHint() {
    const brief = currentPlanBrief();
    if (!brief) return;
    state.history.push(`⚠️ ${brief} 可能与界面脱节：请核对是否达成，已完成回写 completed，受阻标 blocked；计划不再适用时重新输出 plan 整体更新。`);
  }

  function renderPlan() {
    const el = $('sdPlan');
    if (!el) return;
    const plan = Array.isArray(state.plan) ? state.plan : [];
    if (!plan.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const items = plan.map((p) => {
      const st = ['in_progress', 'completed', 'blocked'].includes(p.status) ? p.status : 'pending';
      const tick = st === 'completed' ? '✓' : st === 'in_progress' ? '◐' : st === 'blocked' ? '!' : '○';
      const accept = p.accept ? `<span class="sd-plan-accept">${esc(p.accept)}</span>` : '';
      return `<li class="${st}"><span class="tick">${tick}</span><span>${esc(p.title)}${accept}</span></li>`;
    }).join('');
    el.innerHTML = `<h4>${ico('list')} ${T('sdPlanTitle')}</h4><ul>${items}</ul>`;
    el.classList.remove('hidden');
  }

  function fillDeciderOptions() {
    const sel = $('sdDecider');
    if (!sel) return;
    const prev = sel.value || 'main';
    const list = typeof allProfiles === 'function' ? allProfiles() : [];
    const opts = ['<option value="off">' + T('sdDeciderOff') + '</option>', '<option value="main">' + T('sdDeciderMain') + '</option>'];
    for (const p of list) {
      if (!p || !p.id) continue;
      opts.push(`<option value="${p.id}">${String(p.name || p.model || p.id)}</option>`);
    }
    sel.innerHTML = opts.join('');
    sel.value = Array.from(sel.options).some((o) => o.value === prev) ? prev : 'main';
  }

  async function runDoctor() {
    setStatus(T('sdDoctorRunning'));
    const lines = [];
    try {
      const d = await postJson('/api/doctor', {});
      const dsk = desktop();
      if (dsk && dsk.skydive && typeof dsk.skydive.permissionStatus === 'function') {
        try {
          d.permissions = await dsk.skydive.permissionStatus();
        } catch (_) {}
      }
      const okk = (v) => (v ? '✓' : '✗');
      lines.push(T('sdDVersion', { v: d.version || '?', p: d.platform || '?' }));
      lines.push(T('sdDScreen', { st: (d.permissions && d.permissions.screen ? T('granted') : T('notGranted')) + ' ' + okk(d.permissions && d.permissions.screen) }));
      lines.push(T('sdDAx', { st: (d.permissions && d.permissions.accessibility ? T('granted') : T('notGranted')) + ' ' + okk(d.permissions && d.permissions.accessibility) }));
      for (const b of d.binaries || []) lines.push(T('sdDBin', { name: b.name, ok: b.ok ? T('binOk') : T('binMissing'), path: b.path ? ' · ' + b.path : '' }));
      lines.push(T('sdDDataWritable', { v: (d.dataWritable ? T('yes') : T('no')) + ' ' + okk(d.dataWritable) }));
      lines.push(T('sdDMcp', { st: d.mcp && d.mcp.ok ? T('mcpOk') : T('mcpBad'), detail: (d.mcp && d.mcp.detail) || '—' }));
      if (d.permissions && !d.permissions.functionalScreen && d.permissions.screen === 'granted') {
        lines.push(T('sdDScreenCache'));
      }
      if (d.hints && d.hints.length) lines.push(T('sdDSuggest', { v: d.hints.join('；') }));
    } catch (err) {
      lines.push(T('sdDFail', { v: err && err.message ? err.message : String(err) }));
    }
    const text = lines.join('\n');
    log('自检', text.replace(/\n/g, ' · '), 'info');
    setStatus(T('sdDoctorDone'));
    toast(text);
  }

  let voiceBusy = false;
  function applyVoiceStatus(st) {
    const sel = els().voiceEngine;
    const tip = els().voiceStatus;
    if (!sel || !st) return;
    const models = Array.isArray(st.models) ? st.models : [];
    const isMac = st.platform === 'darwin';
    const isWin = st.platform === 'win32';
    const localLabel = isMac ? T('sdEngineAppleLabel') : isWin ? T('sdEngineWinLabel') : T('sdEngineSysLabel');
    const curVal = st.engine === 'whisper' ? 'whisper:' + st.whisperModel : 'apple';
    sel.innerHTML =
      '<option value="apple">' + localLabel + '</option>' +
      (isMac
        ? models
            .map((m) => '<option value="whisper:' + m.id + '">' + esc(m.name) + (m.installed ? '（' + T('whisperInstalled') + '）' : '（' + T('whisperNeed', { size: esc(m.sizeLabel) }) + '）') + '</option>')
            .join('')
        : '');
    sel.value = isMac ? curVal : 'apple';
    if (tip) {
      const m = models.find((x) => x.id === st.whisperModel);
      if (st.engine === 'whisper' && isMac) tip.textContent = 'Whisper · ' + (m ? m.name.replace('Whisper ', '') : st.whisperModel);
      else if (!st.bin.ok && isMac) tip.textContent = T('whisperOptional');
      else if (!isMac) tip.textContent = T('whisperUsing', { label: localLabel });
      else tip.textContent = '';
    }
  }

  function refreshVoiceEngine() {
    const d = desktop();
    if (!d || !d.skydive || typeof d.skydive.voiceStatus !== 'function') return;
    d.skydive
      .voiceStatus()
      .then((st) => applyVoiceStatus(st))
      .catch(() => {});
  }

  async function onVoiceEngineChange() {
    const sel = els().voiceEngine;
    const d = desktop();
    if (!sel || voiceBusy || !d || !d.skydive) return;
    const val = sel.value;
    const patch = val === 'apple' ? { engine: 'apple' } : { engine: 'whisper', whisperModel: val.split(':')[1] };
    voiceBusy = true;
    try {
      let r = await d.skydive.voiceSet(patch);
      if (r && r.ok) {
        toast(val === 'apple' ? T('engineAppleToast') : T('engineWhisperToast'));
        applyVoiceStatus(r.status);
        return;
      }
      const st = r && r.status;
      if (patch.engine !== 'whisper') {
        toast((r && r.error) || T('switchFail'));
        refreshVoiceEngine();
        return;
      }
      // 选了 Whisper 但缺引擎或模型：自动补齐
      if (!st || !st.bin || !st.bin.ok) {
        toast(T('whisperInstalling'));
        if (els().voiceStatus) els().voiceStatus.textContent = T('whisperInstallingStatus');
        const ir = await d.skydive.whisperInstallEngine();
        if (!ir || !ir.ok) {
          toast((ir && ir.error) || T('whisperInstallFail'));
          applyVoiceStatus((ir && ir.status) || st);
          return;
        }
        st = ir.status;
      }
      const m = st && st.models ? st.models.find((x) => x.id === patch.whisperModel) : null;
      if (m && !m.installed) {
        toast(T('whisperDownloading', { name: m.name, size: m.sizeLabel }));
        const dr = await d.skydive.whisperDownload(patch.whisperModel);
        if (!dr || !dr.ok) {
          toast((dr && dr.error) || T('whisperDownloadFail'));
          applyVoiceStatus((dr && dr.status) || st);
          return;
        }
        st = dr.status;
      }
      r = await d.skydive.voiceSet(patch);
      if (r && r.ok) {
        toast(T('whisperEnabled'));
        applyVoiceStatus(r.status);
      } else {
        toast((r && r.error) || T('switchFail'));
        applyVoiceStatus((r && r.status) || st);
      }
    } catch (e) {
      toast(T('engineSwitchFail', { e: (e && e.message) || e }));
      refreshVoiceEngine();
    } finally {
      voiceBusy = false;
    }
  }

  function refreshModelInfo() {
    fillDeciderOptions();
    refreshVoiceEngine();
    const m = $('sdModel');
    const o = $('sdOverlay');
    if (m) {
      const p = typeof activeProfile === 'function' ? activeProfile() : null;
      m.textContent = p ? `${p.name} · ${p.model || T('modelUnset')}${p.vision === false ? T('modelNoVision') : ''}` : T('modelUnconfigured');
    }
    if (o) o.textContent = desktop() ? T('overlayReady') : T('overlayUnavailable');
  }

  function updateControls() {
    const e = els();
    if (!e.start) return;
    e.start.classList.toggle('hidden', state.running);
    e.pause.classList.toggle('hidden', !state.running);
    e.stop.classList.toggle('hidden', !state.running);
    setBtnIco(e.pause, state.paused ? 'play' : 'pause', state.paused ? T('btnResume') : T('btnPause'));
    e.goal.disabled = state.running;
    e.maxSteps.disabled = state.running;
    e.sayInput.disabled = !state.running;
    e.sayBtn.disabled = !state.running;
    e.start.disabled = !desktop();
    if (e.voiceGoal) e.voiceGoal.disabled = state.running || state.voiceBusy;
    if (e.voiceSay) e.voiceSay.disabled = !state.running || state.voiceBusy;
  }

  /* ------------------------------ 语音（二期） ------------------------------ */

  let ttsToken = 0;
  let ttsTimer = null;
  function notifyTtsState(speaking, text) {
    try {
      const d = desktop();
      if (d && d.skydive && typeof d.skydive.ttsState === 'function') d.skydive.ttsState(Boolean(speaking), text || '');
    } catch (_) {
      /* ignore */
    }
  }

  // 流式句级 TTS：长回复按句子切分，第一句立即开始播报，后续句子边讲边排队（支持 barge-in 立即打断）
  function splitSpeechChunks(text) {
    const full = String(text || '').replace(/\s+/g, ' ').trim();
    if (!full) return [];
    const raw = full.match(/[^。！？!?;；\n]+[。！？!?;；\n]?/g) || [full];
    const out = [];
    for (const part of raw) {
      const t = part.trim();
      if (!t) continue;
      if (t.length <= 64) { out.push(t); continue; }
      for (let i = 0; i < t.length; i += 56) out.push(t.slice(i, i + 56));
    }
    return out.slice(0, 24);
  }

  // 模型流式 TTS：从流式 JSON 中实时提取 say 文本，按句推入播报队列，边生成边发声
  let ttsStream = null;
  function ttsStreamFinish() {
    const st = ttsStream;
    if (!st) return;
    if (st.utterActive || st.queue.length) return;
    if (!st.done) return;
    ttsStream = null;
    if (st.full && st.full.trim()) {
      state.ttsLastStreamed = st.full.trim();
      state.ttsLastStreamedAt = Date.now();
    }
    if (st.token === ttsToken) {
      state.speaking = false;
      if (ttsTimer) { clearTimeout(ttsTimer); ttsTimer = null; }
      notifyTtsState(false, '');
    }
  }
  function ttsStreamPump() {
    const st = ttsStream;
    if (!st || st.token !== ttsToken) { ttsStream = null; return; }
    if (st.utterActive) return;
    if (!st.queue.length) { ttsStreamFinish(); return; }
    const chunk = st.queue.shift();
    st.utterActive = true;
    try {
      const u = new SpeechSynthesisUtterance(chunk);
      u.lang = 'zh-CN';
      u.rate = 1.05;
      const done = () => { st.utterActive = false; if (ttsStream === st) ttsStreamPump(); };
      u.onend = done;
      u.onerror = done;
      window.speechSynthesis.speak(u);
    } catch (_) {
      st.utterActive = false;
    }
  }
  function ttsStreamStart() {
    if (!optChecked('sdSpeakChk', true)) return null;
    if (!('speechSynthesis' in window)) return null;
    if (ttsStream) return ttsStream;
    stopSpeak();
    const token = ++ttsToken;
    if (ttsTimer) { clearTimeout(ttsTimer); ttsTimer = null; }
    window.speechSynthesis.cancel();
    ttsStream = { token, pending: '', queue: [], utterActive: false, done: false, full: '' };
    state.speaking = true;
    notifyTtsState(true, '');
    ttsTimer = setTimeout(() => { if (ttsStream && ttsStream.token === token) { ttsStream.done = true; ttsStream.queue = []; ttsStreamFinish(); } }, 90000);
    return ttsStream;
  }
  function ttsStreamFlushPending(st, force) {
    if (!st) return;
    let m;
    while ((m = st.pending.match(/^[^。！？!?;；\n]+[。！？!?;；\n]/))) {
      const piece = m[0].trim();
      st.pending = st.pending.slice(m[0].length);
      if (piece) { st.queue.push(piece); st.full += piece; }
    }
    if (force && st.pending.trim()) {
      st.full += st.pending.trim();
      st.queue.push(st.pending.trim());
      st.pending = '';
    } else if (st.pending.length > 90) {
      const cut = st.pending.slice(0, 72);
      st.pending = st.pending.slice(72);
      st.full += cut;
      st.queue.push(cut);
    }
  }
  function ttsStreamPush(delta) {
    if (!delta) return;
    const st = ttsStreamStart();
    if (!st) return;
    st.pending += String(delta);
    ttsStreamFlushPending(st, false);
    ttsStreamPump();
  }
  function ttsStreamEnd() {
    const st = ttsStream;
    if (!st) return;
    ttsStreamFlushPending(st, true);
    st.done = true;
    ttsStreamPump();
  }
  function extractPartialSay(raw) {
    const m = String(raw || '').match(/"say"\s*:\s*"((?:[^"\\]|\\[\s\S])*)/);
    if (!m) return '';
    let body = m[1];
    // 末尾可能是未完成的转义符，去掉后再解码
    while (/(^|[^\\])(\\+)$/.test(body)) body = body.replace(/(\\+)$/, (x) => x.slice(0, -1));
    try { return JSON.parse('"' + body + '"'); } catch (_) { return ''; }
  }
  function feedStreamSayTts(partialText) {
    const say = extractPartialSay(partialText);
    if (!say) return;
    if (!state.ttsSayFed || !say.startsWith(state.ttsSayFed)) {
      if (state.ttsSayFed) ttsStreamEnd();
      state.ttsSayFed = '';
      state.ttsSayActive = true;
    }
    const delta = say.slice(state.ttsSayFed.length);
    state.ttsSayFed = say;
    if (delta) ttsStreamPush(delta);
  }
  function endStreamSayTts() {
    if (state.ttsSayActive) {
      ttsStreamEnd();
      state.ttsSayActive = false;
    }
  }

  function speak(text) {
    if (!optChecked('sdSpeakChk', true)) return;
    try {
      if (!('speechSynthesis' in window)) return;
      const spoken = String(text || '').slice(0, 1200).trim();
      if (!spoken) return;
      if (state.ttsLastStreamed && spoken === state.ttsLastStreamed && Date.now() - Number(state.ttsLastStreamedAt || 0) < 30000) return;
      const chunks = splitSpeechChunks(spoken);
      if (!chunks.length) return;
      const token = ++ttsToken;
      if (ttsTimer) { clearTimeout(ttsTimer); ttsTimer = null; }
      window.speechSynthesis.cancel();
      state.speaking = true;
      notifyTtsState(true, spoken);
      const finish = () => {
        if (token !== ttsToken) return;
        state.speaking = false;
        if (ttsTimer) { clearTimeout(ttsTimer); ttsTimer = null; }
        notifyTtsState(false, '');
      };
      let index = 0;
      const speakNext = () => {
        if (token !== ttsToken) return;
        if (index >= chunks.length) { finish(); return; }
        const chunk = chunks[index++];
        const u = new SpeechSynthesisUtterance(chunk);
        u.lang = 'zh-CN';
        u.rate = 1.05;
        u.onend = speakNext;
        u.onerror = speakNext;
        window.speechSynthesis.speak(u);
      };
      ttsTimer = setTimeout(finish, Math.max(3200, spoken.length * 240 + 1800));
      speakNext();
    } catch (_) {
      /* ignore */
    }
  }

  function stopSpeak() {
    try {
      ttsStream = null;
      state.speaking = false;
      ttsToken += 1;
      if (ttsTimer) { clearTimeout(ttsTimer); ttsTimer = null; }
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
      notifyTtsState(false, '');
    } catch (_) {
      /* ignore */
    }
  }

  // 解析“这个/那里/刚才那个”：结合鼠标位置、附近 OCR 文本、当前焦点控件、DOM 聚焦元素和最近选中内容
  async function resolveDeicticReference(text) {
    const raw = String(text || '');
    if (!/(这个|那个|这里|那里|这儿|那儿|它|刚才|上一个|第二个)/.test(raw)) return raw;
    const parts = [];
    let pc = null;
    try {
      const d = desktop();
      if (d && d.skydive && typeof d.skydive.pointerContext === 'function') pc = await d.skydive.pointerContext();
    } catch (_) {}
    if (pc && Number.isFinite(pc.x) && Number.isFinite(pc.y)) {
      parts.push(`鼠标位于屏幕 (${Math.round(pc.x)}, ${Math.round(pc.y)})`);
      const boxes = Array.isArray(state.lastOcr) ? state.lastOcr : [];
      if (boxes.length) {
        const off = state.captureOffset || { x: 0, y: 0 };
        const px = pc.x - (Number(off.x) || 0);
        const py = pc.y - (Number(off.y) || 0);
        let best = null;
        let bestD = 1e9;
        for (const b of boxes) {
          const bx = b.cx !== undefined ? b.cx : b.x;
          const by = b.cy !== undefined ? b.cy : b.y;
          const d2 = Math.hypot((Number(bx) || 0) - px, (Number(by) || 0) - py);
          if (d2 < bestD) { bestD = d2; best = b; }
        }
        if (best && bestD < 260) parts.push(`鼠标附近文字「${String(best.text || best.t || '').slice(0, 60)}」`);
      }
    }
    const ax = state.lastAx;
    if (ax && Array.isArray(ax.elements)) {
      const focused = ax.elements.find((e) => e && (e.focused || /focused/i.test(String(e.state || '')))) || ax.elements.find((e) => e && e.value);
      if (focused) parts.push(`当前焦点控件「${String(focused.title || focused.role || '').slice(0, 40)}${focused.value ? '：' + String(focused.value).slice(0, 60) : ''}」`);
    }
    const dom = Array.isArray(state.lastDom) ? state.lastDom : [];
    const active = dom.find((e) => e && e.focused);
    if (active) parts.push(`网页焦点元素「${String(active.text || active.placeholder || active.tag || '').slice(0, 60)}」`);
    if (pc && pc.clipboard) parts.push(`最近复制/选中内容「${String(pc.clipboard).slice(0, 120)}」`);
    if (state.history && state.history.length) parts.push(`上一步操作：${String(state.history[state.history.length - 1]).slice(0, 120)}`);
    if (!parts.length) return raw;
    state.stats.refs = (state.stats.refs || 0) + 1;
    const ctx = parts.join('；');
    log('指代', '解析上下文：' + ctx, 'info');
    return raw + '\n[指代上下文：' + ctx + ']';
  }

  // Guide 模式：标注后等待用户点击或界面变化，再重新观察继续；用户说“剩下的你来做”会切到 Act
  async function guideWaitForUser(desc, explain) {
    if (state.runMode !== 'guide') return;
    state.stats.guideWaits = (state.stats.guideWaits || 0) + 1;
    const base = await perceptionTextOnly().catch(() => null);
    const sig0 = base ? perceptionSignature(base) : '';
    setStatus(T('guideStatus'), 'paused');
    pushBar('paused', T('guideBar'));
    speak(explain || desc);
    const deadline = Date.now() + 180000;
    while (!state.stopped && state.running && state.runMode === 'guide') {
      if (state.paused) { await sleep(400); continue; }
      if (state.guideSwitch) { state.guideSwitch = false; return; }
      if (state.interjections.some((t) => /剩下的|你来做|帮我做|交给你/.test(String(t || '')))) return;
      const cur = await perceptionTextOnly().catch(() => null);
      const sig = cur ? perceptionSignature(cur) : '';
      if (sig0 && sig && sig !== sig0) {
        log('Guide', '检测到界面已变化，重新观察并给出下一步', 'info');
        state.needVisualNext = true;
        state.interjections.push('[Guide] 用户已完成上一步操作，界面已变化，请重新观察当前界面并继续指导下一步。');
        return;
      }
      if (Date.now() > deadline) {
        log('Guide', '等待用户操作超时（3 分钟），重新观察当前界面', 'warn');
        state.needVisualNext = true;
        return;
      }
      await sleep(750);
    }
  }

  async function transcribe(seconds) {
    const d = desktop();
    try {
      if (d && typeof d.skydive.stt === 'function') {
        return await d.skydive.stt(seconds || 8);
      }
      const r = await postJson('/api/stt', { seconds: seconds || 8, locale: 'zh-CN', mixed: true });
      return r || { error: T('voiceNoResponse') };
    } catch (err) {
      return { error: err && err.message ? err.message : String(err) };
    }
  }

  // 流式语音识别：桌面端走主进程 SSE 转发，网页端直接读 /api/stt/stream
  async function transcribeStream(seconds, onPartial, opts) {
    const d = desktop();
    if (d && d.skydive && typeof d.skydive.sttStream === 'function') {
      let off = null;
      if (typeof d.skydive.onSttPartial === 'function') {
        off = d.skydive.onSttPartial((payload) => {
          const t = typeof payload === 'string' ? payload : (payload && payload.text) || '';
          if (t && typeof onPartial === 'function') { try { onPartial(String(t)); } catch (_) {} }
        });
      }
      try {
        const payload = opts && opts.hold ? { seconds: seconds || 20, hold: true } : seconds || 15;
        return await d.skydive.sttStream(payload);
      } finally {
        if (typeof off === 'function') { try { off(); } catch (_) {} }
      }
    }
    try {
      const res = await fetch('/api/stt/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seconds: seconds || 8, locale: 'zh-CN', mixed: true }),
      });
      if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let out = { text: '' };
      while (true) {
        const step = await reader.read();
        if (step.done) break;
        buf += dec.decode(step.value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          try {
            const ev = JSON.parse(line.slice(5).trim());
            if (ev.type === 'partial' && ev.text) {
              if (typeof onPartial === 'function') { try { onPartial(String(ev.text)); } catch (_) {} }
            } else if (ev.type === 'final') {
              out = { text: String(ev.text || '') };
            } else if (ev.type === 'error') {
              out = { error: String(ev.error || T('voiceRecogFail')) };
            }
          } catch (_) {}
        }
      }
      return out;
    } catch (err) {
      return { error: err && err.message ? err.message : String(err) };
    }
  }

  function releasePttVoice() {
    if (!state.pttHold) return;
    state.pttHold = false;
    if (state.pttReleaseTimer) {
      clearTimeout(state.pttReleaseTimer);
      state.pttReleaseTimer = null;
    }
    const d = desktop();
    if (d && d.skydive && typeof d.skydive.sttAbort === 'function') {
      try { d.skydive.sttAbort().catch(() => {}); } catch (_) {}
    }
  }

  // 语音实时波形 + VAD 静音自动断句（WebAudio，仅用于界面波形与端点检测，不落盘）
  let voiceMeter = null;
  async function startVoiceMeter(opts) {
    stopVoiceMeter();
    const wave = $('sdVoiceWave');
    const options = opts || {};
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') return null;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {} return null; }
      const ctx = new AC();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.65;
      src.connect(analyser);
      const buf = new Uint8Array(analyser.frequencyBinCount);
      const meter = { stream, ctx, src, analyser, raf: 0, active: true, spoken: false, quietSince: 0, stopped: false };
      const bars = wave ? Array.from(wave.querySelectorAll('i')) : [];
      const tick = () => {
        if (!meter.active || meter.stopped) return;
        analyser.getByteFrequencyData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length) / 255;
        if (bars.length) {
          const levels = [0.15, 0.3, 0.48, 0.68, 0.55, 0.38, 0.22, 0.12];
          bars.forEach((b, i) => {
            const v = Math.max(0.08, Math.min(1, rms * 3.2 * levels[i] + rms * 0.9));
            b.style.transform = `scaleY(${v.toFixed(2)})`;
          });
        }
        if (options.vad) {
          const now = Date.now();
          if (rms > 0.055) {
            meter.spoken = true;
            meter.quietSince = 0;
          } else if (meter.spoken) {
            if (!meter.quietSince) meter.quietSince = now;
            if (now - meter.quietSince > (options.silenceMs || 1150)) {
              meter.stopped = true;
              if (typeof options.onSilence === 'function') { try { options.onSilence(); } catch (_) {} }
            }
          }
        }
        meter.raf = requestAnimationFrame(tick);
      };
      meter.raf = requestAnimationFrame(tick);
      voiceMeter = meter;
      return meter;
    } catch (_) {
      return null;
    }
  }

  function stopVoiceMeter() {
    const m = voiceMeter;
    voiceMeter = null;
    if (!m) return;
    m.active = false;
    m.stopped = true;
    try { if (m.raf) cancelAnimationFrame(m.raf); } catch (_) {}
    try { m.src && m.src.disconnect(); } catch (_) {}
    try { m.ctx && m.ctx.close(); } catch (_) {}
    try { m.stream && m.stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    const wave = $('sdVoiceWave');
    if (wave) wave.querySelectorAll('i').forEach((b) => { b.style.transform = 'scaleY(0.12)'; });
  }

  async function captureVoiceSnapshot(text) {
    const d = desktop();
    let pc = null;
    try {
      if (d && d.skydive && typeof d.skydive.pointerContext === 'function') pc = await d.skydive.pointerContext();
    } catch (_) {}
    const ring = Array.isArray(state.frameRing) ? state.frameRing.slice(-3) : [];
    const lastFrame = ring.length ? ring[ring.length - 1] : null;
    state.voiceSnapshot = {
      at: Date.now(),
      text: String(text || '').slice(0, 120),
      step: state.step,
      pointer: pc && Number.isFinite(pc.x) ? { x: Math.round(pc.x), y: Math.round(pc.y) } : null,
      clipboard: pc && pc.clipboard ? String(pc.clipboard).slice(0, 120) : '',
      frameCount: ring.length,
      lastFrameAt: lastFrame ? lastFrame.at : null,
      lastFrameStep: lastFrame ? lastFrame.step : null,
    };
    const where = state.voiceSnapshot.pointer ? `鼠标 (${state.voiceSnapshot.pointer.x}, ${state.voiceSnapshot.pointer.y})` : '鼠标位置未知';
    log('语音', `已绑定语音时刻画面：步骤 #${state.step}，${where}，近期变化帧 ${ring.length} 张`, 'info');
    return state.voiceSnapshot;
  }

  function bindVoiceConversationMode() {
    const sel = $('sdVoiceConversationMode');
    if (!sel) return;
    const modeWasExplicit = localStorage.getItem('astra.voice_conversation_mode_user_set') === '1';
    const savedMode = localStorage.getItem('astra.voice_conversation_mode');
    sel.value = modeWasExplicit && ['wake', 'ptt', 'continuous'].includes(savedMode) ? savedMode : 'continuous';
    localStorage.setItem('astra.voice_conversation_mode', sel.value);
    const badge = $('sdVoiceListenState');
    const labels = { wake: T('voiceWaitWake'), ptt: T('voiceWaitPtt'), continuous: T('voiceContinuousIdle') };
    if (badge) badge.textContent = labels[sel.value] || T('voiceIdle');
    sel.addEventListener('change', async () => {
      localStorage.setItem('astra.voice_conversation_mode', sel.value);
      localStorage.setItem('astra.voice_conversation_mode_user_set', '1');
      if (badge) badge.textContent = labels[sel.value] || T('voiceIdle');
      const d = desktop();
      if (d && d.skydive && typeof d.skydive.voiceMode === 'function') {
        const r = await d.skydive.voiceMode(sel.value);
        if (badge && r) badge.textContent = r.listening ? T('voiceListeningNow') : labels[sel.value];
      }
    });
    const d = desktop();
    if (d && d.skydive) {
      if (typeof d.skydive.voiceMode === 'function') d.skydive.voiceMode(sel.value).catch(() => {});
      if (typeof d.skydive.onVoiceState === 'function') d.skydive.onVoiceState((r) => {
        if (badge) badge.textContent = r.listening ? T('voiceListeningNow') : labels[r.mode || sel.value] || T('voiceIdle');
      });
    }
  }

  async function voiceInput(mode, autoStart, opts) {
    const holdToTalk = Boolean(opts && opts.holdToTalk);
    if (state.voiceBusy) { stopSpeak(); toast(holdToTalk ? T('voiceListeningToast') : T('voiceInterrupted')); return; }
    if (state.speaking) { stopSpeak(); state.stats.bargeIns = (state.stats.bargeIns || 0) + 1; log('语音', '检测到用户说话，已打断播报（barge-in）', 'info'); }
    const btn = mode === 'goal' ? els().voiceGoal : els().voiceSay;
    const targetInput = mode === 'goal' ? els().goal : els().sayInput;
    state.voiceBusy = true;
    const tVoice = Date.now();
    let voiceFirstRecorded = false;
    if (holdToTalk) state.pttHold = true;
    if (btn) {
      btn.classList.add('sd-listening');
      btn.textContent = holdToTalk ? T('voiceListeningHold') : T('voiceListeningTap');
    }
    updateControls();
    const listenBadge = $('sdVoiceListenState');
    if (listenBadge) listenBadge.textContent = T('voiceListeningNowDots');
    if (targetInput) targetInput.value = '';
    let lastPartial = '';
    setStatus(holdToTalk ? T('voiceStatusHold') : T('voiceStatusTap'), 'paused');
    try {
      // 实时波形 + 非按住说话时用 VAD 静音自动断句
      startVoiceMeter({
        vad: !holdToTalk,
        silenceMs: 1150,
        onSilence: () => {
          if (holdToTalk) return;
          log('语音', '检测到静音端点，自动结束本轮聆听', 'info');
          releasePttVoice();
        },
      }).catch(() => {});
      const r = await transcribeStream(holdToTalk ? 25 : 15, (p) => {
        const t = String(p || '');
        if (!t || t === lastPartial) return;
        lastPartial = t;
        if (!voiceFirstRecorded) { voiceFirstRecorded = true; recordPerf('voicefirst', Date.now() - tVoice); }
        // 流式识别内容实时写入任务输入框：每次用最新识别结果整段替换
        if (targetInput) {
          targetInput.value = t;
          try { targetInput.scrollTop = targetInput.scrollHeight; } catch (_) {}
        }
      }, { hold: holdToTalk });
      if (r && r.error) {
        const msg = String(r.error);
        setStatus(T('voiceFailStatus', { msg }), 'warn');
        log('语音', msg, 'warn');
        toast(T('voiceFailToast'));
        if (/NO_SPEECH_PERM|NO_MIC_PERM|权限/.test(msg)) {
          log(
            '语音',
            clientIsMac()
              ? '首次使用语音需要在「系统设置 → 隐私与安全性 → 麦克风 / 语音识别」里允许 Astra 工作台，然后重启应用'
              : '首次使用语音需要在 Windows「设置 → 隐私和安全性 → 麦克风」里允许桌面应用访问麦克风，然后重试',
            'warn'
          );
        }
        return;
      }
      let text = r && r.text ? String(r.text).trim() : '';
      if (!text && lastPartial && !(r && r.error && !/abort|cancel|停止/i.test(String(r.error)))) text = String(lastPartial).trim();
      if (!voiceFirstRecorded) { voiceFirstRecorded = true; recordPerf('voicefirst', Date.now() - tVoice); }
      if (!text) {
        setStatus(holdToTalk ? T('voiceTooShort') : T('voiceNoSpeech'), 'warn');
        return;
      }
      if (mode === 'goal') {
        const g = els().goal;
        // 最终结果直接覆盖为最终文本（不再与旧内容拼接）
        g.value = text;
        setStatus(T('voiceFilled', { text }));
        log('语音', '语音目标：' + text, 'info');
        if (autoStart && String(text).trim() && !state.running) {
          log('语音', 'Push-to-Talk 目标已收到，自动开始执行', 'info');
          await sleep(120);
          if (!state.running) startSkydive();
        } else {
          speak(T('voiceGoalFilledSpeak'));
        }
      } else {
        if (state.itp && state.itp.id) {
          await itpPushSource(text);
          return;
        }
        if (targetInput) targetInput.value = '';
        await captureVoiceSnapshot(text);
        const resolved = await resolveDeicticReference(text);
        addInterjection(resolved);
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      setStatus(T('voiceErrStatus', { msg }), 'error');
    } finally {
      stopVoiceMeter();
      state.voiceBusy = false;
      state.pttHold = false;
      if (state.pttReleaseTimer) {
        clearTimeout(state.pttReleaseTimer);
        state.pttReleaseTimer = null;
      }
      if (btn) {
        btn.classList.remove('sd-listening');
        setBtnIco(btn, 'mic', mode === 'goal' ? T('voiceGoal') : T('voiceSay'));
      }
      updateControls();
      const listenBadge = $('sdVoiceListenState');
      const modeSel = $('sdVoiceConversationMode');
      if (listenBadge) listenBadge.textContent = modeSel && modeSel.value === 'ptt' ? T('voiceWaitPtt') : T('voiceIdle');
    }
  }

  /* ------------------------------ 权限检测与引导（macOS） ------------------------------ */

  async function refreshPermissions() {
    const d = desktop();
    if (!d || typeof d.skydive.permissionStatus !== 'function') {
      renderPermissions();
      return null;
    }
    try {
      state.perm = await d.skydive.permissionStatus();
    } catch (_) {
      /* 老版本主进程没有该接口时忽略 */
    }
    renderPermissions();
    return state.perm;
  }

  function screenPermissionOk(st) {
    if (!st) return true;
    return st.screen === 'granted' || st.functionalScreen === true;
  }

  function permissionsReady(st, opts) {
    if (!st) return true;
    if (st.platform !== 'darwin') return true;
    const needScreen = !(opts && opts.needScreen === false);
    return (!needScreen || screenPermissionOk(st)) && st.accessibility;
  }

  function renderPermissions() {
    const e = els();
    if (!e.perm) return;
    const st = state.perm || {};
    if (st.platform !== 'darwin') {
      e.perm.classList.add('hidden');
      return;
    }
    const badScreen = !screenPermissionOk(st);
    const badAx = !st.accessibility;
    if (!badScreen && !badAx) {
      e.perm.classList.add('hidden');
      return;
    }
    e.perm.classList.remove('hidden');
    const lines = [];
    if (badScreen) {
      const why = st.screen === 'denied' ? T('screenDenied') : st.screen === 'not-determined' ? T('screenNotDetermined') : T('screenUnknown', { st: st.screen });
      let detail = why;
      if (st.functionalScreen === false) detail += T('screenTestFail', { err: st.screenError ? T('screenTestFailErr', { err: st.screenError }) : '' });
      lines.push(T('permScreenLine', { detail }));
    } else if (st.functionalScreen === true && st.screen !== 'granted') {
      lines.push(T('screenOkCache', { st: st.screen }));
    } else {
      lines.push(T('screenGranted'));
    }
    if (badAx) {
      lines.push(T('axNotGranted'));
    } else {
      lines.push(T('axGranted'));
    }
    if (e.permText) e.permText.innerHTML = lines.map((t) => esc(t)).join('<br>');
    if (e.permScreen) e.permScreen.classList.toggle('hidden', !badScreen);
    if (e.permGrant) e.permGrant.classList.toggle('hidden', !(badScreen && st.screen === 'not-determined'));
    if (e.permRelaunch) e.permRelaunch.classList.toggle('hidden', false);
    if (e.permAx) e.permAx.classList.toggle('hidden', !badAx);
  }

  function syncModeSwitch(on) {
    const chk = $('skydiveModeChk');
    if (chk) chk.checked = Boolean(on);
  }

  function openModal(notice) {
    state.open = true;
    syncModeSwitch(true);
    els().modal.classList.remove('hidden');
    if (notice) state.voiceNotice = String(notice);
    const d = desktop();
    // 语音触发但需要用户处理（缺权限/缺模型等）时，面板可能是隐藏的：主动把主窗口唤出来，避免警告只画在隐藏窗口里
    if (d && typeof d.skydive.restoreMain === 'function') {
      try { d.skydive.restoreMain(); } catch (_) {}
    }
    if (d && typeof d.skydive.panelVisible === 'function') d.skydive.panelVisible(true);
    refreshModelInfo();
    refreshVoiceEngine();
    refreshShareSources(false).catch(() => {});
    renderPerf();
    updateControls();
    refreshPermissions().then((st) => {
      if (state.voiceNotice) {
        setStatus(state.voiceNotice, 'warn');
        state.voiceNotice = '';
        return;
      }
      if (st && !permissionsReady(st) && !state.running) {
        setStatus(T('permMissingWarn'), 'warn');
      } else if (!state.running) {
        setStatus(T('readyGoal'));
      }
    });
    if (!desktop()) {
      setStatus(T('desktopRequired'), 'warn');
    }
    if (!state.running) {
      setTimeout(() => {
        try {
          els().goal.focus();
        } catch (_) {
          /* ignore */
        }
      }, 50);
    }
  }

  // 只收起面板视图：不改动待命总开关、不收小图标，后台待命聆听继续。供面板 × / 遮罩点击使用。
  function collapsePanel() {
    stopSpeak();
    state.open = false;
    els().modal.classList.add('hidden');
    const d = desktop();
    if (d && typeof d.skydive.panelVisible === 'function') d.skydive.panelVisible(false);
  }

  function closeModal() {
    // 运行中关闭面板不打断任务：后台继续由悬浮控制条 / 小图标控制，可随时再点图标打开查看
    stopSpeak();
    state.open = false;
    const wasRunning = Boolean(state.running);
    syncModeSwitch(false);
    els().modal.classList.add('hidden');
    const d = desktop();
    if (d && typeof d.skydive.panelVisible === 'function') d.skydive.panelVisible(false);
    // 未在运行时关闭面板即退出待命：收起顶部小图标并停聆听，避免图标残留被后端置顶兜底重新拉起；
    // 任务运行中保留小图标，供后台继续控制。
    if (!wasRunning && d && d.skydive && typeof d.skydive.iconVisible === 'function') {
      d.skydive.iconVisible(false);
    }
  }

  function barState(status, text) {
    const modeNames = { act: 'Act', background: T('modeBg'), watch: 'Watch', dry: T('modeDry'), guide: 'Guide' };
    return { status, text: String(text || '').slice(0, 80), paused: state.paused, mode: state.runMode || 'act', modeLabel: modeNames[state.runMode || 'act'] || 'Act', fullDuplex: Boolean(state.fullDuplex) };
  }

  function barEnabled() {
    return optChecked('sdBarChk', false);
  }

  function pushBar(status, text) {
    if (!barEnabled()) return;
    const d = desktop();
    if (d) d.skydive.barUpdate(barState(status, text));
  }

  /* ------------------------------ 模型输出解析与动作执行 ------------------------------ */

  function normalizeActionName(raw) {
    const s = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    const map = {
      left_click: 'click',
      single_click: 'click',
      leftclick: 'click',
      doubleclick: 'double_click',
      dblclick: 'double_click',
      double: 'double_click',
      rightclick: 'right_click',
      middle_click: 'click',
      clicktext: 'click_text',
      click_label: 'click_text',
      click_text_by_ocr: 'click_text',
      text: 'type',
      input: 'type',
      type_text: 'type',
      press: 'key',
      keypress: 'key',
      hotkey: 'key',
      keys: 'key',
      finish: 'done',
      complete: 'done',
      end: 'done',
      stop: 'done',
      speak: 'say',
      answer: 'say',
      ask_user: 'ask',
      ask_question: 'ask',
      question: 'ask',
      clarify: 'ask',
      openapp: 'open_app',
      open_application: 'open_app',
      launch_app: 'open_app',
      launch: 'open_app',
      look: 'see',
      view: 'see',
      view_screen: 'see',
      need_screenshot: 'see',
      request_screenshot: 'see',
      screenshot: 'see',
      plan: 'plan',
      set_plan: 'plan',
      plan_steps: 'plan',
      task_plan: 'plan',
      todo: 'plan',
      update_plan: 'update_plan',
      plan_status: 'update_plan',
      todo_status: 'update_plan',
    };
    return map[s] || s;
  }

  function extractJsonValues(text) {
    const out = [];
    const t = String(text || '');
    let i = 0;
    while (i < t.length) {
      const ch = t[i];
      if (ch === '{' || ch === '[') {
        const open = ch;
        const close = ch === '{' ? '}' : ']';
        let depth = 0;
        let inStr = false;
        let esc = false;
        let j = i;
        for (; j < t.length; j++) {
          const c = t[j];
          if (inStr) {
            if (esc) esc = false;
            else if (c === '\\') esc = true;
            else if (c === '"') inStr = false;
          } else if (c === '"') inStr = true;
          else if (c === open) depth++;
          else if (c === close) {
            depth--;
            if (depth === 0) {
              j++;
              break;
            }
          }
        }
        if (depth === 0) {
          const slice = t.slice(i, j);
          try {
            const v = JSON.parse(slice);
            if (v && typeof v === 'object') {
              out.push(v);
              i = j;
              continue;
            }
          } catch (_) {
            /* try next start */
          }
        }
      }
      i++;
    }
    return out;
  }

  function parseModelOutput(raw) {
    let t = String(raw || '').trim();
    if (!t) return null;
    t = t.replace(/```(?:json)?/gi, '').trim();
    const values = extractJsonValues(t);
    if (!values.length) return null;
    const actions = [];
    let say = '';
    let sawDone = false;
    const addSay = (v) => {
      const x = String(v || '').trim();
      if (!x) return;
      if (!say) say = x;
      else if (!say.includes(x) && !x.includes(say)) say = say + ' ' + x;
    };
    const pushObj = (o) => {
      if (!o || typeof o !== 'object') return;
      const list = Array.isArray(o.actions) ? o.actions : typeof o.action === 'string' ? [o] : [];
      if (typeof o.say === 'string' && !list.some((a) => a && a.action === 'say')) addSay(o.say);
      for (const a of list) {
        if (sawDone) break;
        if (!a || typeof a !== 'object' || typeof a.action !== 'string') continue;
        const norm = Object.assign({}, a, { action: normalizeActionName(a.action) });
        if (norm.action === 'say') {
          addSay(norm.say || norm.text || norm.summary || '');
          continue;
        }
        actions.push(norm);
        if (norm.action === 'done') {
          sawDone = true;
          if (!norm.summary && norm.say) norm.summary = norm.say;
          break;
        }
      }
    };
    for (const v of values) {
      if (Array.isArray(v)) pushObj({ actions: v });
      else pushObj(v);
      if (sawDone) break;
    }
    say = say ? String(say).slice(0, 200) : '';
    if (!actions.length) {
      if (!say) return null;
      return { actions: [{ action: 'say', say }], say };
    }
    let finalActions = actions;
    if (finalActions.length > 5) {
      finalActions = sawDone ? finalActions.slice(0, 4).concat(finalActions[finalActions.length - 1]) : finalActions.slice(0, 5);
    }
    return { actions: finalActions, say };
  }

  function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }

  function findOcrBox(boxes, query) {
    const q = String(query || '').replace(/\s+/g, '').toLowerCase();
    if (!q) return null;
    let best = null;
    let bestScore = Infinity;
    for (const b of boxes || []) {
      const t = String(b.text || '').replace(/\s+/g, '').toLowerCase();
      if (!t) continue;
      let score = Infinity;
      if (t === q) score = 0;
      else if (t.includes(q)) score = 1 + (t.length - q.length) * 0.01;
      else if (q.length >= 3 && q.includes(t) && t.length >= 2) score = 2 + (q.length - t.length) * 0.01;
      if (score < bestScore) {
        bestScore = score;
        best = b;
      }
    }
    return best;
  }

  function findDomElement(elements, query) {
    const q = String(query || '').replace(/\s+/g, '').toLowerCase();
    if (!q) return null;
    let best = null;
    let bestScore = Infinity;
    for (const el of elements || []) {
      const t = String(el.text || '').replace(/\s+/g, '').toLowerCase();
      if (!t) continue;
      let score = Infinity;
      if (t === q) score = 0;
      else if (t.includes(q)) score = 1 + (t.length - q.length) * 0.01;
      else if (q.length >= 2 && q.includes(t) && t.length >= 1) score = 2 + (q.length - t.length) * 0.01;
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  }

  function resolveClickText(a, imgW, imgH, ocrBoxes, domElements) {
    const q = a.text || a.query || '';
    const box = findOcrBox(ocrBoxes, q);
    if (box) {
      return {
        x: Math.round((Number(box.x) + Number(box.w) / 2) * imgW),
        y: Math.round((Number(box.y) + Number(box.h) / 2) * imgH),
        text: String(box.text || ''),
        source: 'OCR',
      };
    }
    const domHit = findDomElement(domElements, q);
    if (domHit) {
      return { x: Math.round(Number(domHit.x)), y: Math.round(Number(domHit.y)), text: String(domHit.text || ''), source: 'DOM' };
    }
    return null;
  }

  function describeAction(a, imgW, imgH, ocrBoxes, domElements) {
    switch (a.action) {
      case 'click':
        return T('actClick', { x: Math.round(num(a.x)), y: Math.round(num(a.y)) });
      case 'double_click':
        return T('actDbl', { x: Math.round(num(a.x)), y: Math.round(num(a.y)) });
      case 'right_click':
        return T('actRight', { x: Math.round(num(a.x)), y: Math.round(num(a.y)) });
      case 'click_text': {
        const q = String(a.text || a.query || '');
        const hit = resolveClickText(a, imgW, imgH, ocrBoxes, domElements || state.lastDom);
        return hit ? T('actClickText', { q, x: hit.x, y: hit.y }) : T('actClickTextFallback', { q });
      }
      case 'drag':
        return T('actDrag', { fx: Math.round(num(a.from_x)), fy: Math.round(num(a.from_y)), tx: Math.round(num(a.to_x)), ty: Math.round(num(a.to_y)) });
      case 'type': {
        const s = String(a.text == null ? '' : a.text);
        return T('actType', { s: s.length > 26 ? s.slice(0, 26) + '…' : s });
      }
      case 'key':
        return T('actKey', { k: String(a.keys || a.key || '') });
      case 'scroll':
        return T('actScroll', { dir: a.direction || 'down', n: clamp(Math.round(num(a.amount) || 3), 1, 30) });
      case 'wait':
        return T('actWait', { ms: clamp(Math.round(num(a.ms) || 800), 100, 10000) });
      case 'open_app':
        return T('actOpenApp', { name: String(a.name || a.app || '').trim() });
      case 'say':
        return T('actSay', { s: String(a.say || a.text || '').slice(0, 30) });
      case 'ask':
        return T('actAsk', { s: String(a.question || a.text || '').slice(0, 30) });
      case 'done':
        return T('actDone');
      case 'see':
        return T('actSee');
      default:
        return T('actUnknown', { a: a.action });
    }
  }

  async function callTool(name, args, signal) {
    const t0 = Date.now();
    const r = await postJson('/api/tool', { name, args, workspace: workspace(), owner: 'skydive', confirmed: true }, signal);
    const ms = Date.now() - t0;
    if (name === 'screenshot') recordPerf('screenshot', ms);
    else if (['mouse_click', 'mouse_drag', 'type_text', 'key_press', 'scroll', 'open_app'].includes(name)) recordPerf('act', ms);
    if (['mouse_click', 'mouse_drag', 'mouse_move'].includes(name)) recordPerf('mouse', ms);
    return r;
  }

  /* ============ v0.13.0 · 性能基准与需求目标看板 ============ */
  function perfTracker() {
    if (!state.perf && typeof AstraPerf !== 'undefined') state.perf = AstraPerf.createTracker();
    if (state.perf && typeof AstraPerf !== 'undefined') AstraPerf.tracker = state.perf;
    return state.perf;
  }

  function recordPerf(kind, ms) {
    if (typeof AstraPerf === 'undefined') return;
    const t = perfTracker();
    if (t) AstraPerf.record(t, kind, ms);
  }

  function recordPerfTask(ok) {
    if (typeof AstraPerf === 'undefined') return;
    const t = perfTracker();
    if (t) AstraPerf.recordTask(t, ok);
  }

  function renderPerf() {
    const table = $('sdPerfTable');
    const sumEl = $('sdPerfSummary');
    if (!table || typeof AstraPerf === 'undefined') return;
    const t = perfTracker();
    const rows = AstraPerf.evaluateTargets(t);
    const alerts = $('sdPerfAlerts');
    const currentAlerts = window.AstraRuntimeMonitor && window.AstraRuntimeMonitor.state.alerts || [];
    if (alerts) alerts.innerHTML = currentAlerts.length ? currentAlerts.map((a) => `<div class="sd-perf-row fail"><span>⚠ ${esc(a.code)}</span><b>${esc(a.text)}</b></div>`).join('') : '<span class="sd-meta">' + T('perfSampling') + '</span>';
    table.innerHTML = rows.map((r) => {
      const u = r.unit === 'n' ? '' : r.unit || '';
      const target = r.metric === 'success_rate' ? `≥${r.limit}%` : (r.higher ? `≥${r.limit}${u}` : r.metric === 'count' ? `≤${r.limit}${u}` : `<${r.limit}${u || 'ms'}`);
      const label = r.status === 'pass' ? T('perfPass') : r.status === 'fail' ? T('perfFail') : T('perfNoData');
      return `<div class="sd-perf-row ${r.status}" title="${esc(T('perfNote_' + r.key))}">
        <span>${esc(T('perfLabel_' + r.key))}</span>
        <b>${esc(AstraPerf.formatValue(r.value, r.unit))}</b>
        <span class="sd-perf-target">${target}</span>
        <span class="sd-perf-badge">${label}</span>
      </div>`;
    }).join('');
    if (sumEl) {
      const pass = rows.filter((r) => r.status === 'pass').length;
      const fail = rows.filter((r) => r.status === 'fail').length;
      const no = rows.filter((r) => r.status === 'no-data').length;
      const success = (t && t.tasks && t.tasks.total) ? T('perfSuccessRate', { v: Math.round((t.tasks.ok / t.tasks.total) * 100) }) : '';
      sumEl.textContent = T('perfSummary2', { p: pass, f: fail, n: no, success });
    }
  }

  async function runPerfBenchmark() {
    if (state.perfBusy) return;
    state.perfBusy = true;
    const btn = $('sdPerfRun');
    if (btn) { btn.disabled = true; btn.textContent = T('perfRunning'); }
    log('性能', '开始运行本地基准：3 轮感知 + 截图（仅测本机耗时，不调用模型）', 'info');
    setStatus(T('perfRunningStatus'), 'paused');
    let shotOk = 0;
    try {
      for (let i = 1; i <= 3; i++) {
        const t0 = Date.now();
        let p = null;
        try { p = await postJson('/api/perception', { withAx: true, withBrowser: true, withScreen: true, withOcr: false }); } catch (_) {}
        recordPerf('observe', Date.now() - t0);
        try {
          const region = currentShareRegion(p, p && p.screen ? p.screen : null);
          const args = region ? { x: region.x, y: region.y, width: region.w, height: region.h } : {};
          const shot = await callTool('screenshot', args);
          if (shot && !shot.error && shot.images && shot.images[0]) shotOk += 1;
        } catch (_) {}
        await sleep(120);
      }
      renderPerf();
      const rows = AstraPerf.evaluateTargets(perfTracker());
      const pass = rows.filter((r) => r.status === 'pass').length;
      const fail = rows.filter((r) => r.status === 'fail').length;
      log('性能', `本地基准完成：截图成功 ${shotOk}/3，达标 ${pass} 项，未达标 ${fail} 项（详情见面板性能基准）`, shotOk ? 'ok' : 'warn');
      setStatus(T('perfDoneStatus', { p: pass, f: fail }));
      toast(T('perfDoneToast'));
    } finally {
      state.perfBusy = false;
      if (btn) { btn.disabled = false; btn.textContent = T('perfRun'); }
      renderPerf();
    }
  }

  function pointInBounds(x, y, imgW, imgH, label) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return `坐标不是数字：${label}`;
    if (x < 0 || y < 0 || x > imgW || y > imgH) return `坐标 (${x}, ${y}) 超出截图范围 ${imgW}x${imgH}`;
    return '';
  }

  function coordinateActionError(a, imgW, imgH) {
    if (!Number.isFinite(Number(imgW)) || !Number.isFinite(Number(imgH)) || Number(imgW) <= 0 || Number(imgH) <= 0) return '截图尺寸无效，已取消动作并重新观察';
    const kind = String(a && a.action || '');
    if (/^(click|double_click|right_click)$/.test(kind)) return pointInBounds(Math.round(num(a.x)), Math.round(num(a.y)), imgW, imgH, kind);
    if (kind === 'drag') {
      for (const [x, y, label] of [[a.from_x, a.from_y, 'from'], [a.to_x, a.to_y, 'to']]) {
        const bad = pointInBounds(Math.round(num(x)), Math.round(num(y)), imgW, imgH, label);
        if (bad) return bad;
      }
    }
    return '';
  }

  // P0：优先只截前台活动窗口区域，缩小截图与识别耗时；窗口异常/接近全屏时退回整屏
  function pickWindowRegion(perception, screen) {
    const ax = perception && perception.ax;
    const win = ax && ax.window;
    const scr = screen && screen.w && screen.h ? screen : ax && ax.screen && ax.screen.w ? ax.screen : null;
    if (!win || !scr || !scr.w || !scr.h) return null;
    const sw = Number(scr.w);
    const sh = Number(scr.h);
    const x = Math.round(Number(win.x));
    const y = Math.round(Number(win.y));
    const w = Math.round(Number(win.w));
    const h = Math.round(Number(win.h));
    if (![x, y, w, h].every(Number.isFinite) || w < 320 || h < 220) return null;
    if (x < -4 || y < -4 || x + w > sw + 4 || y + h > sh + 4) return null;
    if (w * h > sw * sh * 0.92) return null;
    return { x: Math.max(0, x), y: Math.max(0, y), w: Math.min(w, sw - Math.max(0, x)), h: Math.min(h, sh - Math.max(0, y)) };
  }

  /* ============ v0.13.0 · 共享屏幕 / 应用窗口选择与窗口跟踪 ============ */

  function shareRegionFromTarget(t) {
    if (!t || !t.bounds) return null;
    const b = t.bounds;
    const x = Math.round(Number(b.x) || 0);
    const y = Math.round(Number(b.y) || 0);
    const w = Math.round(Number(b.w !== undefined ? b.w : b.width) || 0);
    const h = Math.round(Number(b.h !== undefined ? b.h : b.height) || 0);
    if (w < 80 || h < 60) return null;
    return { x, y, w, h };
  }

  function shareStatusText() {
    const t = state.shareTarget || { kind: 'auto' };
    if (t.kind === 'display') return T('shareDisplay', { name: t.name });
    if (t.kind === 'window') return T('shareWindow', { name: t.name });
    return T('shareStatusAuto');
  }

  function renderShareStatus() {
    const el = $('sdShareStatus');
    const sel = $('sdShareSelect');
    const t = state.shareTarget || { kind: 'auto', key: 'auto' };
    if (sel) {
      const has = Array.from(sel.options).some((o) => o.value === t.key);
      sel.value = has ? t.key : 'auto';
    }
    if (!el) return;
    el.textContent = state.shareWindowLost ? T('shareWindowLost') : shareStatusText();
    el.className = 'sd-share-status' + (t.kind === 'auto' ? '' : ' active') + (state.shareWindowLost ? ' lost' : '');
  }

  function renderShareSelect() {
    const sel = $('sdShareSelect');
    if (!sel) return;
    const data = state.shareSources || { displays: [], windows: [] };
    const cur = (state.shareTarget && state.shareTarget.key) || 'auto';
    let html = '<option value="auto">' + T('shareAuto') + '</option>';
    if (data.displays && data.displays.length) {
      html += '<optgroup label="' + T('optgroupDisplay') + '">';
      for (const d of data.displays) {
        html += `<option value="${esc(d.key)}">${esc(d.name)} · ${d.bounds.w}×${d.bounds.h}</option>`;
      }
      html += '</optgroup>';
    }
    if (data.windows && data.windows.length) {
      html += '<optgroup label="' + T('optgroupWindow') + '">';
      for (const w of data.windows.slice(0, 24)) {
        html += `<option value="${esc(w.key)}">${esc(String(w.name).slice(0, 46))} · ${w.bounds.w}×${w.bounds.h}</option>`;
      }
      html += '</optgroup>';
    }
    sel.innerHTML = html;
    const exists = Array.from(sel.options).some((o) => o.value === cur);
    if (!exists && cur !== 'auto') {
      // 之前选的窗口已经关闭：保留提示但回退到自动
      state.shareWindowLost = cur.startsWith('window:');
      state.shareTarget = { kind: 'auto', key: 'auto', name: '自动（当前活动窗口 / 主屏）', bounds: null };
    }
    sel.value = state.shareTarget.key || 'auto';
    renderShareStatus();
  }

  function setShareTargetByKey(key) {
    const k = String(key || 'auto');
    if (k === 'auto') {
      state.shareTarget = { kind: 'auto', key: 'auto', name: '自动（当前活动窗口 / 主屏）', bounds: null };
      state.shareWindowLost = false;
      renderShareStatus();
      return;
    }
    const data = state.shareSources || { displays: [], windows: [] };
    const d = (data.displays || []).find((x) => x.key === k);
    if (d) {
      state.shareTarget = { kind: 'display', key: k, id: d.id, name: d.name, bounds: { x: d.bounds.x, y: d.bounds.y, w: d.bounds.w, h: d.bounds.h } };
      state.shareWindowLost = false;
      renderShareStatus();
      log('共享', `已切换为共享屏幕：${d.name}（${d.bounds.w}×${d.bounds.h}，整屏坐标偏移 ${d.bounds.x},${d.bounds.y}）`, 'info');
      return;
    }
    const w = (data.windows || []).find((x) => x.key === k);
    if (w) {
      state.shareTarget = { kind: 'window', key: k, id: w.id, app: w.app, title: w.title, name: w.name, bounds: { x: w.bounds.x, y: w.bounds.y, w: w.bounds.w, h: w.bounds.h } };
      state.shareWindowLost = false;
      renderShareStatus();
      log('共享', `已切换为共享窗口：${w.name}（${w.bounds.x},${w.bounds.y} ${w.bounds.w}×${w.bounds.h}），后续标注会跟随窗口并在窗口移动/关闭时失效`, 'info');
      return;
    }
    state.shareWindowLost = true;
    renderShareStatus();
  }

  async function refreshShareSources(force) {
    const d = desktop();
    if (!d || !d.skydive || typeof d.skydive.shareSources !== 'function') {
      const sel = $('sdShareSelect');
      if (sel) sel.innerHTML = '<option value="auto">' + T('shareAuto') + '</option>';
      renderShareStatus();
      return;
    }
    try {
      const data = await d.skydive.shareSources(Boolean(force));
      state.shareSources = data && data.ok ? { displays: data.displays || [], windows: data.windows || [] } : { displays: [], windows: [] };
      renderShareSelect();
    } catch (_) {}
  }

  // 同步取当前共享区域：用于变化帧 / 全双工高频采样（窗口位置由主流程定期刷新）
  function currentShareRegion(perception, screenInfo) {
    const t = state.shareTarget || {};
    if (t.kind === 'display' || t.kind === 'window') {
      const r = shareRegionFromTarget(t);
      if (r) return r;
      if (t.kind === 'window' && !state.shareWindowLost) state.shareWindowLost = true;
      return null;
    }
    return pickWindowRegion(perception, screenInfo);
  }

  // 异步解析共享区域：每次感知前刷新所选窗口的实时位置；窗口关闭时抛出可读错误
  async function resolveShareRegion(perception, screenInfo) {
    const t = state.shareTarget || {};
    if (t.kind === 'display') {
      const r = shareRegionFromTarget(t);
      if (!r) throw new Error(T('shareDisplayUnavailable'));
      return r;
    }
    if (t.kind === 'window') {
      const d = desktop();
      if (d && d.skydive && typeof d.skydive.windowBounds === 'function') {
        const r = await d.skydive.windowBounds(t.id);
        if (!r || !r.ok) {
          state.shareWindowLost = true;
          renderShareStatus();
          throw new Error(T('shareWindowGone', { name: t.name || t.id }));
        }
        t.bounds = { x: r.bounds.x, y: r.bounds.y, w: r.bounds.w, h: r.bounds.h };
        t.name = r.window && r.window.name ? r.window.name : t.name;
      }
      const reg = shareRegionFromTarget(t);
      if (!reg) throw new Error(T('shareWindowMinimized'));
      return reg;
    }
    return pickWindowRegion(perception, screenInfo);
  }

  function renderSharePicker() {
    const box = $('sdShareList');
    if (!box) return;
    const data = state.shareSources || { displays: [], windows: [] };
    const cur = (state.shareTarget && state.shareTarget.key) || 'auto';
    const card = (key, icon, title, sub, badge) =>
      `<button type="button" class="sd-share-card${key === cur ? ' active' : ''}" data-share-key="${esc(key)}">
        <span class="sd-share-ico">${icon}</span>
        <span class="sd-share-body"><b>${esc(title)}</b><small>${esc(sub)}</small></span>
        ${badge ? `<span class="sd-share-badge">${esc(badge)}</span>` : ''}
      </button>`;
    let html = '<div class="sd-share-section"><div class="sd-share-section-title">' + T('shareSectionDisplay') + '</div><div class="sd-share-grid">';
    if (!data.displays.length) html += '<div class="sd-meta">' + T('shareNoDisplay') + '</div>';
    for (const d of data.displays || []) {
      html += card(d.key, sdIcon('monitor'), d.name, `${d.bounds.w}×${d.bounds.h} · ${T('shareLoc', { x: d.bounds.x, y: d.bounds.y })}`, d.primary ? T('sharePrimary') : '');
    }
    html += '</div></div><div class="sd-share-section"><div class="sd-share-section-title">' + T('shareSectionWindow', { n: (data.windows || []).length }) + '</div><div class="sd-share-grid">';
    if (!data.windows || !data.windows.length) html += '<div class="sd-meta">' + T('shareNoWindow') + '</div>';
    for (const w of (data.windows || []).slice(0, 30)) {
      html += card(w.key, sdIcon('image'), w.title || w.app || T('shareUnnamed'), `${w.app} · ${w.bounds.w}×${w.bounds.h} · (${w.bounds.x}, ${w.bounds.y})`, '');
    }
    html += '</div></div>';
    box.innerHTML = html;
    if (!box.dataset.bound) {
      box.dataset.bound = '1';
      box.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-share-key]') : null;
        if (!btn) return;
        setShareTargetByKey(btn.getAttribute('data-share-key'));
        closeShareModal();
        toast(T('shareSwitched', { v: shareStatusText() }));
      });
    }
  }

  async function openShareModal() {
    const modal = $('sdShareModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    const box = $('sdShareList');
    if (box) box.innerHTML = '<div class="sd-meta">' + T('shareEnum') + '</div>';
    await refreshShareSources(true);
    renderSharePicker();
  }

  function closeShareModal() {
    const modal = $('sdShareModal');
    if (modal) modal.classList.add('hidden');
  }

  // P2：输入后用控件树的值校验输入是否生效，不再靠截图确认
  async function verifyTypedByAx(text) {
    const probe = String(text || '').trim();
    if (!probe) return { ok: false, note: '' };
    try {
      const p = await postJson('/api/perception', { withAx: true, withScreen: true });
      if (p && p.ax) state.lastAx = p.ax;
      const els = p && p.ax && Array.isArray(p.ax.elements) ? p.ax.elements : [];
      const needles = [probe.slice(0, Math.min(8, probe.length)), probe];
      const hit = els.some((el) => {
        const v = String(el.value || '') + '\n' + String(el.title || '') + '\n' + String(el.desc || '');
        return needles.some((n) => n && v.includes(n));
      });
      if (hit) {
        state.stats.axVerify = (state.stats.axVerify || 0) + 1;
        return { ok: true, note: '控件树校验：输入内容已在控件值中生效' };
      }
      return { ok: false, note: '控件树暂未读到输入内容（部分应用不暴露输入值，下一步会确认）' };
    } catch (_) {
      return { ok: false, note: '' };
    }
  }

  // 与 Astra Bridge 统一：后台模式下复用 Bridge 的 act 引擎（定位、AX/UIA、定向事件、校验、失败诊断）
  async function bridgeActStep(step, signal) {
    if (typeof postJson !== 'function') return { error: 'bridge-unavailable' };
    try {
      const app = state.lastAx && state.lastAx.app ? state.lastAx.app : undefined;
      const payload = {
        name: 'act',
        args: {
          ...(app ? { app } : {}),
          steps: [Object.assign({ background: true }, step)],
          verify: false,
          settle_ms: 40,
          include_diagnostics: false,
          include_screenshot: false,
          lock_timeout_ms: 2500,
          _source: 'skydive',
        },
      };
      const res = await postJson('/api/bridge/tool', payload, signal);
      if (!res) return { error: 'bridge-no-response' };
      if (res.error) return { error: typeof res.error === 'string' ? res.error : (res.error.message || 'bridge-error') };
      const rpc = res.result || res;
      if (rpc && Array.isArray(rpc.content)) {
        const text = rpc.content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n');
        if (rpc.isError) return { error: String(text || 'bridge-act-failed').replace(/^错误：/, '') };
        return { result: String(text || '后台操作完成（Astra Bridge）') };
      }
      return { error: 'bridge-bad-response' };
    } catch (err) {
      return { error: (err && err.message) || String(err) };
    }
  }

  function allowedAppBlocked() {
    if (!state.allowedApps || !state.allowedApps.length) return '';
    const app = state.lastAx && state.lastAx.app ? String(state.lastAx.app) : '';
    if (!app || /astra|工作台/i.test(app)) return '';
    const low = app.toLowerCase();
    if (state.allowedApps.some((x) => low.includes(x) || x.includes(low))) return '';
    return `目标应用「${app}」不在本次会话授权范围（允许：${state.allowedApps.join('、')}）`;
  }

  async function revalidateActionTarget(a, imgW, imgH) {
    if (!/^(click|double_click|right_click|click_text)$/.test(String(a && a.action || ''))) return { action: a };
    try {
      const p = await postJson('/api/perception', { withAx: true, withOcr: false, withScreen: false });
      const previous = state.lastAx && Array.isArray(state.lastAx.elements) ? state.lastAx.elements : [];
      const ax = p && p.ax;
      if (!ax || !Array.isArray(ax.elements) || !ax.elements.length) return { action: a, note: '点击前复核：当前无可用控件树，保留原坐标' };
      state.lastAx = ax;
      const off = state.captureOffset || { x: 0, y: 0 };
      const ox = Number(off.x) || 0, oy = Number(off.y) || 0;
      const candidates = ax.elements.filter((el) => el && Number.isFinite(Number(el.x)) && Number.isFinite(Number(el.y)));
      if (a.action === 'click_text') {
        const q = String(a.text || a.query || '').trim().toLowerCase();
        const hit = candidates.find((el) => String(el.title || el.value || el.desc || '').toLowerCase().includes(q));
        if (!hit) {
          if (!(state.lastOcr || []).length && !(state.lastDom || []).length) return { error: `点击前重新感知后找不到「${a.text || a.query || ''}」，已取消旧坐标点击` };
          return { action: a, note: '控件树未命中，继续使用 OCR / DOM 重新解析文字坐标' };
        }
        return { action: { ...a, action: 'click', x: Math.round(Number(hit.x) + Number(hit.w) / 2 - ox), y: Math.round(Number(hit.y) + Number(hit.h) / 2 - oy), _revalidated: true }, note: '点击前已重新定位文字控件' };
      }
      const oldX = num(a.x), oldY = num(a.y);
      const globalX = oldX + ox, globalY = oldY + oy;
      const oldHit = previous.map((el) => ({ el, d: Math.hypot(Number(el.x) + Number(el.w) / 2 - globalX, Number(el.y) + Number(el.h) / 2 - globalY) })).sort((x, y) => x.d - y.d)[0];
      const label = oldHit && oldHit.d < 80 ? String(oldHit.el.title || oldHit.el.value || oldHit.el.desc || '') : '';
      let next = label ? candidates.find((el) => String(el.title || el.value || el.desc || '') === label) : null;
      if (!next) next = candidates.map((el) => ({ el, d: Math.hypot(Number(el.x) + Number(el.w) / 2 - globalX, Number(el.y) + Number(el.h) / 2 - globalY) })).sort((x, y) => x.d - y.d)[0];
      if (next && next.el && next.d < 160) {
        const el = next.el;
        const nx = Math.round(Number(el.x) + Number(el.w) / 2 - ox), ny = Math.round(Number(el.y) + Number(el.h) / 2 - oy);
        if (Math.hypot(nx - oldX, ny - oldY) > 24) return { action: { ...a, x: nx, y: ny, _revalidated: true }, note: `目标已移动，点击前坐标更新为 (${nx}, ${ny})` };
      }
      state.stats.coordRevalidated = (state.stats.coordRevalidated || 0) + 1;
      return { action: a };
    } catch (_) { return { action: a }; }
  }

  async function executeAction(a, imgW, imgH, signal, ocrBoxes, offsetOverride) {
    const revalidated = await revalidateActionTarget(a, imgW, imgH);
    if (revalidated.error) return { error: revalidated.error };
    if (revalidated.action) a = revalidated.action;
    if (revalidated.note) state.history.push(revalidated.note);
    // 截图若是活动窗口区域，模型给出的坐标是窗口内局部坐标，执行时统一加回整屏偏移
    const off = offsetOverride || state.captureOffset || { x: 0, y: 0 };
    const ox = Number(off.x) || 0;
    const oy = Number(off.y) || 0;
    if (/^(click|double_click|right_click|click_text|drag|type|key|scroll|open_app|close_app|transfer_data|window_state|window_tile)$/.test(String(a.action || ''))) {
      const blocked = allowedAppBlocked();
      if (blocked) return { error: blocked };
    }
    // 统一在动作执行前上报 AI 合成输入：标记 Synthetic 并刷新光标基线，避免 AI 自己的指针移动被监视器当成真人接管。
    bumpAiInput();
    switch (a.action) {
      case 'click':
      case 'double_click':
      case 'right_click': {
        const x = Math.round(num(a.x));
        const y = Math.round(num(a.y));
        const bad = pointInBounds(x, y, imgW, imgH, 'click');
        if (bad) return { error: bad };
        const button = a.action === 'right_click' ? 'right' : ['left', 'right', 'middle'].includes(a.button) ? a.button : 'left';
        const count = a.action === 'double_click' ? 2 : clamp(Math.round(num(a.count) || 1), 1, 3);
        // Background：复用 Astra Bridge 后台点击（AX/UIA 静默按下 → 定向事件回退），真实鼠标指针不动
        if ((state.runMode || 'act') === 'background') {
          const stepType = a.action === 'double_click' ? 'double_click' : a.action === 'right_click' ? 'right_click' : 'click';
          const br = await bridgeActStep({ type: stepType, x: Math.round(x + ox), y: Math.round(y + oy), button, count, fallback_foreground: false }, signal);
          if (br && br.result) {
            state.stats.silent = (state.stats.silent || 0) + 1;
            return { result: '静默点击（真实指针未移动，Astra Bridge）：' + String(br.result).split('\n').slice(0, 2).join(' ') };
          }
          state.stats.silentFail = (state.stats.silentFail || 0) + 1;
          if (signal && signal.aborted) return { error: T('sdAborted') };
        }
        // Calm 守卫（opt-in）：前台点击前查指针是否在 guardMs 内移动过，移动过则取消本次点击。
        if (state.calmGuardMs > 0) {
          try {
            const d = desktop();
            if (d && d.skydive && typeof d.skydive.calmGuard === 'function') {
              const g = await d.skydive.calmGuard(state.calmGuardMs);
              if (g && g.shouldCancel) {
                state.stats.guard = (state.stats.guard || 0) + 1;
                return { error: `Calm 守卫：点击前 ${state.calmGuardMs}ms 内检测到指针移动，已取消本次点击（控制权在你手里）` };
              }
            }
          } catch (_) { /* 守卫不可用时照常执行 */ }
        }
        return callTool('mouse_click', { x: Math.round(x + ox), y: Math.round(y + oy), button, count }, signal);
      }
      case 'click_text': {
        const q = String(a.text || a.query || '').trim();
        if (!q) return { error: 'click_text 动作缺少 text' };
        const hit = resolveClickText(a, imgW, imgH, ocrBoxes);
            if (!hit) return { error: `屏幕上没有找到文字「${q}」（可改用坐标 click）` };
        if ((state.runMode || 'act') === 'background') {
          const br = await bridgeActStep({ type: 'click', x: Math.round(hit.x + ox), y: Math.round(hit.y + oy), button: 'left', count: 1, fallback_foreground: false }, signal);
          if (br && br.result) {
            state.stats.silent = (state.stats.silent || 0) + 1;
            return { result: '静默点击文字（真实指针未移动，Astra Bridge）：' + String(br.result).split('\n').slice(0, 2).join(' ') };
          }
          state.stats.silentFail = (state.stats.silentFail || 0) + 1;
        }
        bumpAiInput();
        return callTool('mouse_click', { x: Math.round(hit.x + ox), y: Math.round(hit.y + oy), button: 'left', count: 1 }, signal);
      }
      case 'drag': {
        const fx = Math.round(num(a.from_x));
        const fy = Math.round(num(a.from_y));
        const tx = Math.round(num(a.to_x));
        const ty = Math.round(num(a.to_y));
        for (const [x, y, lb] of [
          [fx, fy, 'from'],
          [tx, ty, 'to'],
        ]) {
          const bad = pointInBounds(x, y, imgW, imgH, lb);
          if (bad) return { error: bad };
        }
        if ((state.runMode || 'act') === 'background') {
          const br = await bridgeActStep({ type: 'drag', from_x: Math.round(fx + ox), from_y: Math.round(fy + oy), to_x: Math.round(tx + ox), to_y: Math.round(ty + oy), fallback_foreground: false }, signal);
          if (br && br.result) return { result: '后台拖拽（Astra Bridge）' };
        }
        return callTool('mouse_drag', { from_x: Math.round(fx + ox), from_y: Math.round(fy + oy), to_x: Math.round(tx + ox), to_y: Math.round(ty + oy) }, signal);
      }
      case 'type': {
        const text = String(a.text == null ? '' : a.text);
        if (!text) return { error: 'type 动作缺少 text' };
        if (text.length > 4000) return { error: '单次输入文字过长（超过 4000 字），请分段输入' };
        if ((state.runMode || 'act') === 'background') {
          const br = await bridgeActStep({ type: 'type', text, mode: a.mode || 'replace', fallback_foreground: false }, signal);
          if (br && br.result) return { result: '后台输入（Astra Bridge）' };
        }
        return callTool('type_text', { text }, signal);
      }
      case 'key': {
        const keys = String(a.keys || a.key || '').trim();
        if (!keys) return { error: 'key 动作缺少 keys' };
        if ((state.runMode || 'act') === 'background') {
          const br = await bridgeActStep({ type: 'key', keys, fallback_foreground: false }, signal);
          if (br && br.result) return { result: '后台按键（Astra Bridge）：' + keys };
        }
        return callTool('key_press', { keys }, signal);
      }
      case 'scroll': {
        const direction = ['up', 'down', 'left', 'right'].includes(a.direction) ? a.direction : 'down';
        const amount = clamp(Math.round(num(a.amount) || 3), 1, 30);
        if ((state.runMode || 'act') === 'background') {
          const br = await bridgeActStep({ type: 'scroll', direction, amount, fallback_foreground: false }, signal);
          if (br && br.result) return { result: '后台滚动（Astra Bridge）' };
        }
        return callTool('scroll', { direction, amount }, signal);
      }
      case 'wait': {
        const ms = clamp(Math.round(num(a.ms) || 800), 100, 10000);
        await sleep(ms);
        return { result: `等待 ${ms}ms` };
      }
      case 'open_app': {
        const nm = String(a.name || a.app || '').trim();
        if (!nm) return { error: 'open_app 动作缺少 name' };
        bumpAiInput();
        if ((state.runMode || 'act') === 'background') {
          const br = await bridgeActStep({ type: 'open_app', name: nm, background: true }, signal);
          if (br && br.result) return { result: '后台打开应用（Astra Bridge）：' + nm };
        }
        return callTool('open_app', { name: nm }, signal);
      }
      case 'close_app': {
        const nm = String(a.name || a.app || '').trim();
        if (!nm) return { error: 'close_app 动作缺少 app' };
        bumpAiInput();
        return callTool('close_app', { app: nm }, signal);
      }
      case 'window_state': {
        return callTool('window_state', { state: a.state || a.mode || 'maximize', app: a.app || a.name || '' }, signal);
      }
      case 'window_tile': {
        return callTool('window_tile', { position: a.position || a.layout || 'left', app: a.app || a.name || '' }, signal);
      }
      case 'clipboard_read': {
        return callTool('clipboard_read', {}, signal);
      }
      case 'clipboard_write': {
        return callTool('clipboard_write', { text: String(a.text == null ? '' : a.text) }, signal);
      }
      case 'browser_tabs': {
        return callTool('browser_tabs', { action: a.mode || a.op || a.subaction || 'list', index: a.index || a.tab, url: a.url || '' }, signal);
      }
      case 'browser_act': {
        return callTool('browser_act', { action: a.action || a.mode || 'read', text: a.text, label: a.label, role: a.role, tag: a.tag, index: a.index, value: a.value, enter: a.enter === true }, signal);
      }
      case 'transfer_data': {
        return callTool('transfer_data', { text: a.text, source_app: a.source_app || a.from_app, target_app: a.target_app || a.to_app, submit: Boolean(a.submit) }, signal);
      }
      case 'working_context': {
        return callTool('working_context', {}, signal);
      }
      case 'project_analyze': {
        return callTool('project_analyze', { path: a.path || a.root || workspace(), format: 'markdown', maxFiles: a.maxFiles || 900 }, signal);
      }
      case 'list_dir': {
        return callTool('list_dir', { path: a.path || workspace() }, signal);
      }
      case 'read_file': {
        return callTool('read_file', { path: a.path, offset: a.offset, limit: a.limit || 500 }, signal);
      }
      case 'search_files': {
        return callTool('search_files', { path: a.path || workspace(), pattern: a.pattern || a.query || '', limit: a.limit || 80 }, signal);
      }
      case 'run_command': {
        return callTool('run_command', { command: a.command || '', cwd: a.cwd || workspace() }, signal);
      }
      case 'write_file': {
        return callTool('write_file', { path: a.path, content: a.content == null ? '' : String(a.content) }, signal);
      }
      default:
        return { error: `不支持的 action：${a.action}` };
    }
  }

  function formatPerceptionHints(perception, imgW, imgH, offset) {
    const off = offset || state.captureOffset || { x: 0, y: 0 };
    const ox = Number(off.x) || 0;
    const oy = Number(off.y) || 0;
    const blocks = [];
    const ocr = perception && perception.ocr;
    if (ocr && Array.isArray(ocr.boxes) && ocr.boxes.length) {
      const lines = [];
      const sorted = ocr.boxes
        .slice()
        .sort((a, b) => Number(a.y) - Number(b.y) || Number(a.x) - Number(b.x))
        .slice(0, 55);
      for (const b of sorted) {
        const cx = Math.round((Number(b.x) + Number(b.w) / 2) * imgW);
        const cy = Math.round((Number(b.y) + Number(b.h) / 2) * imgH);
        const txt = String(b.text || '').replace(/\s+/g, ' ').trim();
        if (!txt) continue;
        lines.push(`- 「${txt.slice(0, 60)}」 中心(${cx}, ${cy})`);
      }
      if (lines.length) {
        blocks.push(`【屏幕文字 OCR（当前截图坐标，可用 click_text 按文字点击，或直接点坐标）】\n${lines.join('\n')}`);
      }
    } else if (ocr && ocr.error) {
      blocks.push(`【屏幕文字 OCR】不可用：${ocr.error}`);
    }

    const br = perception && perception.browser;
    if (br && Array.isArray(br.elements)) {
      const lines = [];
      if (br.url) lines.push(`页面：${br.title || ''} ${br.url}`.trim());
      if (br.text) lines.push('页面文字摘要：' + br.text.replace(/\s+/g, ' ').slice(0, 700));
      for (const el of br.elements.slice(0, 40)) {
        const label = String(el.text || '').replace(/\s+/g, ' ').trim();
        lines.push(`- [${el.role || 'element'}]${label ? '「' + label.slice(0, 50) + '」' : ''} 中心(${Math.round(Number(el.x))}, ${Math.round(Number(el.y))}) 尺寸${Math.round(Number(el.w))}x${Math.round(Number(el.h))}`);
      }
      blocks.push(`【浏览器 DOM${br.app ? '：' + br.app : ''}（网页任务优先用这里的元素和坐标，比像素更准）】\n${lines.join('\n')}`);
    } else if (br && br.error) {
      blocks.push(`【浏览器 DOM】读不到页面 DOM（${br.error}），可改用控件树/OCR/截图。`);
    }

    const ax = perception && perception.ax;
    if (ax && Array.isArray(ax.elements) && ax.elements.length) {
      const lines = [];
      let staticUsed = 0;
      for (const el of ax.elements) {
        if (lines.length >= 55) break;
        const role = String(el.role || '');
        const title = String(el.title || '').replace(/\s+/g, ' ').trim();
        const value = String(el.value || '').replace(/\s+/g, ' ').trim();
        const desc = String(el.desc || '').replace(/\s+/g, ' ').trim();
        const label = title || value || desc;
        if (role === 'StaticText') {
          if (staticUsed >= 10) continue;
          staticUsed += 1;
        }
        const cx = Math.round(Number(el.x) + Number(el.w) / 2 - ox);
        const cy = Math.round(Number(el.y) + Number(el.h) / 2 - oy);
        const parts = [`[${role || 'Element'}]`];
        if (label) parts.push(`「${label.slice(0, 50)}」`);
        if (value && value !== label) parts.push(`值「${value.slice(0, 40)}」`);
        if (desc && desc !== label) parts.push(`说明「${desc.slice(0, 40)}」`);
        parts.push(`中心(${cx}, ${cy}) 尺寸${Math.round(Number(el.w))}x${Math.round(Number(el.h))}`);
        lines.push('- ' + parts.join(' '));
      }
      if (lines.length) {
        blocks.push(`【前台应用控件树${ax.app ? '：' + ax.app : ''}（控件坐标 = 当前截图坐标，可直接 click 其中心）】\n${lines.join('\n')}`);
      }
    } else if (ax && ax.error) {
      blocks.push(`【前台应用控件树】不可用：${ax.error}`);
    }
    return blocks.length ? '\n\n' + blocks.join('\n\n') : '';
  }

  function isImageUnsupportedError(msg) {
    const t = String(msg || '');
    return /content\.type|取值范围\s*\[?\s*['"]?text['"]?\s*\]?|messages\.content|does not support (images?|vision|multimodal)|not support (images?|vision)|unsupported.*(image|vision)|(image|vision).*unsupported|invalid image|multimodal|not a vision|only supports? text|仅支持文本|不支持图片|不支持多模态|vision has been disabled/i.test(
      t
    );
  }

  // 限流/过载/超时/网络抖动等暂时性错误：值得等待后重试，不应直接终止整个任务
  function isTransientModelError(msg) {
    const t = String(msg || '').toLowerCase();
    return /访问量过大|访问过多|稍后再试|稍后重试|繁忙|排队|过载|限流|频率|429|503|529|overload|rate.?limit|too many|throttl|busy|timeout|超时|网络请求失败|网络错误|network|econnreset|econnrefused|socket|fetch failed|terminated|interrupted/i.test(t);
  }

  function rememberTextOnly(profile) {
    try {
      if (profile) profile.vision = false;
      if (typeof save === 'function') save();
    } catch (_) {
      /* ignore */
    }
  }

  function buildPrompt(goal, imgW, imgH, history, interjections, perception) {
    const parts = [];
    parts.push('用户目标：' + goal);
    if (Array.isArray(state.plan) && state.plan.length) {
      const planText = state.plan.map((p, i) => `${i + 1}. [${p.status}] ${p.title}${p.accept ? '（验收：' + p.accept + '）' : ''}`).join('\n');
      parts.push('\n【本次任务计划】\n' + planText + '\n围绕当前进行项推进：该步动作执行成功、且验收点已在界面达成后，才用 {"action":"update_plan","index":序号,"status":"completed"} 回写；未成功或未达成保持进行中，不要勾完成；受阻标 "blocked" 并在 note 说明；连续两次不成则换一种动作类型/目标再试；计划不再适用时再用 plan 动作整体更新。计划/回写动作里不要执行键鼠。');
    } else {
      parts.push('\n【计划要求】若是需要多步完成的任务，首轮先输出一个计划动作：{"action":"plan","plan":[{"title":"步骤标题","accept":"该步验收点"}]}，列出 2–6 步；单步任务可跳过。后续可用 {"action":"update_plan","index":序号,"status":"completed|blocked"} 单项更新进度。计划与回写只用于展示进度，不要在这些动作里执行键鼠。');
    }
    if (state.sharedContextHint) parts.push('\n【主对话共享的上一阶段上下文】\n' + state.sharedContextHint);
    let nowText = '';
    try {
      nowText = new Date().toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit' });
    } catch (_) {
      nowText = new Date().toString();
    }
    parts.push(`当前本机时间：${nowText}（用户问时间、日期、星期时直接以此为准，不要点击电脑）。`);
    let isMac = false;
    try {
      isMac = clientIsMac();
    } catch (_) {
      isMac = false;
    }
    parts.push(
      isMac
        ? '当前操作系统：macOS。应用名/快捷键用 macOS 习惯：没有 notepad、记事本、Windows 开始菜单；打开应用优先用 {"action":"open_app","name":"应用名"}（如「文本编辑器」「计算器」「系统设置」），失败再 cmd+space 聚焦搜索 → type 应用名 → wait 约 700ms → Enter。'
        : '当前操作系统：Windows。应用名/快捷键用 Windows 习惯：打开应用优先用 {"action":"open_app","name":"notepad"}（记事本）等，失败再按 Win 键开始菜单搜索；没有 cmd+space 聚焦搜索。'
    );
    if (perception && perception.browser && Array.isArray(perception.browser.elements)) {
      parts.push('当前前台是浏览器：已在【浏览器 DOM】给出页面元素和坐标，网页任务优先按 DOM 的 click_text / 坐标操作，不要凭像素乱点。');
    }
    if (interjections.length) {
      parts.push('\n【用户刚刚插话，必须优先遵守】\n' + interjections.map((t, i) => `${i + 1}. ${t}`).join('\n'));
    }
    if (state.voiceSnapshot && Date.now() - Number(state.voiceSnapshot.at || 0) < 90000) {
      const vs = state.voiceSnapshot;
      const ptr = vs.pointer ? `鼠标位于 (${vs.pointer.x}, ${vs.pointer.y})` : '鼠标位置未知';
      parts.push(`\n【语音发生时刻的画面上下文】用户说「${vs.text || ''}」时处于第 #${vs.step || 1} 步，${ptr}，近期变化帧 ${vs.frameCount || 0} 张（最后一张在步骤 #${vs.lastFrameStep || '-'}）。指代词「这个/那个/刚才」优先结合该时刻画面与鼠标位置理解。`);
    }
    if (state.pendingPopup) {
      parts.push(`\n【检测到弹窗/系统通知】${state.pendingPopup.labels.join('；')}。若它阻塞当前任务请先关闭/处理；若与任务无关可忽略并在结果中说明。`);
    }
    if (Array.isArray(state.frameRing) && state.frameRing.length >= 2) {
      const ring = state.frameRing.slice(-4).map((f) => `#${f.step || '?'}@${new Date(f.at).toLocaleTimeString('zh-CN', { hour12: false })}`).join(' → ');
      parts.push(`\n【近期画面环形缓冲】最近 ${Math.min(4, state.frameRing.length)} 个变化帧：${ring}（可用于理解“刚才那个”）。`);
    }
    if (history.length) {
      parts.push('\n最近操作记录（按时间顺序，供避免重复失败）：\n' + history.slice(-8).join('\n'));
    } else {
      parts.push('\n最近操作记录：还没有执行任何动作，这是第一步。');
    }
    const off = state.captureOffset || { x: 0, y: 0 };
    const hasImage = Boolean(state.lastHadImage);
    if (hasImage) {
      parts.push(`\n当前屏幕截图尺寸：${imgW}x${imgH} 像素（左上角 0,0）。`);
      if (off.x || off.y) {
        parts.push(
          `本次截图是前台活动窗口区域（整屏偏移 x=${Math.round(off.x)}, y=${Math.round(off.y)}）：图中坐标是窗口内局部坐标，点击坐标直接按图中位置填写，系统会自动加回偏移。`
        );
      }
    } else {
      parts.push(
        `\n本次没有截图：只提供前台应用的控件树/DOM 等文字信息，屏幕逻辑尺寸 ${imgW}x${imgH}。请优先按文字坐标操作；如果确实需要看屏幕画面，输出 {"action":"see"}。`
      );
    }
    parts.push(formatPerceptionHints(perception, imgW, imgH, off));
    parts.push('\n请只输出下一个动作或一批动作的 JSON（不要 markdown 代码块）。');
    return parts.join('\n');
  }

  /* ------------------------------ 四期增强：流式、快速通道、复核、审批、提问、回放 ------------------------------ */

  function bumpAiInput() {
    const d = desktop();
    try {
      if (d && typeof d.skydive.aiInput === 'function') d.skydive.aiInput();
    } catch (_) {}
  }

  function firstCompleteJson(text) {
    let t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '');
    if (!t.startsWith('{')) return '';
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = 0; j < t.length; j++) {
      const c = t[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) return t.slice(0, j + 1);
      }
    }
    return '';
  }

  // P0：流式 LLM 请求（SSE），边收边检测完整动作 JSON，完整后立即返回执行（减少等待尾巴）
  async function streamLlm(body, signal, onDelta) {
    const res = await fetch('/api/llm/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      let j = null;
      try {
        j = await res.json();
      } catch (_) {}
      throw new Error((j && j.error) || `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let text = '';
    let final = null;
    let errMsg = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          let ev;
          try {
            ev = JSON.parse(line.slice(5).trim());
          } catch (_) {
            continue;
          }
          if (ev.type === 'text') {
            text += ev.delta || '';
            if (typeof onDelta === 'function') {
              const early = onDelta(text);
              if (typeof early === 'string' && early) {
                try { await reader.cancel(); } catch (_) {}
                return { text: early };
              }
            }
          } else if (ev.type === 'done') {
            final = ev;
            if (typeof ev.text === 'string' && ev.text) text = ev.text;
          } else if (ev.type === 'error') {
            errMsg = ev.error || T('errModelReturn');
          }
        }
      }
    } catch (err) {
      if (!(err && err.name === 'AbortError') || !signal || !signal.aborted) throw err;
      throw err;
    }
    if (final && final.error) throw new Error(final.error);
    if (errMsg && !final) throw new Error(errMsg);
    return { text: final && typeof final.text === 'string' && final.text ? final.text : text };
  }

  async function callModelStream(body, signal, onDelta) {
    try {
      return await streamLlm(body, signal, onDelta);
    } catch (err) {
      const emsg = err && err.message ? err.message : String(err);
      if ((!signal || !signal.aborted) && /stream/i.test(emsg) && !isImageUnsupportedError(emsg)) {
        // 兼容不支持 stream:true 的中转/本地服务：自动回退非流式
        const data = await postJson('/api/llm', body, signal);
        return { text: String((data && data.text) || '') };
      }
      throw err;
    }
  }

  // P1：智能等待——优先轮询控件树/窗口/DOM 变化，不再反复截图；变化稳定后提前结束
  function perceptionSignature(p) {
    if (!p) return '';
    const ax = p.ax;
    const br = p.browser;
    const parts = [];
    if (ax) {
      parts.push('app:' + String(ax.app || ''));
      if (ax.window) parts.push('win:' + [ax.window.x, ax.window.y, ax.window.w, ax.window.h].join(','));
      const els = Array.isArray(ax.elements) ? ax.elements : [];
      parts.push(
        'ax:' +
          els
            .slice(0, 80)
            .map((e) => [e.role, e.title || '', e.value || '', e.desc || '', e.x, e.y, e.w, e.h].join('|'))
            .join(';')
      );
    }
    if (br) {
      parts.push('url:' + String(br.url || ''));
      const els = Array.isArray(br.elements) ? br.elements : [];
      parts.push(
        'dom:' +
          els
            .slice(0, 40)
            .map((e) => [e.role, e.text || '', e.x, e.y].join('|'))
            .join(';')
      );
    }
    return parts.join('||');
  }

  async function perceptionTextOnly() {
    try {
      return await postJson('/api/perception', { withAx: true, withBrowser: true, withScreen: true });
    } catch (_) {
      return null;
    }
  }

  async function smartWait(ms) {
    const maxMs = clamp(Math.round(Number(ms) || 800), 100, 10000);
    if (maxMs <= 650) {
      await sleep(maxMs);
      return { result: `等待 ${maxMs}ms` };
    }
    const t0 = Date.now();
    const first = await perceptionTextOnly();
    const sig0 = perceptionSignature(first);
    if (!sig0 || !first || (!first.ax && !first.browser)) {
      await sleep(maxMs);
      return { result: `等待 ${maxMs}ms` };
    }
    let lastSig = sig0;
    let changed = false;
    let stableSince = 0;
    await sleep(180);
    while (Date.now() - t0 < maxMs) {
      const cur = await perceptionTextOnly();
      const sig = perceptionSignature(cur);
      if (sig && sig !== lastSig) {
        lastSig = sig;
        changed = true;
        stableSince = Date.now();
      } else if (changed && Date.now() - stableSince >= 340) {
        break;
      }
      await sleep(200);
    }
    const waited = Date.now() - t0;
    return {
      result: changed
        ? `检测到界面控件/窗口变化并已稳定，提前结束等待（${waited}ms / 上限 ${maxMs}ms，未截图）`
        : `等待完成（${maxMs}ms 内界面无明显变化，未截图）`,
    };
  }

  // P0：坐标复核（双脑思路：用 OCR / 控件树 / DOM 候选独立校验坐标并吸附到候选中心）
  function verifyClickTarget(a, imgW, imgH, desc, snap) {
    const isClick = a.action === 'click' || a.action === 'double_click' || a.action === 'right_click';
    if (!isClick) return { action: a };
    const x = num(a.x);
    const y = num(a.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { action: a };
    const ocrList = snap && Array.isArray(snap.ocr) ? snap.ocr : state.lastOcr || [];
    const ax = snap ? snap.ax : state.lastAx;
    const domList = snap && Array.isArray(snap.dom) ? snap.dom : state.lastDom || [];
    const off = snap && snap.offset ? snap.offset : state.captureOffset || { x: 0, y: 0 };
    const ox = Number(off.x) || 0;
    const oy = Number(off.y) || 0;
    const cands = [];
    for (const b of ocrList) {
      if (!b) continue;
      cands.push({ label: String(b.text || ''), x: Math.round((Number(b.x) + Number(b.w) / 2) * imgW), y: Math.round((Number(b.y) + Number(b.h) / 2) * imgH), src: 'OCR' });
    }
    if (ax && Array.isArray(ax.elements)) {
      for (const el of ax.elements) {
        const label = String(el.title || el.value || el.desc || '').trim();
        if (!label) continue;
        cands.push({ label, x: Math.round(Number(el.x) + Number(el.w) / 2 - ox), y: Math.round(Number(el.y) + Number(el.h) / 2 - oy), src: '控件树' });
      }
    }
    for (const el of domList) {
      if (!el || !el.text) continue;
      cands.push({ label: String(el.text), x: Math.round(Number(el.x)), y: Math.round(Number(el.y)), src: 'DOM' });
    }
    // 如果动作显式给了 target，独立找目标位置并检查冲突
    const target = String(a.target || a.expected || '').trim();
    if (target) {
      let hit = findOcrBox(ocrList, target);
      let tx = hit ? Math.round((Number(hit.x) + Number(hit.w) / 2) * imgW) : NaN;
      let ty = hit ? Math.round((Number(hit.y) + Number(hit.h) / 2) * imgH) : NaN;
      if (!hit) {
        const domHit = findDomElement(domList, target);
        if (domHit) {
          tx = Math.round(Number(domHit.x));
          ty = Math.round(Number(domHit.y));
        }
      }
      if (Number.isFinite(tx) && Number.isFinite(ty)) {
        const d = Math.hypot(tx - x, ty - y);
        if (d > 40) {
          return { error: `坐标复核冲突：要点击的「${target}」实际在 (${tx}, ${ty})，与模型给的 (${Math.round(x)}, ${Math.round(y)}) 相差 ${Math.round(d)}px，已取消本次点击` };
        }
        if (d > 4) return { action: { ...a, x: tx, y: ty }, changed: true, note: `吸附到「${target}」中心 (${tx}, ${ty})` };
      }
    }
    let best = null;
    let bestD = Infinity;
    for (const c of cands) {
      const d = Math.hypot(c.x - x, c.y - y);
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    if (best && bestD >= 5 && bestD <= 26) {
      return { action: { ...a, x: best.x, y: best.y }, changed: true, note: `坐标复核：吸附到 ${best.src}「${best.label.slice(0, 16)}」中心 (${best.x}, ${best.y})，原坐标 (${Math.round(x)}, ${Math.round(y)})` };
    }
    if (best && bestD > 90) {
      // 仅记录，不取消（可能有意点击空白处）
      return { action: a, note: `坐标复核：离最近候选「${best.label.slice(0, 12)}」约 ${Math.round(bestD)}px` };
    }
    return { action: a };
  }

  const RISKY_RE = /发送|提交|支付|付款|购买|下单|删除|移除|清空|转账|发布|上传|注销|解绑|格式化|覆盖保存|退出登录|退出账号|卸载|永久删除|立即支付|\bsend\b|\bsubmit\b|\bpay\b|\bbuy\b|\bdelete\b|\bremove\b|\bpublish\b|\bupload\b|\blogout\b|\bcheckout\b|\bpurchase\b/i;

  function detectRiskReason(a, desc, say, imgW, imgH, snap) {
    if (state.pendingPopup && ['click', 'double_click', 'right_click', 'click_text', 'key'].includes(a.action)) return T('sdRiskPopup');
    if (a.action === 'key' && /(?:ctrl|cmd|command|meta)\s*\+\s*(?:d|delete|backspace)|shift\s*\+\s*delete|^(?:delete|backspace)$/i.test(String(a.keys || a.key || '').trim())) return T('sdRiskShortcutDel');
    if (a.action === 'run_command' && /rm\s+-[a-z]*r[a-z]*|remove-item|move-item|\bmv\s+|git\s+push|npm\s+publish|gh\s+release|shutdown|reboot|format\s+/i.test(String(a.command || ''))) return T('sdRiskCmdHigh');
    if (['transfer_data', 'write_file', 'delete_file'].includes(a.action) || /^mcp__/.test(String(a.action || ''))) return T('sdRiskFileWrite');
    if (!['click', 'double_click', 'right_click', 'click_text', 'key'].includes(a.action)) return '';
    const ocrList = snap && Array.isArray(snap.ocr) ? snap.ocr : state.lastOcr || [];
    const domList = snap && Array.isArray(snap.dom) ? snap.dom : state.lastDom || [];
    let label = `${say || ''} ${a.say || ''} ${a.reason || ''} ${a.target || ''} ${desc || ''} ${a.text || ''}`;
    if (a.action === 'click' || a.action === 'double_click' || a.action === 'right_click') {
      const x = num(a.x);
      const y = num(a.y);
      let near = '';
      let nearD = 32;
      for (const b of ocrList) {
        if (!b) continue;
        const cx = (Number(b.x) + Number(b.w) / 2) * imgW;
        const cy = (Number(b.y) + Number(b.h) / 2) * imgH;
        const d = Math.hypot(cx - x, cy - y);
        if (d < nearD) {
          nearD = d;
          near = String(b.text || '');
        }
      }
      for (const el of domList) {
        if (!el || !el.text) continue;
        const d = Math.hypot(Number(el.x) - x, Number(el.y) - y);
        if (d < nearD) {
          nearD = d;
          near = String(el.text);
        }
      }
      if (near) label += ' ' + near;
    }
    if (RISKY_RE.test(label)) {
      const m = label.match(RISKY_RE);
      return T('sdRiskKeyword', { kw: m ? m[0] : T('sdRiskKeywordFallback') });
    }
    return '';
  }

  async function confirmRisky(desc, reason) {
    const d = desktop();
    if (d && typeof d.skydive.confirm === 'function') {
      try {
        const r = await d.skydive.confirm({
          title: T('sdRiskTitle'),
          message: T('sdRiskMessage', { desc }),
          detail: T('sdRiskDetail', { reason }),
        });
        return Boolean(r && r.ok);
      } catch (_) {
        return false;
      }
    }
    try {
      return window.confirm(T('sdRiskFallback', { desc, reason }));
    } catch (_) {
      return false;
    }
  }

  function showAsk(question, options) {
    const box = $('sdAskBox');
    if (!box) return;
    const qt = $('sdAskText');
    if (qt) qt.textContent = T('sdAskWaiting', { q: question });
    const opts = $('sdAskOptions');
    if (opts) {
      opts.innerHTML = '';
      for (const op of options || []) {
        const b = document.createElement('button');
        b.className = 'sd-ask-opt';
        b.textContent = String(op).slice(0, 40);
        b.addEventListener('click', () => resolveAsk(op));
        opts.appendChild(b);
      }
    }
    box.classList.remove('hidden');
  }

  function hideAsk() {
    const box = $('sdAskBox');
    if (box) box.classList.add('hidden');
    const opts = $('sdAskOptions');
    if (opts) opts.innerHTML = '';
  }

  function resolveAsk(text) {
    const r = state.askResolver;
    if (!r) return;
    state.askResolver = null;
    hideAsk();
    r(String(text || '').trim());
  }

  async function askUser(question, options) {
    const q = String(question || T('sdAskDefault')).slice(0, 320);
    log('提问', q, 'interject');
    speak(q);
    setStatus(T('stAskWaiting', { q }), 'paused');
    pushBar('paused', T('barWaitAnswer', { q: q.slice(0, 46) }));
    showAsk(q, Array.isArray(options) ? options.filter((x) => typeof x === 'string').slice(0, 5) : []);
    const answer = await new Promise((resolve) => {
      state.askResolver = resolve;
      state._askTimer = setTimeout(() => {
        if (state.askResolver === resolve) {
          state.askResolver = null;
          hideAsk();
          resolve('');
        }
      }, 120000);
    });
    if (state._askTimer) clearTimeout(state._askTimer);
    state._askTimer = null;
    return String(answer || '').trim();
  }

  // P2：运行记录（每步截图 + 动作 + 耗时）→ 服务端 data/skydive-runs
  async function saveRun(status, message) {
    if (!state.runId || !state.goal) return;
    const frames = (state.runFrames || []).slice(-30).map((f) => ({
      step: f.step,
      desc: f.desc || '',
      ok: f.ok !== false,
      verified: f.verified === true,
      ms: f.ms || 0,
      at: f.at || 0,
      image: f.image || '',
    }));
    try {
      await postJson('/api/skydive/runs', {
        id: state.runId,
        title: state.goal.slice(0, 80),
        goal: state.goal,
        model: state.profile ? `${state.profile.name || ''} · ${state.profile.model || ''}` : '',
        status,
        summary: String(message || '').slice(0, 500),
        durationMs: state.runStart ? Date.now() - state.runStart : 0,
        frames,
      });
    } catch (_) {
      /* 回放保存失败不影响主流程 */
    }
  }

  // P0：本地快速通道（不经过大模型直接执行明确指令）
  async function runFastPath(goal) {
    const g = String(goal || '').trim().replace(/^[，。！？\s]+|[。！？\s]+$/g, '');
    if (!g) return { done: false };
    const stripQuote = (t) => String(t || '').trim().replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '');

    // 0) 能力问答：直接本地回答，避免模型不熟悉自身功能而兜圈子
    if (/^(?:你|astra|工作台)?\s*(?:到底|都|还|现在)?\s*(?:能|会|可以)\s*(?:干|做)\s*(?:什么|啥|哪些|点什么)|^(?:你|astra|工作台)\s*(?:有|支持)?\s*(?:哪些|什么|啥)\s*功能|^(?:介绍|说说|讲讲)(?:一下)?(?:你自己|你的功能|你的能力)|^(?:你|astra)\s*是谁|^what\s+can\s+you\s+do/i.test(g)) {
      return { done: true, summary: T('fastPathCapabilities') };
    }

    // 0.4) 确定性技能注册表（src/skills）：命中即直达执行并复核，不调模型、不截图
    //      覆盖：打开网站/搜索、蓝牙 Wi-Fi 开关、深色浅色模式、音量、媒体控制、锁屏睡眠、打开/退出应用
    //      未命中（matched=false）或技能显式 fallback=true 时，继续走下面的旧快速通道与模型循环
    try {
      const sk = await callTool('run_skill', { text: g });
      if (sk && sk.matched && !sk.fallback) {
        if (!sk.error && sk.result) {
          pushBar('running', T('barSkill', { t: sk.title || sk.skill || T('fallbackSkill') }));
          log('快速通道', `技能「${sk.title || sk.skill}」命中：${sk.result}（跳过模型）`, 'info');
          state.runFrames.push({ step: 0, desc: `快速通道·技能：${sk.result}`, ok: true, verified: sk.verified === true, ms: 0, at: 0, image: '' });
          return { done: true, summary: sk.result };
        }
        const why = sk.error || T('sdSkillNoResult');
        log('快速通道', `技能「${sk.title || sk.skill}」未完成：${why}`, 'warn');
        state.runFrames.push({ step: 0, desc: `快速通道·技能：${why}`, ok: false, ms: 0, at: 0, image: '' });
        return { done: true, summary: why };
      }
    } catch (err) {
      log('快速通道', '技能注册表异常，继续交给模型：' + (err && err.message ? err.message : String(err)), 'warn');
    }

    // 1) 打开应用（可选跟一个「输入/键入 XXX」）
    const openM = g.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:打开|启动|开启|launch|open)\s*(?:一下)?\s*([A-Za-z\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5 .]{0,14}?)(?=\s*(?:然后|并且|并|再|随意|随便|输入|键入|打字|，|,|。|$))/i);
    if (openM && openM[1]) {
      const app = openM[1].trim();
      if (app && !/^(搜索|查找|文件|网页|网址|链接)/.test(app)) {
        let rest = g.slice(openM[0].length).replace(/^[\s，,。:：]+/, '').trim();
        log('快速通道', `识别到明确指令：直接打开应用「${app}」（跳过模型）`, 'info');
        pushBar('running', T('barFastOpen', { app }));
        const r = await callTool('open_app', { name: app });
        if (r && !r.error) {
          let typed = '';
          const typeM = rest.match(/^(?:然后|并且|并|再)?\s*(?:随意|随便|帮我|请)?\s*(?:输入|键入|打字|写)\s*(?:一些)?\s*(?:文字|内容|字)?[：: ]?\s*(.*)$/);
          if (typeM) {
            let t = stripQuote(typeM[1]);
            if (!t) t = '你好，Astra 工作台';
            await sleep(1100);
            bumpAiInput();
            const tr = await callTool('type_text', { text: t });
            if (tr && !tr.error) typed = t;
            else log('快速通道', '应用已打开，但自动输入失败，交给模型继续：' + ((tr && tr.error) || '未知错误'), 'warn');
          }
          if (!rest) {
            await sleep(500);
            pendingFastFrames(app, '');
            return { done: true, summary: `已打开「${app}」` };
          }
          if (typed) {
            pendingFastFrames(app, typed);
            return { done: true, summary: `已打开「${app}」并输入「${typed}」` };
          }
          state.history.push(`快速通道：已直接打开应用「${app}」（不需要再用 Spotlight/开始菜单）`);
          log('快速通道', `已直接打开「${app}」，剩余任务交给模型继续`, 'info');
          await sleep(700);
          return { done: false };
        }
        log('快速通道', `直接打开「${app}」失败（${(r && r.error) || '未知错误'}），继续交给模型处理`, 'warn');
        state.history.push(`快速通道：直接打开「${app}」失败（${(r && r.error) || '未知错误'}）；不要反复尝试 open_app「${app}」。如果它是网站，改用浏览器打开对应网址；确实无法打开就输出 done 说明原因。`);
      }
    }

    // 1.5) 固定快捷键 / 纯输入 / 纯滚动已迁入确定性技能注册表（nav.quickkeys / input.type / scroll.pane），
    //      由上方 0.4) run_skill 通道统一匹配执行；未命中再落到模型循环。
    return { done: false };
  }

  function pendingFastFrames(app, typed) {
    state.runFrames.push({
      step: 0,
      desc: typed ? `快速通道：打开「${app}」并输入「${typed.slice(0, 30)}」` : `快速通道：打开「${app}」`,
      ok: true,
      ms: 0,
      at: 0,
      image: '',
    });
  }

  /* ------------------------------ P2：固定流程宏（成功流程自动保存，下次同目标零模型零截图回放） ------------------------------ */

  const MACRO_KEY = 'astra.sd.macros';

  function normalizeGoalText(g) {
    return String(g || '').trim().replace(/\s+/g, ' ').toLowerCase();
  }

  function loadMacros() {
    try {
      const arr = JSON.parse(localStorage.getItem(MACRO_KEY) || '[]');
      return Array.isArray(arr) ? arr.filter((m) => m && m.goal && Array.isArray(m.actions)) : [];
    } catch (_) {
      return [];
    }
  }

  function persistMacros(list) {
    try {
      localStorage.setItem(MACRO_KEY, JSON.stringify(list));
    } catch (_) {
      /* ignore */
    }
  }

  function macroRecordAction(a) {
    if (state.macroReplay || state.macroInvalid || !a || typeof a.action !== 'string') return;
    const off = state.captureOffset || { x: 0, y: 0 };
    const ox = Number(off.x) || 0;
    const oy = Number(off.y) || 0;
    const t = a.action;
    let rec = null;
    if (t === 'click' || t === 'double_click' || t === 'right_click') {
      const x = Math.round(num(a.x) + ox);
      const y = Math.round(num(a.y) + oy);
      if (Number.isFinite(x) && Number.isFinite(y)) rec = { action: t, x, y };
    } else if (t === 'drag') {
      const fx = Math.round(num(a.from_x) + ox);
      const fy = Math.round(num(a.from_y) + oy);
      const tx = Math.round(num(a.to_x) + ox);
      const ty = Math.round(num(a.to_y) + oy);
      if ([fx, fy, tx, ty].every(Number.isFinite)) rec = { action: 'drag', from_x: fx, from_y: fy, to_x: tx, to_y: ty };
    } else if (t === 'click_text') {
      const hit = resolveClickText(a, state.stepW || 1, state.stepH || 1, state.lastOcr, state.lastDom);
      if (hit) rec = { action: 'click', x: Math.round(hit.x + ox), y: Math.round(hit.y + oy), button: 'left', count: 1 };
      else state.macroInvalid = true;
    } else if (t === 'type' || t === 'key' || t === 'scroll' || t === 'open_app' || t === 'wait') {
      rec = JSON.parse(JSON.stringify(a));
    }
    if (rec) {
      state.macroActions.push(rec);
      if (state.macroActions.length > 40) state.macroInvalid = true;
    }
  }

  function saveMacroFromRun() {
    if (state.fastPathUsed || state.macroReplay || state.macroInvalid || !state.goal) return false;
    if (!Array.isArray(state.macroActions) || !state.macroActions.length) return false;
    const list = loadMacros().filter((m) => normalizeGoalText(m.goal) !== normalizeGoalText(state.goal));
    list.unshift({ goal: String(state.goal).trim(), actions: state.macroActions.slice(0, 40), savedAt: Date.now() });
    persistMacros(list.slice(0, 30));
    return true;
  }

  async function runMacro(goal) {
    const list = loadMacros();
    const lib = workflowMinerLib();
    const paramGoal = lib && lib.normalizeParameters ? lib.normalizeParameters(goal) : goal;
    const m = list.find((x) => normalizeGoalText(x.goal) === normalizeGoalText(goal) || (lib && lib.normalizeParameters && normalizeGoalText(x.goal) === normalizeGoalText(paramGoal)));
    if (!m || !Array.isArray(m.actions) || !m.actions.length) return { done: false };
    let actions = JSON.parse(JSON.stringify(m.actions));
    // 参数化 Workflow：回放前让用户填写演示时抽取的参数
    if (Array.isArray(m.params) && m.params.length) {
      const values = {};
      for (const p of m.params) {
        const label = p.label || p.name;
        const val = await openPromptDialog({ title: T('macroParamTitle', { label, default: String(p.default == null ? '' : p.default).slice(0, 80) }), value: p.default == null ? '' : String(p.default) });
        if (val === null) { toast(T('macroCancelRun')); return { done: false }; }
        values[p.name] = val;
      }
      const subst = (obj) => {
        if (typeof obj === 'string') return obj.replace(/\{\{(\w+)\}\}/g, (mm, k) => (k in values ? values[k] : mm));
        if (Array.isArray(obj)) return obj.map(subst);
        if (obj && typeof obj === 'object') {
          const out = {};
          for (const k of Object.keys(obj)) out[k] = subst(obj[k]);
          return out;
        }
        return obj;
      };
      actions = subst(actions);
    }
    state.macroReplay = true;
    state.fastPathUsed = true;
    state.captureOffset = { x: 0, y: 0 };
    let dims = { w: 0, h: 0 };
    try {
      const p = await postJson('/api/perception', { withScreen: true });
      if (p && p.screen) dims = p.screen;
    } catch (_) {}
    const fullW = Number(dims.w) || 9999;
    const fullH = Number(dims.h) || 9999;
    state.screenW = fullW;
    state.screenH = fullH;
    state.lastOcr = [];
    state.lastDom = [];
    state.lastAx = null;
    log('宏', `命中已保存的宏「${goal.slice(0, 40)}」，共 ${actions.length} 步：不调用大模型、不截图`, 'info');
    pushBar('running', T('barMacro', { n: actions.length }));
    for (let i = 0; i < actions.length; i++) {
      if (state.stopped || !state.running) return { done: true };
      await waitWhilePaused();
      if (state.stopped || !state.running) return { done: true };
      const action = actions[i];
      state.step = i + 1;
      state.stats.macro = (state.stats.macro || 0) + 1;
      const coordError = coordinateActionError(action, fullW, fullH);
      if (coordError) {
        log('宏', `${String(action.action || '动作')}：${coordError}，已取消且不会进入风险审批`, 'error');
        state.history.push(`宏 ${i + 1}. 无效坐标（未执行）：${coordError}`);
        state.needVisualNext = true;
        state.macroInvalid = true;
        return { done: false };
      }
      const desc = describeAction(action, fullW, fullH, []);
      const risk = detectRiskReason(action, desc, '', fullW, fullH);
      if (risk) {
        pushBar('paused', T('barConfirm', { d: desc.slice(0, 36) }));
        setStatus(T('stMacroRisk', { desc, risk }), 'paused');
        const ok = await confirmRisky(desc, risk);
        if (state.stopped || !state.running) return { done: true };
        if (!ok) {
          log('宏', `用户取消高风险操作：${desc}`, 'warn');
          state.history.push(`宏：${desc} → 用户取消`);
          return { done: false };
        }
      }
      pushOverlayForAction(action, fullW, fullH, desc, '', []);
      setStatus(T('stMacroStep', { i: i + 1, n: actions.length, desc }));
      pushBar('running', T('barMacroStep', { i: i + 1, n: actions.length, d: desc }));
      let res;
      try {
        // 宏重放同样逐步上报 AI 合成输入：标记 Synthetic 并刷新基线，避免固定流程里的点击/移动被当成真人接管。
        bumpAiInput();
        if (action.action === 'wait') {
          const sw = await smartWait(clamp(Math.round(num(action.ms) || 800), 100, 10000));
          res = { result: sw.result };
        } else {
          res = await executeAction(action, fullW, fullH, state.controller ? state.controller.signal : undefined, []);
        }
      } catch (err) {
        res = { error: err && err.message ? err.message : String(err) };
      }
      if (state.stopped || !state.running) return { done: true };
      if (res && res.error) {
        log('宏', `${desc} → 失败：${res.error}`, 'error');
        state.history.push(`宏 ${i + 1}. ${desc} → 失败：${res.error}`);
        state.needVisualNext = true;
        return { done: false };
      }
      const rtext = res && res.result ? String(res.result) : '成功';
      log('宏', `${desc} → ${rtext}`, 'ok');
      state.history.push(`宏 ${i + 1}. ${desc} → ${rtext}`);
      state.runFrames.push({ step: i + 1, desc: `宏：${desc}`, ok: true, ms: 0, at: Date.now(), image: '' });
      renderStats();
      await sleep(100);
    }
    return { done: true, summary: `已按宏完成「${goal}」（${actions.length} 步，未调用模型/未截图）` };
  }

  /* ------------------------------ 回放 UI（P2） ------------------------------ */
  const replay = { runs: [], meta: null, index: 0, timer: null };
  function stopReplayTimer() {
    if (replay.timer) clearInterval(replay.timer);
    replay.timer = null;
    const b = $('sdReplayPlay');
    setBtnIco(b, 'play', T('replayPlay'));
  }
  function renderReplayFrame() {
    const frames = (replay.meta && replay.meta.frames) || [];
    const img = $('sdReplayImg');
    const empty = $('sdReplayEmpty');
    const desc = $('sdReplayDesc');
    const pos = $('sdReplayPos');
    if (!frames.length) {
      if (img) img.classList.add('hidden');
      if (empty) {
        empty.classList.remove('hidden');
        empty.textContent = replay.meta ? T('replayEmptyNoFrame') : T('replayEmptyNone');
      }
      if (desc) desc.textContent = '';
      if (pos) pos.textContent = '0 / 0';
      return;
    }
    replay.index = clamp(replay.index, 0, frames.length - 1);
    const f = frames[replay.index];
    if (img) {
      if (f.data) {
        img.src = f.data;
        img.classList.remove('hidden');
        if (empty) empty.classList.add('hidden');
      } else {
        img.classList.add('hidden');
        if (empty) {
          empty.classList.remove('hidden');
          empty.textContent = T('replayFrameNoShot');
        }
      }
    }
    if (desc) desc.textContent = T('replayFrameDesc', {
      step: f.step || replay.index + 1,
      desc: f.desc || T('replayFrameNoDesc'),
      ms: f.ms ? f.ms + ' ms' : '—',
      state: f.ok ? (f.verified === false ? T('replayFrameUnverified') : T('replayFrameSuccess')) : T('replayFrameFail'),
      summary: replay.meta.summary ? T('replaySummaryPrefix') + replay.meta.summary : '',
    });
    if (pos) pos.textContent = `${replay.index + 1} / ${frames.length}`;
  }
  async function loadReplayRun(id) {
    stopReplayTimer();
    try {
      const r = await fetch('/api/skydive/runs/' + encodeURIComponent(id));
      replay.meta = await r.json();
      if (!r.ok) replay.meta = null;
    } catch (_) {
      replay.meta = null;
    }
    replay.index = 0;
    renderReplayFrame();
  }
  async function openReplay() {
    const modal = $('sdReplayModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    let runs = [];
    try {
      const r = await fetch('/api/skydive/runs');
      const j = await r.json();
      runs = Array.isArray(j.runs) ? j.runs : [];
    } catch (_) {
      runs = [];
    }
    replay.runs = runs;
    const sel = $('sdReplaySelect');
    if (sel) {
      sel.innerHTML = '';
      if (!runs.length) {
        const o = document.createElement('option');
        o.value = '';
        o.textContent = T('replayHistEmpty');
        sel.appendChild(o);
      }
      for (const run of runs) {
        const o = document.createElement('option');
        o.value = run.id;
        const dt = run.savedAt ? new Date(run.savedAt).toLocaleString('zh-CN', { hour12: false }) : '';
        o.textContent = T('replayHistItem', { dt, title: run.title || run.goal || run.id, n: (run.frames || []).length });
        sel.appendChild(o);
      }
    }
    replay.meta = null;
    replay.index = 0;
    renderReplayFrame();
    if (runs.length) await loadReplayRun(runs[0].id);
  }
  function bindReplay() {
    const openBtn = $('sdReplayBtn');
    const modal = $('sdReplayModal');
    if (!openBtn || !modal) return;
    openBtn.addEventListener('click', openReplay);
    const close = $('sdReplayClose');
    if (close) close.addEventListener('click', () => { stopReplayTimer(); modal.classList.add('hidden'); });
    modal.addEventListener('click', (e) => { if (e.target === modal) { stopReplayTimer(); modal.classList.add('hidden'); } });
    const sel = $('sdReplaySelect');
    if (sel) sel.addEventListener('change', () => { if (sel.value) loadReplayRun(sel.value); });
    const prev = $('sdReplayPrev');
    if (prev) prev.addEventListener('click', () => { stopReplayTimer(); replay.index -= 1; renderReplayFrame(); });
    const next = $('sdReplayNext');
    if (next) next.addEventListener('click', () => { stopReplayTimer(); replay.index += 1; renderReplayFrame(); });
    const play = $('sdReplayPlay');
    if (play) play.addEventListener('click', () => {
      if (replay.timer) { stopReplayTimer(); return; }
      const frames = (replay.meta && replay.meta.frames) || [];
      if (frames.length < 2) return;
      setBtnIco(play, 'pause', T('btnPause'));
      replay.timer = setInterval(() => {
        const total = (replay.meta && replay.meta.frames && replay.meta.frames.length) || 0;
        if (replay.index >= total - 1) { stopReplayTimer(); return; }
        replay.index += 1;
        renderReplayFrame();
      }, 1300);
    });
  }

  let lastEscAt = 0;
  function bindDoctor() {
    const b = $('sdDoctor');
    if (!b || b.dataset.bound === '1') return;
    b.dataset.bound = '1';
    b.addEventListener('click', () => {
      runDoctor();
    });
  }

  function bindEscapeInterrupt() {
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !state.running) return;
      const now = Date.now();
      if (now - lastEscAt <= 650) {
        lastEscAt = 0;
        stopSkydive('已中断（连按 Esc）');
      } else {
        lastEscAt = now;
      }
    });
  }

  // 当前共享目标对应的 Overlay 坐标系（显示在目标屏幕；窗口目标会绑定 window_id 做实时跟踪）
  function overlaySpace() {
    const t = state.shareTarget || { kind: 'auto' };
    const displays = (state.shareSources && state.shareSources.displays) || [];
    let disp = null;
    if (t.kind === 'display' && t.bounds) {
      return { originX: t.bounds.x, originY: t.bounds.y, width: t.bounds.w, height: t.bounds.h, display_id: t.id, window_id: 0 };
    }
    if (t.kind === 'window' && t.bounds) {
      const cx = t.bounds.x + t.bounds.w / 2;
      const cy = t.bounds.y + t.bounds.h / 2;
      disp = displays.find((d) => cx >= d.bounds.x && cx < d.bounds.x + d.bounds.w && cy >= d.bounds.y && cy < d.bounds.y + d.bounds.h) || displays.find((d) => d.primary) || displays[0];
      if (disp) return { originX: disp.bounds.x, originY: disp.bounds.y, width: disp.bounds.w, height: disp.bounds.h, display_id: disp.id, window_id: t.id };
      return { originX: t.bounds.x, originY: t.bounds.y, width: t.bounds.w, height: t.bounds.h, display_id: null, window_id: t.id };
    }
    disp = displays.find((d) => d.primary) || displays[0];
    if (disp) return { originX: disp.bounds.x, originY: disp.bounds.y, width: disp.bounds.w, height: disp.bounds.h, display_id: disp.id, window_id: 0 };
    return { originX: 0, originY: 0, width: Number(state.screenW) || 0, height: Number(state.screenH) || 0, display_id: null, window_id: 0 };
  }

  function pushOverlayForAction(a, imgW, imgH, desc, say, ocrBoxes) {
    const d = desktop();
    if (!d) return;
    // 默认不在屏幕上画动作标记，只保留顶部监听小图标；勾选「显示动作标记」后才画
    if (!optChecked('sdOverlayChk', false) && state.runMode !== 'dry' && state.runMode !== 'guide' && state.runMode !== 'watch') return;
    const label = (say ? say + ' · ' : '') + desc;
    const off = state.captureOffset || { x: 0, y: 0 };
    const ox = Number(off.x) || 0;
    const oy = Number(off.y) || 0;
    const space = overlaySpace();
    const fullW = space.width || Number(state.screenW) || imgW + ox || 1;
    const fullH = space.height || Number(state.screenH) || imgH + oy || 1;
    const targetMeta = {};
    if (space.display_id) targetMeta.display_id = space.display_id;
    if (space.window_id) targetMeta.window_id = space.window_id;
    const normX = (xGlobal) => clamp((xGlobal - space.originX) / fullW, 0, 1);
    const normY = (yGlobal) => clamp((yGlobal - space.originY) / fullH, 0, 1);
    // Guide / Dry / Watch：使用新的通用标注层（矩形 + 步号 + 文字 + 指针，支持多标注自动消失）
    if ((state.runMode === 'guide' || state.runMode === 'dry') && d.skydive && typeof d.skydive.overlayAnnotate === 'function') {
      let hit = null;
      if (a.action === 'click_text') hit = resolveClickText(a, imgW, imgH, ocrBoxes, state.lastDom);
      else if ((a.action === 'click' || a.action === 'double_click' || a.action === 'right_click') && Number.isFinite(num(a.x)) && Number.isFinite(num(a.y))) {
        hit = { x: num(a.x) + ox, y: num(a.y) + oy };
      }
      const items = [];
      if (hit) {
        const hx = Number.isFinite(hit.x) ? hit.x + (a.action === 'click_text' ? ox : 0) : 0;
        const hy = Number.isFinite(hit.y) ? hit.y + (a.action === 'click_text' ? oy : 0) : 0;
        items.push({ type: 'rectangle', x: Math.round(hx - 52), y: Math.round(hy - 28), w: 104, h: 56, step: state.step, duration_ms: 15000 });
        items.push({ type: 'pointer', x: Math.round(hx - 6), y: Math.round(hy - 6), duration_ms: 15000 });
      } else if (a.action === 'drag') {
        const fx = num(a.from_x) + ox, fy = num(a.from_y) + oy;
        const tx = num(a.to_x) + ox, ty = num(a.to_y) + oy;
        if ([fx, fy, tx, ty].every(Number.isFinite)) items.push({ type: 'arrow', x: Math.round(fx), y: Math.round(fy), x2: Math.round(tx), y2: Math.round(ty), step: state.step, duration_ms: 15000 });
      } else if (a.action === 'type') {
        items.push({ type: 'highlight', x: Math.round(space.originX + 40), y: Math.round(space.originY + 40), w: Math.round(Math.min(fullW - 80, 520)), h: 80, step: state.step, duration_ms: 15000 });
      }
      items.push({ type: 'text', x: Math.round(space.originX + 48), y: Math.round(space.originY + Math.max(80, Math.min(fullH - 120, 110))), step: state.step, text: label, duration_ms: 15000, waiting: state.runMode === 'guide' });
      const tOv = Date.now();
      d.skydive.overlayAnnotate({ action: 'annotate', items, replace: true, ...targetMeta }).then(() => recordPerf('overlay', Date.now() - tOv)).catch(() => {});
      return;
    }
    if (a.action === 'click_text') {
      const hit = resolveClickText(a, imgW, imgH, ocrBoxes, state.lastDom);
      if (hit) {
        const gx = hit.x + ox;
        const gy = hit.y + oy;
        d.skydive.overlayShow({ kind: 'click', nx: normX(gx), ny: normY(gy), label, ...targetMeta }).catch(() => {});
        return;
      }
    }
    if (a.action === 'click' || a.action === 'double_click' || a.action === 'right_click') {
      const x = num(a.x);
      const y = num(a.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        const gx = x + ox;
        const gy = y + oy;
        d.skydive.overlayShow({ kind: 'click', nx: normX(gx), ny: normY(gy), label, ...targetMeta }).catch(() => {});
        return;
      }
    }
    if (a.action === 'drag') {
      const fx = num(a.from_x) + ox;
      const fy = num(a.from_y) + oy;
      const tx = num(a.to_x) + ox;
      const ty = num(a.to_y) + oy;
      if ([fx, fy, tx, ty].every(Number.isFinite)) {
        d.skydive.overlayShow({
          kind: 'drag',
          nx: normX(fx),
          ny: normY(fy),
          tnx: normX(tx),
          tny: normY(ty),
          label,
          ...targetMeta,
        }).catch(() => {});
        return;
      }
    }
    d.skydive.overlayShow({ kind: 'label', label, ...targetMeta }).catch(() => {});
  }

  /* ------------------------------ 主循环 ------------------------------ */

  async function waitWhilePaused() {
    while (state.paused && !state.stopped) {
      await sleep(120);
    }
  }

  function skydiveSystem() {
    let modePrompt = '';
    if (state.runMode === 'watch') {
      modePrompt = `

【当前：Watch 只观察模式（最高优先级）】
你只能看屏幕并回答用户的问题，禁止输出任何 click / type / key / scroll / drag / open_app 等操作动作。请根据当前截图、OCR 与控件树直接输出 {"action":"done","summary":"你的简短回答"}；信息看不清时最多输出 {"action":"see"} 请求一张新截图。`;
    } else if (state.runMode === 'guide') {
      modePrompt = `

【当前：Guide 边教边做模式（最高优先级）】
你不能自己执行操作。每轮只输出“用户下一步应该做的那一个动作”（系统只会把它在屏幕上标注出来，不会真的点击/输入），并在 say 里用一句中文告诉用户该点什么、输入什么。用户完成或界面变化后系统会重新观察再让你给下一步。若用户说“剩下的你来做”“交给你”，系统会切到 Act 模式，你届时再正常输出可执行动作。`;
    } else if (state.runMode === 'dry') {
      modePrompt = `

【当前：Dry-run 预演模式】只输出动作计划供标注，不执行真实输入。`;
    }
    return SKYDIVE_SYSTEM_PROMPT + modePrompt + (state.lineMode ? LINE_MODE_PROMPT : '');
  }

  /* ============ v0.6.0 · P0：流式动作队列（写出一行就执行一行） ============ */

  // 从流式文本里取出下一个完整 JSON 值（NDJSON 一行一动作 / 单个对象都能识别）
  function extractNextJson(text, from) {
    let i = Math.max(0, from || 0);
    while (i < text.length && text[i] !== '{') i += 1;
    if (i >= text.length) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) {
          const raw = text.slice(i, j + 1);
          try {
            return { value: JSON.parse(raw), end: j + 1 };
          } catch (_) {
            return { value: null, end: j + 1 };
          }
        }
      }
    }
    return null;
  }

  function createLiveStream() {
    const live = { actions: [], say: '', raw: '', ended: false, error: null, cursor: 0, firstAt: 0 };
    live.wake = () => {
      const w = live.tick;
      live.tick = null;
      if (w) w();
    };
    live.feed = (text) => {
      live.raw = String(text || '');
      let guard = 0;
      while (guard++ < 200) {
        const next = extractNextJson(live.raw, live.cursor);
        if (!next) break;
        live.cursor = next.end;
        const v = next.value;
        if (!v || typeof v !== 'object') continue;
        if (v.say && !live.say) live.say = String(v.say);
        const vAct = normalizeActionName(v.action);
        if (vAct === 'plan' || vAct === 'update_plan') void applyPlanUpdate(v);
        else if (Array.isArray(v.plan) && !v.action) applyPlan(v);
        const list = Array.isArray(v.actions) ? v.actions : v.action ? [v] : [];
        for (const a of list) {
          if (a && typeof a === 'object' && a.action) {
            const aAct = normalizeActionName(a.action);
            if (aAct === 'plan' || aAct === 'update_plan') { void applyPlanUpdate(a); continue; }
            live.actions.push(a);
            if (!live.firstAt) live.firstAt = Date.now();
          }
        }
        live.wake();
      }
    };
    return live;
  }

  async function waitForAction(live, index) {
    for (;;) {
      if (live.actions.length > index) return true;
      if (live.ended) return false;
      await new Promise((resolve) => {
        live.tick = resolve;
        setTimeout(() => {
          if (live.tick === resolve) live.tick = null;
          resolve();
        }, 1500);
      });
    }
  }

  /* ============ v0.6.0 · P0：决策模型（规划 / 判断分工） ============ */

  function resolveDeciderProfile() {
    const sel = $('sdDecider');
    const v = sel ? String(sel.value || '') : '';
    if (v === 'off') return null;
    if (v && v !== 'main') {
      const list = typeof allProfiles === 'function' ? allProfiles() : [];
      const hit = list.find((x) => x && x.id === v);
      if (hit) return hit;
    }
    return state.profile || null;
  }

  function axDigest() {
    const ax = state.lastAx;
    if (ax && Array.isArray(ax.elements) && ax.elements.length) {
      return ax.elements
        .slice(0, 24)
        .map((el) => `${el.role || ''}「${String(el.title || el.value || el.desc || '').slice(0, 30)}」`)
        .filter((t) => !/「」$/.test(t))
        .join('；');
    }
    if (state.lastOcr && state.lastOcr.length) {
      return state.lastOcr
        .slice(0, 24)
        .map((b) => String(b.text || '').slice(0, 24))
        .join(' / ');
    }
    return '';
  }

  async function askDecider(question) {
    const p = state.deciderProfile;
    if (!p || !state.deciderEnabled) return null;
    const system =
      '你是桌面操作任务的结果校验器。只根据给出的证据判断“用户目标是否已经在界面上真的完成”，不要臆测、不要替主模型找理由。只输出一个 JSON：{"done":true 或 false,"hint":"未完成时用一句话说明还差什么"}';
    const planBrief = currentPlanBrief();
    const msg = [
      '用户目标：' + state.goal,
      planBrief,
      question,
      '最近操作记录：',
      state.history.slice(-8).join('\n') || '（无）',
      '当前界面控件/文字：' + (axDigest() || '（无）'),
      '当前本机时间：' + new Date().toLocaleString('zh-CN'),
    ].filter(Boolean).join('\n');
    try {
      const out = await postJson('/api/llm', {
        provider: Object.assign({}, p, { maxTokens: 120, temperature: 0 }),
        system,
        messages: [{ role: 'user', content: msg }],
        tools: [],
      });
      const text = String((out && out.text) || '').trim();
      const m = text.match(/\{[\s\S]*\}/);
      if (!m) return null;
      const j = JSON.parse(m[0]);
      state.stats.decide = (state.stats.decide || 0) + 1;
      return { done: j.done === true || j.done === 'true', hint: String(j.hint || '').slice(0, 120) };
    } catch (_) {
      return null;
    }
  }

  /* ============ v0.6.0 · P0：变化帧感知（模型思考期间只留变化画面） ============ */

  function stopFrameWatch() {
    if (state.watch && state.watch.timer) {
      clearTimeout(state.watch.timer);
      state.watch.timer = null;
    }
  }

  function pushFrameRing(entry) {
    if (!Array.isArray(state.frameRing)) state.frameRing = [];
    state.frameRing.push(entry);
    while (state.frameRing.length > 8) state.frameRing.shift();
  }

  // 弹窗/系统通知专门检测：无障碍树、网页 DOM 与 OCR 文本里找对话框/通知特征
  function detectPopupFromPerception(p) {
    if (!p) return null;
    const hits = [];
    const axEls = p.ax && Array.isArray(p.ax.elements) ? p.ax.elements : [];
    for (const el of axEls) {
      const role = String((el && el.role) || '');
      const title = String((el && (el.title || el.value || el.desc)) || '').replace(/\s+/g, ' ').trim();
      if (/(dialog|alert|sheet|notification|popup|banner)/i.test(role) || /(通知|弹窗|新消息|确认|警告|是否保存|是否删除|更新提示|notification)/i.test(title)) {
        hits.push((role || 'popup') + ':' + title.slice(0, 50));
      }
    }
    const brEls = p.browser && Array.isArray(p.browser.elements) ? p.browser.elements : [];
    for (const el of brEls) {
      const t = String((el && (el.text || el.placeholder || '')) || '').replace(/\s+/g, ' ').trim();
      if (/(通知|弹窗|对话框|是否保存|是否删除|Cookie|允许通知|Allow notifications|Sign in|登录已过期)/i.test(t)) hits.push('dom:' + t.slice(0, 50));
    }
    const ocr = Array.isArray(state.lastOcr) ? state.lastOcr : [];
    for (const b of ocr) {
      const t = String((b && (b.text || b.t)) || '').replace(/\s+/g, ' ').trim();
      if (/(通知|弹窗|对话框|是否保存|是否删除|更新提示|允许|拒绝|Allow|Deny)/i.test(t) && t.length < 40) hits.push('ocr:' + t);
    }
    if (!hits.length) return null;
    const dedup = Array.from(new Set(hits)).slice(0, 5);
    return { sig: dedup.join('|'), labels: dedup, at: Date.now() };
  }

  function notePerceptionSignals(p) {
    const pop = detectPopupFromPerception(p);
    if (!pop) return null;
    if (pop.sig !== state.lastPopupSig) {
      state.lastPopupSig = pop.sig;
      state.pendingPopup = pop;
      state.stats.popups = (state.stats.popups || 0) + 1;
      log('感知', '检测到弹窗/通知：' + pop.labels.join('；'), 'warn');
    }
    return pop;
  }

  function startFrameWatch(step, perception, screenInfo) {
    stopFrameWatch();
    if (!state.frameWatch) return;
    if (state.privateMode) return;
    const mode = state.shotMode || 'auto';
    if (mode === 'text') return;
    const myToken = state.token;
    const myRun = state.runId;
    const recentChange = state.watch && state.watch.lastChangeAt && Date.now() - state.watch.lastChangeAt < 1500;
    // 自适应采集：画面刚变化时 30 FPS 满速，静止 2 秒后降到低频轮询
    const delay = recentChange ? 33 : 500;
    state.watch.timer = setTimeout(async () => {
      if (state.stopped || myToken !== state.token || !state.running || state.runId !== myRun) return;
      const t0 = Date.now();
      try {
        const region = currentShareRegion(perception, screenInfo);
        const args = region ? { x: region.x, y: region.y, width: region.w, height: region.h } : {};
        const shot = await callTool('screenshot', args);
        if (!shot || shot.error || !shot.images || !shot.images[0] || !shot.images[0].data) return;
        const img = shot.images[0];
        const fp = String(img.data.length) + ':' + img.data.slice(0, 160) + ':' + img.data.slice(-160);
        const prev = state.watch.last;
        const now = Date.now();
        if (prev && prev.fp === fp) {
          prev.at = now;
        } else {
          const dims = String(shot.result || '').match(/(\d+)\s*x\s*(\d+)\s*像素/);
          const entry = {
            img,
            fp,
            w: dims ? Number(dims[1]) : 0,
            h: dims ? Number(dims[2]) : 0,
            region,
            at: now,
            step,
            desc: String(shot.result || '').slice(0, 120),
          };
          state.watch.last = entry;
          state.watch.seq = (state.watch.seq || 0) + 1;
          state.watch.lastChangeAt = now;
          state.stats.frames = (state.stats.frames || 0) + 1;
          if (state.lastShotFp && state.lastShotFp !== fp) state.watchChanged = true;
          pushFrameRing({ at: now, img, w: entry.w, h: entry.h, region, step, trigger: 'frame-watch' });
          if (prev) recordPerf('changedetect', now - t0);
        }
        // 采集 FPS 统计（按样本窗口）
        const fpsWin = state.watch.fpsWin || (state.watch.fpsWin = { t0: now, n: 0 });
        fpsWin.n += 1;
        if (now - fpsWin.t0 >= 1000) {
          const fps = Math.round((fpsWin.n * 1000) / (now - fpsWin.t0));
          recordPerf('capturefps', fps);
          fpsWin.t0 = now;
          fpsWin.n = 0;
        }
      } catch (_) {}
      // 递归调度实现持续自适应采集；同一任务/步骤期间持续运行
      if (!state.stopped && myToken === state.token && state.running && state.runId === myRun) {
        startFrameWatch(step, perception, screenInfo);
      }
    }, delay);
  }

  function takeFreshFrame(maxAgeMs) {
    const w = state.watch && state.watch.last;
    if (!w) return null;
    if (Date.now() - w.at > (maxAgeMs || 2500)) return null;
    return w;
  }

  /* ====================== v0.9.0 · 实验性全双工（Planner / Executor / Perception） ====================== */

  const DUPLEX_MAX_AHEAD = 3;

  function duplexStopped(rt, myToken) {
    return Boolean((rt && rt.stopped) || state.stopped || !state.running || (myToken !== undefined && myToken !== state.token));
  }

  function duplexAbortError() {
    const e = new Error('Aborted');
    e.name = 'AbortError';
    return e;
  }

  function duplexPreempt(rt, reason, priority, detail) {
    if (!rt || rt.stopped || !state.running || state.stopped) return;
    const coord = rt.coord;
    if (!coord || coord.stopped) return;
    coord.preempt(reason, detail || '', { priority: priority || 'normal' });
  }

  function stopDuplexRuntime() {
    const rt = state.duplex;
    if (!rt) return;
    rt.stopped = true;
    try { rt.coord && rt.coord.stop(); } catch (_) {}
    for (const c of [rt.controller, rt.execController, rt.stopController]) {
      try { if (c && !c.signal.aborted) c.abort(); } catch (_) {}
    }
    rt.controller = null;
  }

  function startDuplexExecController() {
    const rt = state.duplex;
    if (!rt) return new AbortController();
    if (!rt.execController || rt.execController.signal.aborted) rt.execController = new AbortController();
    return rt.execController;
  }

  // 判断两次感知之间是否有“值得抢占重规划”的界面大幅变化，过滤时钟/光标等噪声
  function duplexPerceptionLabels(p) {
    const out = [];
    const ax = p && p.ax;
    if (ax && Array.isArray(ax.elements)) {
      for (const el of ax.elements.slice(0, 18)) {
        const t = String(el.title || el.value || el.desc || '').replace(/\s+/g, ' ').trim();
        if (t) out.push(String(el.role || '') + ':' + t.slice(0, 40));
      }
    }
    const br = p && p.browser;
    if (br && Array.isArray(br.elements)) {
      for (const el of br.elements.slice(0, 18)) {
        const t = String(el.text || '').replace(/\s+/g, ' ').trim();
        if (t) out.push(String(el.role || '') + ':' + t.slice(0, 40));
      }
    }
    return out;
  }

  function duplexSignificantChange(prev, next) {
    if (!prev || !next) return false;
    const pa = prev.ax || {};
    const na = next.ax || {};
    if (String(pa.app || '') !== String(na.app || '')) return true;
    const pw = pa.window || null;
    const nw = na.window || null;
    if (pw && nw) {
      const diff = Math.abs(Number(pw.x) - Number(nw.x)) + Math.abs(Number(pw.y) - Number(nw.y)) + Math.abs(Number(pw.w) - Number(nw.w)) + Math.abs(Number(pw.h) - Number(nw.h));
      if (diff > 60) return true;
    }
    const pUrl = prev.browser && prev.browser.url ? String(prev.browser.url) : '';
    const nUrl = next.browser && next.browser.url ? String(next.browser.url) : '';
    if (pUrl !== nUrl) return true;
    const pCount = (pa.elements && pa.elements.length ? pa.elements.length : 0) + (prev.browser && prev.browser.elements ? prev.browser.elements.length : 0);
    const nCount = (na.elements && na.elements.length ? na.elements.length : 0) + (next.browser && next.browser.elements ? next.browser.elements.length : 0);
    if (Math.abs(pCount - nCount) >= 2) return true;
    const pl = duplexPerceptionLabels(prev);
    const nl = duplexPerceptionLabels(next);
    if (pl.length && nl.length) {
      const pset = new Set(pl);
      const nset = new Set(nl);
      let added = 0;
      let removed = 0;
      for (const x of pset) if (!nset.has(x)) removed += 1;
      for (const x of nset) if (!pset.has(x)) added += 1;
      // 过滤单个时钟/计数文本变化（removed=1 + added=1），只把成片变化视为明显界面切换
      if (added >= 2 || removed >= 2 || added + removed >= 4) return true;
    }
    return false;
  }

  /* ---------- Perception 角色：持续监听控件树 / DOM / 变化帧，发出界面变化事件 ---------- */
  async function runDuplexPerception(rt, myToken) {
    const coord = rt.coord;
    while (!duplexStopped(rt, myToken)) {
      if (state.paused) {
        await sleep(280);
        continue;
      }
      let p = null;
      const tP0 = Date.now();
      try {
        p = await postJson('/api/perception', { withAx: true, withBrowser: true, withScreen: true, withOcr: false });
      } catch (_) {
        p = null;
      }
      recordPerf('observe', Date.now() - tP0);
      if (duplexStopped(rt, myToken)) return;
      if (p && (p.ax || p.browser)) {
        state.stats.duplexPerception = (state.stats.duplexPerception || 0) + 1;
        const sig = perceptionSignature(p);
        if (!rt.perceptionSig) {
          rt.perceptionSig = sig;
        } else if (sig && sig !== rt.perceptionSig) {
          const prev = rt.lastPerceptionPrev;
          const significant = duplexSignificantChange(prev, p);
          rt.perceptionSig = sig;
          if (significant) {
            rt.observedSig = '';
            coord.bumpObservation('perception', { source: 'ax-dom' });
            const now = Date.now();
            if (!coord.executing && now - (rt.lastExternalPreemptAt || 0) > 3000) {
              rt.lastExternalPreemptAt = now;
              duplexPreempt(rt, '感知到界面明显变化（执行器空闲）', 'normal');
            }
          }
        }
        rt.lastPerceptionPrev = p;
      }
      // 变化帧监听：每两次感知采样抓一次窗口截图，只保留变化帧供 Planner 复用
      if (rt.tick % 2 === 1 && state.frameWatch && state.shotMode !== 'text' && !state.privateMode) {
        try {
          const screenInfo =
            rt.lastPerceptionPrev && rt.lastPerceptionPrev.screen && rt.lastPerceptionPrev.screen.w
              ? rt.lastPerceptionPrev.screen
              : rt.lastPerceptionPrev && rt.lastPerceptionPrev.ax && rt.lastPerceptionPrev.ax.screen && rt.lastPerceptionPrev.ax.screen.w
              ? rt.lastPerceptionPrev.ax.screen
              : null;
          const region = await resolveShareRegion(rt.lastPerceptionPrev, screenInfo);
          if (region || !state.privateMode) {
            const args = region ? { x: region.x, y: region.y, width: region.w, height: region.h } : {};
            const shot = await callTool('screenshot', args);
            if (!duplexStopped(rt, myToken) && shot && !shot.error && shot.images && shot.images[0] && shot.images[0].data) {
              const img = shot.images[0];
              const fp = String(img.data.length) + ':' + img.data.slice(0, 160) + ':' + img.data.slice(-160);
              if (!rt.lastFrameFp) {
                rt.lastFrameFp = fp;
              } else if (fp !== rt.lastFrameFp) {
                rt.lastFrameFp = fp;
                const dims = String(shot.result || '').match(/(\d+)\s*x\s*(\d+)\s*像素/);
                const w = dims ? Number(dims[1]) : 0;
                const h = dims ? Number(dims[2]) : 0;
                rt.latestFrame = { img, fp, w, h, region, at: Date.now(), step: state.step };
                state.watch.last = rt.latestFrame;
                state.watch.seq = (state.watch.seq || 0) + 1;
                state.stats.frames = (state.stats.frames || 0) + 1;
                rt.observedSig = '';
                // 变化帧只推进观察版本并缓存给下一次快照复用：正在执行的预测性计划会因版本过期被丢弃重规划；
                // 不直接用单帧像素变化抢占正在思考的 Planner，避免光标闪烁/视频/动画造成反复 abort 风暴。
                coord.bumpObservation('frame', { source: 'frame-watch' });
              }
            }
          }
        } catch (_) {
          /* 变化帧失败不影响主流程 */
        }
      }
      rt.tick += 1;
      await sleep(760);
    }
  }

  /* ---------- 全双工快照：Planner 规划与 Executor 执行使用同一份不可变观察 ---------- */
  async function collectDuplexSnapshot(step) {
    const rt = state.duplex;
    const myToken = state.token;
    const wantOcr = optChecked('sdOcrChk', true) && state.shotMode !== 'text';
    const wantAx = optChecked('sdAxChk', true);
    const shotMode = state.shotMode || 'auto';
    const e = els();
    const coord = rt.coord;

    setStatus(T('stDuplexPerceive', { step }));
    pushBar("running", T("barDuplexPlan", { step }));
    let perception = { ocr: null, ax: null, browser: null, screen: null };
    const tPer0 = Date.now();
    try {
      perception = await postJson('/api/perception', { withAx: true, withBrowser: true, withScreen: true, withOcr: false });
    } catch (_) {
      perception = { ocr: null, ax: null, browser: null, screen: null };
    }
    state.stats.ax = (state.stats.ax || 0) + 1;
    state.stats.perceptionMs = (state.stats.perceptionMs || 0) + (Date.now() - tPer0);
    recordPerf('observe', Date.now() - tPer0);
    notePerceptionSignals(perception);
    if (duplexStopped(rt, myToken)) return null;

    const screenInfo =
      perception && perception.screen && perception.screen.w
        ? perception.screen
        : perception && perception.ax && perception.ax.screen && perception.ax.screen.w
        ? perception.ax.screen
        : null;
    if (screenInfo && screenInfo.w) {
      state.screenW = Number(screenInfo.w);
      state.screenH = Number(screenInfo.h);
    }
    if (perception && perception.ax && /astra|工作台/i.test(String(perception.ax.app || '')) && !state.macroReplay) {
      await guardFront('全双工感知到工作台在前台');
      if (duplexStopped(rt, myToken)) return null;
    }
    const axCount = perception.ax && Array.isArray(perception.ax.elements) ? perception.ax.elements.length : 0;
    const domCount = perception.browser && Array.isArray(perception.browser.elements) ? perception.browser.elements.length : 0;
    const usableText = (wantAx && axCount >= 2) || domCount >= 2;

    let needShot = false;
    if (shotMode === 'vision') needShot = true;
    else if (shotMode === 'text') needShot = false;
    else needShot = !usableText || Boolean(state.needVisualNext);

    let img = null;
    let imgW = screenInfo ? Number(screenInfo.w) || 0 : 0;
    let imgH = screenInfo ? Number(screenInfo.h) || 0 : 0;
    let shotResult = '';
    let shotFile = '';
    let region = null;
    let fp = '';

    if (needShot) {
      setStatus(T('stDuplexShot', { step }));
      pushBar("running", T("barDuplexShot", { step }));
      const tShot = Date.now();
      let shot = null;
      const wf = takeFreshFrame(2500);
      if (wf && wf.img && wf.w) {
        region = wf.region || null;
        shot = { images: [wf.img], result: `截图：${wf.w}x${wf.h} 像素（复用全双工变化帧）` };
        state.stats.frameReuse = (state.stats.frameReuse || 0) + 1;
        log(`#${step}`, '复用全双工感知捕获的变化帧（本次未重新截屏）', 'info');
      } else {
        region = await resolveShareRegion(perception, screenInfo);
        if (state.privateMode && !region) {
          throw new Error(T('sdPrivateNoFront'));
        }
        const shotArgs = region ? { x: region.x, y: region.y, width: region.w, height: region.h } : {};
        shot = await callTool('screenshot', shotArgs);
        if ((!shot || shot.error) && region && !state.privateMode) {
          log(`#${step}`, '活动窗口截图失败，改用整屏截图：' + ((shot && shot.error) || '未知错误'), 'warn');
          region = null;
          shot = await callTool('screenshot', {});
        }
        state.stats.screenshots += 1;
      }
      if (duplexStopped(rt, myToken)) return null;
      if (!shot || shot.error) throw new Error(T('sdShotFail', { err: (shot && shot.error) || T('unknownError') }));
      img = shot.images && shot.images[0];
      if (!img || !img.data) throw new Error(T('sdShotNoData'));
      shotResult = String(shot.result || '');
      const dims = shotResult.match(/(\d+)\s*x\s*(\d+)\s*像素/);
      imgW = dims ? Number(dims[1]) : 0;
      imgH = dims ? Number(dims[2]) : 0;
      if (!imgW || !imgH) throw new Error(T('sdShotNoSize'));
      state.screenW = state.screenW || imgW;
      state.screenH = state.screenH || imgH;
      state.captureOffset = region ? { x: region.x, y: region.y } : { x: 0, y: 0 };
      state.needVisualNext = false;
      state.lastHadImage = true;
      state.stats.shotMs = (state.stats.shotMs || 0) + (Date.now() - tShot);

      if (e && e.preview) {
        e.preview.src = `data:${img.mime || 'image/jpeg'};base64,${img.data}`;
        e.preview.classList.remove('hidden');
        if (e.previewEmpty) e.previewEmpty.classList.add('hidden');
        if (e.previewBadge) {
          e.previewBadge.classList.remove('hidden');
          e.previewBadge.textContent = (state.shareTarget && state.shareTarget.kind === 'window') ? T('liveWin') : (state.shareTarget && state.shareTarget.kind === 'display') ? T('liveDisp') : region ? T('liveRegion') : 'LIVE';
        }
      }

      fp = String(img.data.length) + ':' + img.data.slice(0, 160) + ':' + img.data.slice(-160);
      const sameFrame =
        step > 1 &&
        state.lastShotFp === fp &&
        state.lastFrameMeta &&
        state.lastFrameMeta.w === imgW &&
        state.lastFrameMeta.h === imgH &&
        state.lastFrameMeta.offset &&
        state.lastFrameMeta.offset.x === state.captureOffset.x &&
        state.lastFrameMeta.offset.y === state.captureOffset.y;
      if (step > 1 && state.lastShotFp) {
        if (fp === state.lastShotFp) {
          const lastH = state.history[state.history.length - 1] || '';
          if (!/动作后截图对比/.test(lastH)) {
            state.history.push('⚠️ 动作后截图对比：屏幕画面与上一步完全相同，上一步操作可能没有生效，下一步请换一种方法，不要重复同样的动作；确实做不到就输出 done。');
            log(`#${step}`, '动作后截图对比：屏幕没有变化，已提醒模型换方法', 'warn');
          }
        } else {
          state.history.push('动作后截图对比：屏幕已发生变化 ✓');
        }
      }
      state.lastShotFp = fp;

      if (wantOcr) {
        const fm = shotResult.match(/截图文件：([^\n]+)/);
        shotFile = fm ? fm[1].trim() : '';
      }
      if (wantOcr && shotFile) {
        const cachedOcr =
          sameFrame && state.lastFrameOcr && state.lastFrameOcr.fp === fp && state.lastFrameOcr.w === imgW && state.lastFrameOcr.h === imgH
            ? state.lastFrameOcr.ocr
            : null;
        if (cachedOcr) {
          perception.ocr = cachedOcr;
          state.stats.reused += 1;
          log(`#${step}`, '画面与上一步一致，复用缓存的 OCR 文字坐标（未重复识别）', 'info');
        } else {
          const tOcr = Date.now();
          try {
            const o = await postJson('/api/perception', { file: shotFile, withOcr: true });
            perception.ocr = o && o.ocr ? o.ocr : null;
          } catch (_) {
            perception.ocr = null;
          }
          state.stats.ocr = (state.stats.ocr || 0) + 1;
          state.stats.perceptionMs = (state.stats.perceptionMs || 0) + (Date.now() - tOcr);
          state.lastFrameOcr = { fp, w: imgW, h: imgH, ocr: perception.ocr };
        }
      }
      state.lastFrameMeta = { w: imgW, h: imgH, offset: { x: state.captureOffset.x, y: state.captureOffset.y }, fp };
      rt.lastFrameFp = fp;
      rt.latestFrame = { img, fp, w: imgW, h: imgH, region, at: Date.now(), step };
    } else {
      state.captureOffset = { x: 0, y: 0 };
      state.lastHadImage = false;
      state.needVisualNext = false;
      state.stats.textSteps += 1;
      if (!imgW || !imgH) {
        imgW = 1728;
        imgH = 1117;
      }
      if (e && e.preview) {
        e.preview.classList.add('hidden');
        if (e.previewEmpty) {
          e.previewEmpty.classList.remove('hidden');
          e.previewEmpty.textContent =
            shotMode === 'text' ? T('shotModeTextHint') : T('shotModeEnoughHint');
        }
        if (e.previewBadge) {
          e.previewBadge.classList.remove('hidden');
          e.previewBadge.textContent = T('badgeNoShot');
        }
      }
    }
    if (duplexStopped(rt, myToken)) return null;
    if (state.privateMode && perception.ax && Array.isArray(perception.ax.elements)) {
      const before = perception.ax.elements.length;
      perception.ax.elements = perception.ax.elements.filter(
        (el) => !/secure|password|密码/i.test(String(el.role || '') + ' ' + String(el.subrole || '') + ' ' + String(el.desc || ''))
      );
      const removed = before - perception.ax.elements.length;
      if (removed > 0) log(`#${step}`, `私有模式已屏蔽 ${removed} 个密码类控件`, 'info');
    }
    if (!wantAx && perception.ax) perception.ax = Object.assign({}, perception.ax, { elements: [] });

    state.lastOcr = perception && perception.ocr && Array.isArray(perception.ocr.boxes) ? perception.ocr.boxes : [];
    state.lastAx = perception && perception.ax ? perception.ax : null;
    state.lastDom = perception && perception.browser && Array.isArray(perception.browser.elements) ? perception.browser.elements : [];
    state.stepW = imgW;
    state.stepH = imgH;
    state.step = step;
    renderStats();

    const snap = {
      step,
      perception,
      img,
      imgW,
      imgH,
      offset: { x: state.captureOffset.x || 0, y: state.captureOffset.y || 0 },
      ocr: state.lastOcr,
      ax: state.lastAx,
      dom: state.lastDom,
      hadImage: Boolean(state.lastHadImage && img && img.data),
      sig: perceptionSignature(perception) + '|' + (fp || ''),
      at: Date.now(),
      version: coord.observationVersion,
    };
    if (rt.observedSig !== snap.sig) {
      rt.observedSig = snap.sig;
      coord.bumpObservation('planner', { sig: snap.sig });
      snap.version = coord.observationVersion;
    }
    rt.latestSnapshot = snap;
    return snap;
  }

  /* ---------- Planner 角色：持续读取模型流，把动作放入有界队列；不等 Executor 执行完 ---------- */
  function duplexPlanningNote(rt, coord, plan, snap) {
    const ref = rt.latestSnapshot || snap || {};
    const imgW = ref.imgW || state.stepW;
    const imgH = ref.imgH || state.stepH;
    const ocr = ref.ocr || state.lastOcr || [];
    const dom = ref.dom || state.lastDom || [];
    const parts = [`\n【全双工并行模式（实验性）】Planner（你）与 Executor、Perception 正在并发运行。`];
    parts.push(`当前 epoch=${plan.epoch} · 观察版本=${plan.observationVersion}${plan.speculative ? '（预测性预规划）' : ''}。`);
    if (plan.speculative) {
      parts.push('上一轮动作仍在执行中，本轮属于预测性预规划：请基于它生效后的预期界面规划下一步（最多提前 1-2 个动作），不要把必须看到执行结果才能确定的操作写死；不确定就输出 {"action":"wait","ms":500} 或 {"action":"see"}。');
    }
    if (coord.executing && coord.executing.action) {
      parts.push('Executor 正在执行：' + describeAction(coord.executing.action, imgW, imgH, ocr, dom));
    }
    if (coord.queue.length) {
      parts.push(
        '已排队等待执行的动作（不要重复输出它们）：\n' +
          coord.queue
            .map((it, idx) => `${idx + 1}. ${describeAction(it.action, imgW, imgH, ocr, dom)}`)
            .join('\n')
      );
    }
    parts.push('预规划动作在真正执行前会校验界面版本；如果界面变化、失败、用户插话或高风险审批，会立即丢弃未执行动作并让你重新规划。');
    parts.push('继续按逐行输出模式：每个动作单独一行 JSON（不要输出 markdown 代码块）。');
    return parts.join('\n');
  }

  function duplexHandleSee(rt, step, snap) {
    if (state.shotMode === 'text') {
      state.seeCount = (state.seeCount || 0) + 1;
      log(`#${step}`, '当前是「文本感知（不截图）」模式，忽略模型的查看屏幕请求；请依据控件树/DOM 继续', 'warn');
      state.history.push(`${step}. 当前为文本感知模式，不截图；请依据控件树/DOM 继续，信息不足就直接输出 done 说明原因。`);
      duplexPreempt(rt, '模型请求查看屏幕（文本模式忽略）', 'normal');
      if (state.seeCount >= 2) {
        finish('error', T('sdTextOnlyNeedShot'));
      }
      return;
    }
    if (snap && snap.hadImage) {
      log(`#${step}`, '模型请求查看屏幕，但本轮已经提供了截图，已忽略该请求', 'warn');
      state.history.push(`${step}. 已提供截图，忽略重复的 see 请求`);
      duplexPreempt(rt, '模型重复请求查看屏幕', 'normal');
      return;
    }
    state.needVisualNext = true;
    state.history.push(`${step}. 请求查看当前屏幕截图（下一轮按需提供）`);
    log(`#${step}`, '模型请求查看屏幕截图，下一轮将按需截图', 'info');
    setStatus(T('stDuplexNeedShot', { step }));
    duplexPreempt(rt, '模型请求查看屏幕截图', 'normal');
  }

  async function runDuplexPlanner(rt, myToken) {
    const coord = rt.coord;
    const profile = state.profile;
    const waitSignal = rt.stopController.signal;
    let round = 0;
    let transientRetry = 0;
    const TRANSIENT_MAX = 3;

    while (!duplexStopped(rt, myToken)) {
      await waitWhilePaused();
      if (duplexStopped(rt, myToken)) return;
      while (rt.plannerHold && !duplexStopped(rt, myToken)) await sleep(100);
      if (duplexStopped(rt, myToken)) return;
      let plannable = false;
      try {
        plannable = await coord.waitUntilPlannable(waitSignal);
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        throw err;
      }
      if (!plannable || duplexStopped(rt, myToken)) return;
      if (rt.plannerHold) continue;

      if (round >= state.maxSteps) {
        rt.plannerDone = true;
        if (!coord.queue.length && !coord.executing) {
          finish('done', T('sdFinishMaxSteps', { n: state.maxSteps }));
        }
        return;
      }

      round += 1;
      state.step = round;
      let snap = null;
      try {
        snap = await collectDuplexSnapshot(round);
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        throw err;
      }
      if (!snap || duplexStopped(rt, myToken)) return;

      const plan = coord.beginPlan({
        step: round,
        observationVersion: coord.observationVersion,
        speculative: Boolean(coord.executing || coord.queue.length),
      });
      state.stats.duplexPlans = (state.stats.duplexPlans || 0) + 1;
      renderStats();

      let controller = new AbortController();
      rt.controller = controller;
      state.controller = controller;
      const tModel = Date.now();
      const hasImage = Boolean(snap.hadImage && snap.img && snap.img.data);
      const note = duplexPlanningNote(rt, coord, plan, snap);
      const prompt = buildPrompt(state.goal, snap.imgW, snap.imgH, state.history, state.interjections, snap.perception) + note;
      state.interjections = [];
      const makeBody = (withImage) => {
        const msg = { role: 'user', content: prompt };
        if (withImage && snap.img && snap.img.data) msg.images = [{ mime: snap.img.mime || 'image/jpeg', data: snap.img.data }];
        return { provider: profile, system: skydiveSystem(), messages: [msg], tools: [] };
      };
      const startStream = (withImage) => {
        const live = createLiveStream();
        live.p = callModelStream(makeBody(!state.textOnly && withImage), controller.signal, (partialText) => {
          if (duplexStopped(rt, myToken) || controller.signal.aborted) return '';
          live.feed(partialText);
          feedStreamSayTts(partialText);
          setStatus(T('stDuplexThink', { round, n: live.actions.length }));
          return '';
        })
          .then((r) => {
            if (!live.raw) live.raw = String((r && r.text) || '');
          })
          .catch((e) => {
            live.error = e;
          })
          .finally(() => {
            live.ended = true;
            endStreamSayTts();
            live.wake();
          });
        return live;
      };

      let live = startStream(hasImage);
      await waitForAction(live, 0);
      if (duplexStopped(rt, myToken)) {
        try { controller.abort(); } catch (_) {}
        return;
      }
      const firstErrMsg = live.error && live.error.message ? live.error.message : live.error ? String(live.error) : '';
      if (!live.actions.length && !state.textOnly && hasImage && firstErrMsg && isImageUnsupportedError(firstErrMsg)) {
        const hasPerception =
          (state.lastOcr && state.lastOcr.length > 0) ||
          (state.lastDom && state.lastDom.length > 0) ||
          Boolean(state.lastAx && Array.isArray(state.lastAx.elements) && state.lastAx.elements.length);
        if (!hasPerception) {
          throw new Error(
            T('sdNoVisionNoPerception', { model: profile.model || profile.name, err: firstErrMsg })
          );
        }
        state.textOnly = true;
        state.autoTextOnly = true;
        rememberTextOnly(profile);
        log(
          `#${round}`,
          `当前模型「${profile.model || profile.name}」不接受图片输入，已自动切换为纯文本模式（OCR 文字 + 控件树 + DOM 坐标）；建议换用视觉模型`,
          'warn'
        );
        setStatus(T('stDuplexNoVision', { round }), 'warn');
        controller = new AbortController();
        rt.controller = controller;
        state.controller = controller;
        live = startStream(false);
        await waitForAction(live, 0);
        if (duplexStopped(rt, myToken)) return;
      }
      state.stats.modelMs = (state.stats.modelMs || 0) + (Date.now() - tModel); recordPerf('plan', Date.now() - tModel);
      if (!state.firstAiRecorded && state.taskStartAt) { state.firstAiRecorded = true; recordPerf('firstai', Date.now() - state.taskStartAt); }
      renderStats();

      if (!coord.isEpochCurrent(plan.epoch)) {
        try { if (!live.ended) controller.abort(); } catch (_) {}
        if (rt.controller === controller) rt.controller = null;
        if (state.controller === controller) state.controller = null;
        continue;
      }

      if (!live.actions.length) {
        const emsg = live.error && live.error.message ? live.error.message : live.error ? String(live.error) : '';
        if (live.error && !(live.error.name === 'AbortError')) {
          if (isTransientModelError(emsg) && transientRetry < TRANSIENT_MAX) {
            transientRetry += 1;
            log(`#${round}`, `模型暂时不可用（${String(emsg).slice(0, 60)}），${transientRetry}/${TRANSIENT_MAX} 后重试`, 'warn');
            try { controller.abort(); } catch (_) {}
            if (rt.controller === controller) rt.controller = null;
            if (state.controller === controller) state.controller = null;
            await sleep(1500 * transientRetry);
            continue;
          }
          try { controller.abort(); } catch (_) {}
          if (rt.controller === controller) rt.controller = null;
          if (state.controller === controller) state.controller = null;
          throw live.error;
        }
        const rawTrim = String(live.raw || '').trim();
        state.history.push(`${round}. 模型输出无法解析为 JSON：${rawTrim.slice(0, 120).replace(/\s+/g, ' ')}`);
        log(`#${round}`, '模型输出不是合法动作 JSON，下一轮重试：' + (rawTrim.slice(0, 100).replace(/\s+/g, ' ') || emsg), 'warn');
        if (rt.controller === controller) rt.controller = null;
        if (state.controller === controller) state.controller = null;
        await sleep(120);
        continue;
      }

      // 本轮规划成功：清掉之前的限流/超时重试计数
      transientRetry = 0;

      // 防止模型卡死循环：连续返回同样的动作
      const sigOf = (list) => list.map((a) => JSON.stringify(a)).join('|');
      const sig = sigOf(live.actions.slice(0, 3));
      if (sig && sig === state.lastSig) state.sameSigCount += 1;
      else {
        state.lastSig = sig;
        state.sameSigCount = 1;
      }
      if (state.sameSigCount >= 4) {
        log(`#${round}`, `连续 ${state.sameSigCount} 轮重复完全相同的操作，可能没有生效，已自动停止`, 'warn');
        try { controller.abort(); } catch (_) {}
        rt.controller = null;
        finish('done', T('sdFinishRepeat', { n: state.sameSigCount, last: describeAction(live.actions[0], snap.imgW, snap.imgH, snap.ocr, snap.dom) }));
        return;
      }
      if (state.sameSigCount === 2) {
        state.history.push('⚠️ 刚才连续两轮是完全相同的动作；如果屏幕没有变化，下一轮必须换方法，不要重复。');
      }
      if (state.sameSigCount === 3 && state.deciderEnabled && state.deciderProfile && state.decideCount < 2) {
        const verd = await askDecider('主模型连续输出完全相同的动作，界面可能没有反应。请判断用户目标现在是否已经完成？');
        if (duplexStopped(rt, myToken)) return;
        if (verd && verd.done) {
          try { controller.abort(); } catch (_) {}
          rt.controller = null;
          log(`#${round}`, '决策模型判断任务其实已经完成，提前收尾', 'info');
          finish('done', T('sdFinishVerified'));
          return;
        }
        state.decideCount += 1;
        planReplanHint();
      }

      let i = 0;
      while (!duplexStopped(rt, myToken) && coord.isEpochCurrent(plan.epoch)) {
        let hasAction = false;
        try {
          hasAction = await waitForAction(live, i);
        } catch (_) {
          hasAction = false;
        }
        if (!hasAction) break;
        const action = live.actions[i];
        const idx = i;
        i += 1;
        if (!action || typeof action !== 'object') continue;
        if (!coord.isEpochCurrent(plan.epoch)) break;

        if (action.action === 'see') {
          duplexHandleSee(rt, round, snap);
          try { controller.abort(); } catch (_) {}
          break;
        }
        if (action.action === 'say') {
          const msgSay = String(action.say || action.text || action.summary || live.say || '').trim();
          let terminal = false;
          if (!live.ended && live.actions.length <= idx + 1) {
            await sleep(700);
            if (duplexStopped(rt, myToken)) break;
            if (!coord.isEpochCurrent(plan.epoch)) break;
            terminal = live.actions.length <= idx + 1;
          } else if (live.actions.length <= idx + 1) {
            terminal = true;
          }
          const meta = {
            epoch: plan.epoch,
            planId: plan.planId,
            step: round,
            observationVersion: plan.observationVersion,
            speculative: plan.speculative,
            snapshot: snap,
            final: terminal,
            progress: !terminal,
          };
          let q = null;
          if (terminal) rt.plannerHold = true;
          try {
            q = await coord.enqueue(Object.assign({}, action, { action: 'say', say: msgSay, text: msgSay }), meta, controller.signal);
          } catch (err) {
            if (terminal) rt.plannerHold = false;
            if (err && err.name === 'AbortError') break;
            throw err;
          }
          if (q && q.stale) {
            if (terminal) rt.plannerHold = false;
            if (q.reason !== 'epoch') log('全双工', '进度播报动作已过期，丢弃并重新规划', 'info');
            break;
          }
          if (terminal) {
            try { controller.abort(); } catch (_) {}
            break;
          }
          continue;
        }
        if (action.action === 'done' || action.action === 'ask') {
          const meta = {
            epoch: plan.epoch,
            planId: plan.planId,
            step: round,
            observationVersion: plan.observationVersion,
            speculative: plan.speculative,
            snapshot: snap,
            terminal: true,
          };
          let q = null;
          rt.plannerHold = true;
          if (action.action === 'ask') coord.setBarrier('ask', true);
          try {
            q = await coord.enqueue(action, meta, controller.signal);
          } catch (err) {
            rt.plannerHold = false;
            if (action.action === 'ask') coord.setBarrier('ask', false);
            if (err && err.name === 'AbortError') break;
            throw err;
          }
          if (q && q.stale) {
            rt.plannerHold = false;
            if (action.action === 'ask') coord.setBarrier('ask', false);
            if (q.reason !== 'epoch') log('全双工', `终止动作已过期（${q.reason}），丢弃并重新规划`, 'info');
            break;
          }
          try { controller.abort(); } catch (_) {}
          break;
        }

        const meta = {
          epoch: plan.epoch,
          planId: plan.planId,
          step: round,
          observationVersion: plan.observationVersion,
          speculative: plan.speculative,
          snapshot: snap,
        };
        let q = null;
        try {
          q = await coord.enqueue(action, meta, controller.signal);
        } catch (err) {
          if (err && err.name === 'AbortError') break;
          throw err;
        }
        if (!q || q.stale) {
          if (q && q.stale && q.reason !== 'epoch') {
            state.stats.duplexStale = (state.stats.duplexStale || 0) + 1;
            renderStats();
            log('全双工', `预规划动作已过期（${q.reason}），丢弃并触发重规划`, 'warn');
            duplexPreempt(rt, '预规划动作过期', 'normal', q.reason);
          }
          break;
        }
      }
      try {
        if (!live.ended) controller.abort();
      } catch (_) {}
      if (rt.controller === controller) rt.controller = null;
      if (state.controller === controller) state.controller = null;
      renderStats();
      await sleep(40);
    }
  }

  /* ---------- 可选 P2：轻量视觉/决策模型实时偏差复核 ---------- */
  async function duplexObserverCheck(rt, item) {
    if (!item || !state.deciderEnabled || !state.deciderProfile) return null;
    const action = item.action || {};
    const actionName = String(action.action || '');
    if (!['click', 'double_click', 'right_click', 'click_text', 'drag', 'open_app'].includes(actionName)) return null;
    const coord = rt.coord;
    const versionChanged = coord.observationVersion !== item.observationVersion;
    if (!item.speculative && !versionChanged) return null;
    const now = Date.now();
    if (now - (rt.lastObserverAt || 0) < 1200) return null;
    rt.lastObserverAt = now;
    const snap = item.snapshot || rt.latestSnapshot;
    if (!snap) return null;
    const imgObj = (rt.latestFrame && rt.latestFrame.img) || (versionChanged ? null : snap.img) || snap.img;
    const desc = describeAction(action, snap.imgW, snap.imgH, snap.ocr, snap.dom);
    const p = state.deciderProfile;
    const vision = p && p.vision !== false && imgObj && imgObj.data;
    const msg = [
      '用户目标：' + state.goal,
      '待执行动作：' + desc,
      item.speculative ? '该动作来自预测性预规划（在执行上一动作期间提前生成）。' : '该动作来自同一批动作，但界面在规划后发生了变化。',
      '最近操作记录：',
      state.history.slice(-6).join('\n') || '（无）',
      '当前界面控件摘要：' + (axDigest() || '（无）'),
    ].join('\n');
    const userMsg = { role: 'user', content: msg };
    if (vision) userMsg.images = [{ mime: imgObj.mime || 'image/jpeg', data: imgObj.data }];
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      try { ctrl.abort(); } catch (_) {}
    }, 2600);
    try {
      const out = await postJson(
        '/api/llm',
        {
          provider: Object.assign({}, p, { maxTokens: 90, temperature: 0 }),
          system:
            '你是 Astra 全双工模式的实时偏差观察员。根据用户目标、待执行动作、最近操作和当前界面（截图/控件摘要），判断“现在立刻执行待执行动作”是否仍然安全且符合目标。只输出一个 JSON：{"aligned":true 或 false,"hint":"不一致时用一句话说明原因"}',
          messages: [userMsg],
          tools: [],
        },
        ctrl.signal
      );
      const text = String((out && out.text) || '').trim();
      const m = text.match(/\{[\s\S]*\}/);
      if (!m) return null;
      const j = JSON.parse(m[0]);
      state.stats.duplexObserve = (state.stats.duplexObserve || 0) + 1;
      renderStats();
      const aligned = !(j.aligned === false || j.aligned === 'false');
      return { reject: !aligned, hint: String(j.hint || '').slice(0, 120) };
    } catch (_) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /* ---------- Executor 动作收尾后的轻量感知同步：界面变化则推进观察版本，使预测性动作过期 ---------- */
  async function duplexAfterActionSync(rt, item, snap) {
    if (duplexStopped(rt)) return;
    let p = null;
    try {
      p = await postJson('/api/perception', { withAx: true, withBrowser: true, withScreen: true, withOcr: false });
    } catch (_) {
      p = null;
    }
    if (!p || duplexStopped(rt)) return;
    const sig = perceptionSignature(p);
    if (sig && sig !== rt.observedSig) {
      rt.observedSig = sig;
      rt.perceptionSig = sig;
      rt.lastPerceptionPrev = p;
      rt.coord.bumpObservation('action-result', { actionId: item.actionId, sig });
    } else if (sig) {
      rt.lastPerceptionPrev = p;
    }
  }

  async function executeDuplexItem(rt, item, myToken) {
    const coord = rt.coord;
    const action = item.action || {};
    const snap = item.snapshot || rt.latestSnapshot;
    if (!snap) return;
    const step = item.step || state.step || 1;
    const imgW = snap.imgW;
    const imgH = snap.imgH;
    const ocr = snap.ocr || [];
    const dom = snap.dom || [];

    if (!rt.frameByStep) rt.frameByStep = {};
    if (!rt.frameByStep[step]) {
      const f = { step, desc: '', ok: true, ms: 0, at: Date.now(), image: snap.img ? snap.img.data : '' };
      state.runFrames.push(f);
      if (state.runFrames.length > 30) state.runFrames.shift();
      rt.frameByStep[step] = f;
    }
    const frame = rt.frameByStep[step];

    if (action.action === 'say') {
      const msgSay = String(action.say || action.text || action.summary || '').trim();
      if (msgSay) {
        log(`#${step}`, msgSay, 'ok');
        state.history.push(`${step}. 回答：${msgSay}`);
      }
      if (item.final) {
        frame.desc = frame.desc || `回答：${msgSay.slice(0, 40)}`;
        finish('done', msgSay || T('sdFallbackOk'));
      }
      return;
    }

    if (action.action === 'done') {
      const summary = String(action.summary || action.say || '任务已完成').slice(0, 500);
      if (state.deciderEnabled && state.deciderProfile && state.decideCount < 2 && step >= 2) {
        setStatus(T('stDuplexDecide', { step }));
        const verd = await askDecider('主模型认为任务已经完成，请复核界面上是否真的达成用户目标。');
        if (duplexStopped(rt, myToken)) return;
        if (verd && verd.done === false && verd.hint) {
          state.decideCount += 1;
          log(`#${step}`, `决策模型复核：还没完成（${verd.hint}），继续执行`, 'warn');
          state.history.push(`${step}. 决策模型复核：任务尚未完成 —— ${verd.hint}`);
          setStatus(T('stDeciderBehind', { hint: verd.hint }), 'warn');
          rt.plannerHold = false;
          duplexPreempt(rt, '决策模型复核未完成', 'high', verd.hint);
          return;
        }
        if (verd) log(`#${step}`, '决策模型复核：确认已完成', 'info');
      }
      frame.desc = frame.desc ? frame.desc + ' → 完成' : '完成';
      finish('done', summary);
      return;
    }

    if (action.action === 'ask') {
      const q = String(action.question || action.text || action.say || '需要你确认一下').trim();
      frame.desc = frame.desc ? frame.desc + ' → 提问' : '向用户提问';
      coord.setBarrier('ask', true);
      duplexPreempt(rt, '等待用户回答', 'high', q);
      const ans = await askUser(q, action.options);
      coord.setBarrier('ask', false);
      rt.plannerHold = false;
      if (duplexStopped(rt, myToken)) return;
      if (ans) {
        log(`#${step}`, `用户回答：${ans}`, 'ok');
        state.history.push(`${step}. 提问：${q.slice(0, 80)} → 用户回答：${ans}`);
        setStatus(T('stAnswer', { ans }));
        pushBar("running", T("barAnswer", { a: ans.slice(0, 34) }));
      } else {
        state.history.push(`${step}. 提问：${q.slice(0, 80)} → 用户没有回答（已跳过）`);
      }
      return;
    }

    const coordError = coordinateActionError(action, imgW, imgH);
    if (coordError) {
      const blockedDesc = `${String(action.action || '动作')}：${coordError}`;
      log(`#${step}`, `${blockedDesc}，已取消且不会进入风险审批`, 'error');
      state.history.push(`${step}. ${blockedDesc}（未执行）`);
      frame.ok = false;
      frame.desc = frame.desc ? `${frame.desc} → ${blockedDesc}` : blockedDesc;
      state.needVisualNext = true;
      state.macroInvalid = true;
      notePlanItemFail(coordError, 'coord');
      duplexPreempt(rt, '无效坐标已拦截', 'high', coordError);
      return;
    }

    let desc = describeAction(action, imgW, imgH, ocr, dom);
    // 坐标复核 + 吸附（使用动作所属快照）
    const ver = verifyClickTarget(action, imgW, imgH, desc, snap);
    if (ver.error) {
      log(`#${step}`, ver.error, 'error');
      state.history.push(`${step}. ${desc} → 失败：${ver.error}`);
      frame.ok = false;
      frame.desc = frame.desc ? frame.desc + ' → ' + desc + '（复核冲突已取消）' : desc + '（复核冲突已取消）';
      state.needVisualNext = true;
      state.macroInvalid = true;
      notePlanItemFail(ver.error, 'ver');
      duplexPreempt(rt, '坐标复核冲突', 'high', ver.error);
      return;
    }
    if (ver.action) {
      if (ver.action.x !== undefined) action.x = ver.action.x;
      if (ver.action.y !== undefined) action.y = ver.action.y;
    }
    if (ver.changed && ver.note) {
      log(`#${step}`, ver.note, 'info');
      desc = describeAction(action, imgW, imgH, ocr, dom);
    } else if (ver.note) {
      log(`#${step}`, ver.note, 'info');
    }
    frame.desc = frame.desc ? frame.desc + ' → ' + desc : desc;

    // 高风险操作串行审批：暂停 Planner，清空预规划队列，等用户确认后再继续当前动作
    const risk = detectRiskReason(action, desc, '', imgW, imgH, snap);
    if (risk) {
      coord.setBarrier('approval', true);
      duplexPreempt(rt, '高风险操作等待审批', 'high', desc);
      pushBar('paused', T('barConfirm', { d: desc.slice(0, 36) }));
      setStatus(T('stRiskPending', { desc, risk }), 'paused');
      log(`#${step}`, `⚠ 不可逆操作审批：${desc}（${risk}）`, 'warn');
      let ok = false;
      try {
        ok = await confirmRisky(desc, risk);
      } finally {
        coord.setBarrier('approval', false);
      }
      if (duplexStopped(rt, myToken)) return;
      if (!ok) {
        log(`#${step}`, '用户取消了这次高风险操作，已跳过并重新规划', 'warn');
        state.history.push(`${step}. ${desc} → 用户取消（高风险操作未执行）`);
        frame.ok = false;
        frame.desc = frame.desc + '（用户取消）';
        state.macroInvalid = true;
        state.needVisualNext = true;
        notePlanItemFail('用户取消高风险操作', 'riskCancel');
        setStatus(T('stRiskCancel'), 'paused');
        pushBar("running", T("barCancelled"));
        duplexPreempt(rt, '高风险操作被用户取消', 'high', desc);
        return;
      }
      log(`#${step}`, '已确认执行高风险操作', 'ok');
      pushBar("running", T("barDuplex", { d: desc }));
    }

    // 运行模式门控：Watch 只观察、Dry/Guide 只标注，不产生真实输入
    const runMode = state.runMode || 'act';
    if (runMode === 'watch' && /^(click|double_click|right_click|click_text|drag|type|key|scroll|open_app)$/.test(String(action.action))) {
      log(`#${step}`, 'Watch 只观察模式禁止执行鼠标/键盘操作，已拦截', 'warn');
      state.history.push(`${step}. [Watch] 已拦截操作：${desc}`);
      finish('done', T('sdWatchNoAction'));
      return;
    }
    if (runMode === 'dry' || runMode === 'guide') {
      state.captureOffset = snap.offset || { x: 0, y: 0 };
      state.lastOcr = ocr;
      state.lastDom = dom;
      state.lastAx = snap.ax;
      const explain = String(action.say || '').trim();
      const label = runMode === 'guide' ? `讲解：${explain || desc}` : `预演：${desc}`;
      pushOverlayForAction(action, imgW, imgH, label, '', ocr);
      state.stats.preview = (state.stats.preview || 0) + 1;
      state.macroInvalid = true;
      log(`#${step}`, `${label}（${runMode === 'guide' ? '讲解模式，等待用户操作' : '预演模式'}，未执行真实操作）`, 'info');
      state.history.push(`${step}. [${runMode === 'guide' ? '讲解' : '预演'}] ${desc}${explain ? '：' + explain : ''}（未执行）`);
      frame.desc = frame.desc + (runMode === 'guide' ? '（讲解）' : '（预演）');
      if (runMode === 'guide') {
        await guideWaitForUser(desc, explain);
      } else {
        if (explain) speak(explain);
        await sleep(600);
      }
      return;
    }

    if (/^(click|double_click|right_click|click_text|drag|type|key|scroll)$/.test(String(action.action))) {
      await guardFront(desc);
      if (duplexStopped(rt, myToken)) return;
    }

    macroRecordAction(action);
    state.captureOffset = snap.offset || { x: 0, y: 0 };
    state.lastOcr = ocr;
    state.lastDom = dom;
    state.lastAx = snap.ax;
    const prefix = item.speculative ? '预规划 · ' : '';
    pushOverlayForAction(action, imgW, imgH, prefix + desc, '', ocr);
    setStatus(T('stDuplexStep', { step, desc }));
    pushBar("running", T("barDuplex", { d: desc }));

    if (optChecked('sdDryChk', false)) {
      log(`#${step}`, `动作预览（1.2 秒后执行）：${desc}`, 'info');
      await sleep(1200);
      if (duplexStopped(rt, myToken)) return;
    }

    const execCtrl = startDuplexExecController();
    if (!execCtrl.signal.aborted && state.duplex) state.duplex.execController = execCtrl;
    const tAct = Date.now();
    let res;
    try {
      if (desktop() && typeof desktop().skydive.setActing === 'function') desktop().skydive.setActing(true);
      bumpAiInput();
      if (action.action === 'wait') {
        const sw = await smartWait(clamp(Math.round(num(action.ms) || 800), 100, 10000));
        res = { result: sw.result };
      } else {
        res = await executeAction(action, imgW, imgH, execCtrl.signal, ocr, snap.offset || { x: 0, y: 0 });
      }
    } catch (err) {
      if (duplexStopped(rt, myToken)) return;
      res = { error: err && err.message ? err.message : String(err) };
    }
    frame.ms += Date.now() - tAct;
    if (duplexStopped(rt, myToken)) return;

    if (res && res.error) {
      frame.ok = false;
      state.needVisualNext = true;
      state.macroInvalid = true;
      log(`#${step}`, `${desc} → 失败：${res.error}`, 'error');
      state.history.push(`${step}. ${desc} → 失败：${res.error}`);
      setStatus(T('stDuplexStepFail', { step, err: res.error }));
      notePlanItemFail(res.error, 'exec');
      duplexPreempt(rt, '动作执行失败', 'high', res.error);
      return;
    }
    let rtext = res && res.result ? String(res.result) : '成功';
    let typedOk = true;
    if (action.action === 'type') {
      const v = await verifyTypedByAx(action.text);
      if (v.note) {
        rtext += '（' + v.note + '）';
        log(`#${step}`, v.note, v.ok ? 'info' : 'warn');
        typedOk = Boolean(v.ok);
        if (!v.ok) state.needVisualNext = true;
      }
    }
    if (typedOk) notePlanItemOk();
    else notePlanItemFail('输入校验未通过', 'typeVerify');
    if (action.action === 'open_app') await sleep(450);
    log(`#${step}`, `${desc} → ${rtext}`, 'ok');
    state.history.push(`${step}. ${desc} → ${rtext}`);
    await duplexAfterActionSync(rt, item, snap);
    await sleep(40);
  }

  /* ---------- Executor 角色：独立串行消费动作队列 ---------- */
  async function runDuplexExecutor(rt, myToken) {
    const coord = rt.coord;
    while (!duplexStopped(rt, myToken)) {
      let item = null;
      try {
        item = await coord.takeNext();
      } catch (_) {
        return;
      }
      if (!item) return;
      if (duplexStopped(rt, myToken)) return;
      await waitWhilePaused();
      if (duplexStopped(rt, myToken)) return;

      let result = { ok: true };
      let preemptAfter = null;
      try {
        const v = coord.validateAction(item);
        if (!v.ok) {
          if (v.reason === 'observation-version') {
            state.stats.duplexStale = (state.stats.duplexStale || 0) + 1;
            renderStats();
            log('全双工', `预规划动作已过期（观察版本 ${v.actionObservationVersion} → ${v.currentObservationVersion}），丢弃并重规划`, 'warn');
            result = { ok: false, stale: true };
            preemptAfter = ['预规划界面版本过期', 'normal'];
          } else if (v.reason === 'epoch') {
            result = { ok: false, skipped: 'epoch' };
          } else if (v.reason === 'stopped') {
            return;
          }
        } else {
          const obs = await duplexObserverCheck(rt, item);
          if (duplexStopped(rt, myToken)) return;
          if (obs && obs.reject) {
            state.stats.duplexStale = (state.stats.duplexStale || 0) + 1;
            renderStats();
            log('全双工', `轻量视觉复核判定偏离（${obs.hint || '界面与计划不一致'}），取消预规划动作并重规划`, 'warn');
            result = { ok: false, observerRejected: true };
            preemptAfter = ['轻量视觉复核判定偏离', 'high'];
          } else {
            await executeDuplexItem(rt, item, myToken);
          }
        }
      } catch (err) {
        if (!duplexStopped(rt, myToken)) {
          const msg = err && err.message ? err.message : String(err);
          log('全双工', '执行器异常：' + msg, 'error');
          state.history.push(`${item.step || state.step}. 执行异常：${msg}`);
          result = { ok: false, error: msg };
          preemptAfter = ['执行器异常', 'high'];
        }
      } finally {
        coord.finishExecuting(item, result);
      }
      if (!duplexStopped(rt, myToken) && preemptAfter) duplexPreempt(rt, preemptAfter[0], preemptAfter[1]);
      if (rt.plannerDone && !duplexStopped(rt, myToken) && !coord.queue.length && !coord.executing) {
        finish('done', T('sdFinishMaxSteps', { n: state.maxSteps }));
        return;
      }
    }
  }

  async function runFullDuplex() {
    const myToken = state.token;
    const profile = state.profile;
    const Duplex = typeof window !== 'undefined' ? window.SkydiveDuplex : null;
    if (!Duplex || !Duplex.DuplexCoordinator) throw new Error(T('sdDuplexModuleMissing'));
    if (!state.firstShotDone && !state.macroReplay) {
      const d0 = desktop();
      if (d0 && typeof d0.skydive.minimizeMain === 'function') {
        try { d0.skydive.minimizeMain(); } catch (_) {}
        await sleep(260);
      }
      state.firstShotDone = true;
    }
    let rt = null;
    const coord = new Duplex.DuplexCoordinator({
      runId: state.runId || 'run-' + Date.now(),
      maxAhead: DUPLEX_MAX_AHEAD,
      onPreempt: (ev) => {
        const curRt = state.duplex;
        if (!curRt) return;
        if (curRt.controller && !curRt.controller.signal.aborted) {
          try { curRt.controller.abort(); } catch (_) {}
        }
        state.stats.duplexPreempts = (state.stats.duplexPreempts || 0) + 1;
        if (ev.dropped > 0) {
          curRt.plannerHold = false;
          // 队列里的 ask/done 被抢占丢弃时，释放提问屏障，避免 Planner 永久等待
          try { curRt.coord.setBarrier('ask', false); } catch (_) {}
        }
        log(
          '全双工',
          `事件抢占重规划：${ev.reason}｜epoch ${ev.epoch}，丢弃 ${ev.dropped} 个未执行动作${ev.detail ? '（' + String(ev.detail).slice(0, 60) + '）' : ''}`,
          ev.priority >= 3 ? 'warn' : 'info'
        );
        renderStats();
      },
    });
    rt = {
      coord,
      stopped: false,
      controller: null,
      execController: new AbortController(),
      stopController: new AbortController(),
      latestSnapshot: null,
      latestFrame: null,
      frameByStep: {},
      frameByStepReset: true,
      perceptionSig: '',
      lastPerceptionPrev: null,
      lastFrameFp: '',
      observedSig: '',
      tick: 0,
      lastExternalPreemptAt: 0,
      lastObserverAt: 0,
      plannerDone: false,
      plannerHold: false,
      startedAt: Date.now(),
    };
    state.duplex = rt;
    log(
      '全双工',
      `实验性全双工已启用：Planner / Executor / Perception 三个并发角色 + 事件总线 + 状态版本校验 + 有界预规划队列（最多 ${DUPLEX_MAX_AHEAD} 个）+ 抢占重规划`,
      'info'
    );
    setStatus(T('stDuplexStarting'));
    pushBar("running", T("barDuplexStart"));

    const handleFatal = (who, err) => {
      if (duplexStopped(rt, myToken)) return;
      if (err && err.name === 'AbortError') return;
      let msg = err && err.message ? err.message : String(err);
      if (/截图失败|could not create image|screencapture/i.test(msg)) {
        refreshPermissions();
        msg += screenshotErrorHint();
      } else if (!/纯文本模式|视觉模型/.test(msg) && (isImageUnsupportedError(msg) || /support.*image|image.*support|not.*vision|invalid image|multimodal|does not support images/i.test(msg))) {
        msg = T('sdModelNoVision', { model: profile.model || profile.name, msg: msg });
      }
      log('错误', `${who}异常：${msg}`, 'error');
      finish('error', msg);
    };

    try {
      const perceptionPromise = runDuplexPerception(rt, myToken).catch(() => {});
      const plannerPromise = runDuplexPlanner(rt, myToken).catch((err) => handleFatal('全双工规划器', err));
      const executorPromise = runDuplexExecutor(rt, myToken).catch((err) => handleFatal('全双工执行器', err));
      await Promise.allSettled([plannerPromise, executorPromise]);
      if (!rt.stopped && !duplexStopped(rt, myToken)) {
        // 理论上 Planner 处理 maxSteps 后会收尾；兜底停止
        stopDuplexRuntime();
      }
      await Promise.race([
        perceptionPromise.catch(() => {}),
        sleep(500),
      ]);
    } catch (err) {
      handleFatal('全双工', err);
    }
  }

  async function loop() {
    const myToken = state.token;
    const profile = state.profile;
    let transientRetry = 0;
    const TRANSIENT_MAX = 3;
    try {
      // P0：先最小化主窗口再截首帧，避免“截图→最小化→再截图”的重复全屏截图
      if (!state.firstShotDone && !state.macroReplay) {
        const d0 = desktop();
        if (d0 && typeof d0.skydive.minimizeMain === 'function') {
          try { d0.skydive.minimizeMain(); } catch (_) {}
          await sleep(260);
        }
        state.firstShotDone = true;
      }

      for (let step = 1; step <= state.maxSteps; step++) {
        if (state.stopped || myToken !== state.token) return;
        await waitWhilePaused();
        if (state.stopped || myToken !== state.token) return;

        state.step = step;
        const wantOcr = optChecked('sdOcrChk', true) && state.shotMode !== 'text';
        const wantAx = optChecked('sdAxChk', true);
        const shotMode = state.shotMode || 'auto';
        const e = els();

        // 1) 先做不截图的感知：控件树 + 浏览器 DOM + 主屏尺寸
        setStatus(T('barStepControl', { step }));
        pushBar("running", T("barStepControl", { step }));
        let perception = { ocr: null, ax: null, browser: null, screen: null };
        const tPer0 = Date.now();
        try {
          perception = await postJson('/api/perception', { withAx: true, withBrowser: true, withScreen: true, withOcr: false });
        } catch (_) {
          perception = { ocr: null, ax: null, browser: null, screen: null };
        }
        state.stats.ax = (state.stats.ax || 0) + 1;
        state.stats.perceptionMs = (state.stats.perceptionMs || 0) + (Date.now() - tPer0);
        recordPerf('observe', Date.now() - tPer0);
        notePerceptionSignals(perception);
        if (state.stopped || myToken !== state.token) return;

        const screenInfo =
          perception && perception.screen && perception.screen.w
            ? perception.screen
            : perception && perception.ax && perception.ax.screen && perception.ax.screen.w
            ? perception.ax.screen
            : null;
        if (screenInfo && screenInfo.w) {
          state.screenW = Number(screenInfo.w);
          state.screenH = Number(screenInfo.h);
        }

        // 感知阶段就发现工作台自己站在前台（面板被拉起 / 对话框 / 系统激活）：先把它收回去，再截图与点击
        if (perception && perception.ax && /astra|工作台/i.test(String(perception.ax.app || '')) && !state.macroReplay) {
          await guardFront('感知到工作台在前台');
          if (state.stopped || myToken !== state.token) return;
        }
        const axCount = perception.ax && Array.isArray(perception.ax.elements) ? perception.ax.elements.length : 0;
        const domCount = perception.browser && Array.isArray(perception.browser.elements) ? perception.browser.elements.length : 0;
        const usableText = (wantAx && axCount >= 2) || domCount >= 2;

        // 2) 按截图策略决定是否截图：自动按需 / 视觉每步 / 文本不截图
        let needShot = false;
        if (shotMode === 'vision') needShot = true;
        else if (shotMode === 'text') needShot = false;
        else needShot = !usableText || Boolean(state.needVisualNext);

        let img = null;
        let imgW = screenInfo ? Number(screenInfo.w) || 0 : 0;
        let imgH = screenInfo ? Number(screenInfo.h) || 0 : 0;
        let shotResult = '';
        let shotFile = '';
        let region = null;

        if (needShot) {
          setStatus(T('barStepShot', { step }));
          pushBar("running", T("barStepShot", { step }));
          const tShot = Date.now();
          let shot = null;
          const wf = takeFreshFrame(2500);
          if (wf && wf.img && wf.w) {
            // v0.6.0：模型思考期间刚抓到的变化帧仍然新鲜，直接复用，省一次截屏往返
            region = wf.region || null;
            shot = { images: [wf.img], result: `截图：${wf.w}x${wf.h} 像素（复用思考期间的变化帧）` };
            state.stats.frameReuse = (state.stats.frameReuse || 0) + 1;
            log(`#${step}`, '复用思考期间捕获的变化帧（本次未重新截屏）', 'info');
          } else {
            region = await resolveShareRegion(perception, screenInfo);
            if (state.privateMode && !region) {
              throw new Error(T('sdPrivateNoFront'));
            }
            const shotArgs = region ? { x: region.x, y: region.y, width: region.w, height: region.h } : {};
            shot = await callTool('screenshot', shotArgs);
            if ((!shot || shot.error) && region && !state.privateMode) {
              log(`#${step}`, '活动窗口截图失败，改用整屏截图：' + ((shot && shot.error) || '未知错误'), 'warn');
              region = null;
              shot = await callTool('screenshot', {});
            }
            state.stats.screenshots += 1;
          }
          if (state.stopped || myToken !== state.token) return;
          if (!shot || shot.error) throw new Error(T('sdShotFail', { err: (shot && shot.error) || T('unknownError') }));
          img = shot.images && shot.images[0];
          if (!img || !img.data) throw new Error(T('sdShotNoData'));
          shotResult = String(shot.result || '');
          const dims = shotResult.match(/(\d+)\s*x\s*(\d+)\s*像素/);
          imgW = dims ? Number(dims[1]) : 0;
          imgH = dims ? Number(dims[2]) : 0;
          if (!imgW || !imgH) throw new Error(T('sdShotNoSize'));
          state.screenW = state.screenW || imgW;
          state.screenH = state.screenH || imgH;
          state.captureOffset = region ? { x: region.x, y: region.y } : { x: 0, y: 0 };
          state.needVisualNext = false;
          state.lastHadImage = true;
          state.stats.shotMs = (state.stats.shotMs || 0) + (Date.now() - tShot);

          if (e && e.preview) {
            e.preview.src = `data:${img.mime || 'image/jpeg'};base64,${img.data}`;
            e.preview.classList.remove('hidden');
            if (e.previewEmpty) e.previewEmpty.classList.add('hidden');
            if (e.previewBadge) {
              e.previewBadge.classList.remove('hidden');
              e.previewBadge.textContent = (state.shareTarget && state.shareTarget.kind === 'window') ? T('liveWin') : (state.shareTarget && state.shareTarget.kind === 'display') ? T('liveDisp') : region ? T('liveRegion') : 'LIVE';
            }
          }

          const fp = String(img.data.length) + ':' + img.data.slice(0, 160) + ':' + img.data.slice(-160);
          const sameFrame =
            step > 1 &&
            state.lastShotFp === fp &&
            state.lastFrameMeta &&
            state.lastFrameMeta.w === imgW &&
            state.lastFrameMeta.h === imgH &&
            state.lastFrameMeta.offset &&
            state.lastFrameMeta.offset.x === state.captureOffset.x &&
            state.lastFrameMeta.offset.y === state.captureOffset.y;
          if (step > 1 && state.lastShotFp) {
            if (fp === state.lastShotFp) {
              const lastH = state.history[state.history.length - 1] || '';
              if (!/动作后截图对比/.test(lastH)) {
                state.history.push('⚠️ 动作后截图对比：屏幕画面与上一步完全相同，上一步操作可能没有生效，下一步请换一种方法，不要重复同样的动作；确实做不到就输出 done。');
                log(`#${step}`, '动作后截图对比：屏幕没有变化，已提醒模型换方法', 'warn');
              }
            } else {
              state.history.push('动作后截图对比：屏幕已发生变化 ✓');
            }
          }
          state.lastShotFp = fp;

          // P0：缓存与变化检测——画面和区域都没变时复用上一步 OCR 结果
          if (wantOcr) {
            const fm = shotResult.match(/截图文件：([^\n]+)/);
            shotFile = fm ? fm[1].trim() : '';
          }
          if (wantOcr && shotFile) {
            const cachedOcr =
              sameFrame && state.lastFrameOcr && state.lastFrameOcr.fp === fp && state.lastFrameOcr.w === imgW && state.lastFrameOcr.h === imgH
                ? state.lastFrameOcr.ocr
                : null;
            if (cachedOcr) {
              perception.ocr = cachedOcr;
              state.stats.reused += 1;
              log(`#${step}`, '画面与上一步一致，复用缓存的 OCR 文字坐标（未重复识别）', 'info');
            } else {
              const tOcr = Date.now();
              try {
                const o = await postJson('/api/perception', { file: shotFile, withOcr: true });
                perception.ocr = o && o.ocr ? o.ocr : null;
              } catch (_) {
                perception.ocr = null;
              }
              state.stats.ocr = (state.stats.ocr || 0) + 1;
              state.stats.perceptionMs = (state.stats.perceptionMs || 0) + (Date.now() - tOcr);
              state.lastFrameOcr = { fp, w: imgW, h: imgH, ocr: perception.ocr };
            }
          }
          state.lastFrameMeta = { w: imgW, h: imgH, offset: { x: state.captureOffset.x, y: state.captureOffset.y }, fp };
        } else {
          // 不截图：仅用控件树/DOM 文字感知
          state.captureOffset = { x: 0, y: 0 };
          state.lastHadImage = false;
          state.needVisualNext = false;
          state.stats.textSteps += 1;
          if (!imgW || !imgH) {
            imgW = 1728;
            imgH = 1117;
          }
          if (e && e.preview) {
            e.preview.classList.add('hidden');
            if (e.previewEmpty) {
              e.previewEmpty.classList.remove('hidden');
              e.previewEmpty.textContent =
                shotMode === 'text' ? T('shotModeTextHint2') : T('shotModeEnoughHint2');
            }
            if (e.previewBadge) {
              e.previewBadge.classList.remove('hidden');
              e.previewBadge.textContent = T('badgeNoShot');
            }
          }
        }

        if (state.stopped || myToken !== state.token) return;

        // v0.6.0：私有模式过滤密码框等敏感控件
        if (state.privateMode && perception.ax && Array.isArray(perception.ax.elements)) {
          const before = perception.ax.elements.length;
          perception.ax.elements = perception.ax.elements.filter(
            (el) => !/secure|password|密码/i.test(String(el.role || '') + ' ' + String(el.subrole || '') + ' ' + String(el.desc || ''))
          );
          const removed = before - perception.ax.elements.length;
          if (removed > 0) log(`#${step}`, `私有模式已屏蔽 ${removed} 个密码类控件`, 'info');
        }
        // 若用户关闭了「控件树」，不把仅用于取窗口边框的 AX 元素喂给模型
        if (!wantAx && perception.ax) {
          perception.ax = Object.assign({}, perception.ax, { elements: [] });
        }
        state.lastOcr = perception && perception.ocr && Array.isArray(perception.ocr.boxes) ? perception.ocr.boxes : [];
        state.lastAx = perception && perception.ax ? perception.ax : null;
        state.lastDom = perception && perception.browser && Array.isArray(perception.browser.elements) ? perception.browser.elements : [];
        state.stepW = imgW;
        state.stepH = imgH;
        renderStats();

        setStatus(T('barStepThink', { step }));
        pushBar("running", T("barStepThink", { step }));

        const prompt = buildPrompt(state.goal, imgW, imgH, state.history, state.interjections, perception);
        state.interjections = [];
        const hasImage = Boolean(state.lastHadImage && img && img.data);
        const makeBody = (withImage) => {
          const msg = { role: 'user', content: prompt };
          if (withImage && img) msg.images = [{ mime: img.mime || 'image/jpeg', data: img.data }];
          return { provider: profile, system: skydiveSystem(), messages: [msg], tools: [] };
        };

        // v0.6.0 · P0：逐行流式执行 —— 模型每写出一行完整动作就立刻执行，不等整段生成完
        state.controller = new AbortController();
        const signal = state.controller.signal;
        const tModel = Date.now();

        const runStream = (withImage) => {
          const live = createLiveStream();
          live.p = callModelStream(makeBody(!state.textOnly && withImage), signal, (partialText) => {
            if (state.stopped || myToken !== state.token) return '';
            live.feed(partialText);
            feedStreamSayTts(partialText);
            // 与 Freefall 一致：首个动作一到就返回，不再等整段；其余动作边收边执行
            setStatus(T('stStepThinkN', { step, n: live.actions.length }));
            return '';
          })
            .then((r) => {
              if (!live.raw) live.raw = String((r && r.text) || '');
            })
            .catch((e) => {
              live.error = e;
            })
            .finally(() => {
              live.ended = true;
              endStreamSayTts();
              live.wake();
            });
          return live;
        };

        // 变化帧：模型开始规划就挂上帧监听（只保留变化画面，下一步可直接复用）
        startFrameWatch(step, perception, screenInfo);

        let cur = runStream(Boolean(hasImage));
        await waitForAction(cur, 0);
        if (state.stopped || myToken !== state.token) return;

        if (!cur.actions.length) {
          const emsg = cur.error && cur.error.message ? cur.error.message : cur.error ? String(cur.error) : '';
          if (!state.textOnly && hasImage && emsg && isImageUnsupportedError(emsg)) {
            const hasPerception =
              (state.lastOcr && state.lastOcr.length > 0) ||
              (state.lastDom && state.lastDom.length > 0) ||
              Boolean(state.lastAx && Array.isArray(state.lastAx.elements) && state.lastAx.elements.length);
            if (!hasPerception) {
              throw new Error(
                T('sdNoVisionNoPerception', { model: profile.model || profile.name, err: emsg })
              );
            }
            state.textOnly = true;
            state.autoTextOnly = true;
            rememberTextOnly(profile);
            log(
              `#${step}`,
              `当前模型「${profile.model || profile.name}」不接受图片输入，已自动切换为纯文本模式（OCR 文字 + 控件树 + DOM 坐标）；建议换用视觉模型（如智谱 glm-4v-flash、qwen3-vl:8b）`,
              'warn'
            );
            setStatus(T('stStepNoVision', { step }), 'warn');
            state.controller = new AbortController();
            cur = runStream(false);
            await waitForAction(cur, 0);
            if (state.stopped || myToken !== state.token) return;
          } else if (cur.error) {
            if (isTransientModelError(emsg) && transientRetry < TRANSIENT_MAX) {
              transientRetry += 1;
              log(`#${step}`, `模型暂时不可用（${String(emsg).slice(0, 60)}），${transientRetry}/${TRANSIENT_MAX} 后重试`, 'warn');
              await sleep(1500 * transientRetry);
              step--; // 本轮限流不计入步数，回到本轮重新规划
              continue;
            }
            throw cur.error;
          }
        }

      state.stats.modelMs = (state.stats.modelMs || 0) + (Date.now() - tModel); recordPerf('plan', Date.now() - tModel);
      transientRetry = 0;
      if (!state.firstAiRecorded && state.taskStartAt) { state.firstAiRecorded = true; recordPerf('firstai', Date.now() - state.taskStartAt); }
        renderStats();

        const rawTrim = String(cur.raw || '').trim();
        if (!cur.actions.length) {
          state.controller = null;
          state.history.push(`${step}. 模型输出无法解析为 JSON：${rawTrim.slice(0, 120).replace(/\s+/g, ' ')}`);
          log(`#${step}`, '模型输出不是合法动作 JSON，下一步重试：' + rawTrim.slice(0, 100).replace(/\s+/g, ' '), 'warn');
          continue;
        }
        // 模型思考期间用户刚插话：放弃这次动作，立刻按新指令重新思考
        if (state.interjections.length) {
          try { state.controller.abort(); } catch (_) {}
          state.controller = null;
          log(`#${step}`, '收到用户插话，放弃本次动作并重新规划', 'interject');
          continue;
        }

        // 防止模型卡死循环：连续返回同样的动作
        const sigOf = (list) => list.map((a) => JSON.stringify(a)).join('|');
        const sig = sigOf(cur.actions.slice(0, 3));
        if (sig && sig === state.lastSig) state.sameSigCount += 1;
        else {
          state.lastSig = sig;
          state.sameSigCount = 1;
        }
        if (state.sameSigCount >= 4) {
          log(`#${step}`, `连续 ${state.sameSigCount} 步重复完全相同的操作，可能没有生效，已自动停止`, 'warn');
          try { state.controller.abort(); } catch (_) {}
          state.controller = null;
          finish('done', T('sdFinishRepeat', { n: state.sameSigCount, last: describeAction(cur.actions[0], imgW, imgH, state.lastOcr) }));
          return;
        }
        if (state.sameSigCount === 2) {
          state.history.push('⚠️ 刚才连续两步是完全相同的动作；如果屏幕没有变化，下一步必须换方法，不要重复。');
        }
        // 卡住时让决策模型判断是“已完成后台”还是“该换方法”
        if (state.sameSigCount === 3 && state.deciderEnabled && state.deciderProfile && state.decideCount < 2) {
          const verd = await askDecider('主模型连续输出完全相同的动作，界面可能没有反应。请判断用户目标现在是否已经完成？');
          if (state.stopped || myToken !== state.token) return;
          if (verd && verd.done) {
            try { state.controller.abort(); } catch (_) {}
            state.controller = null;
            log(`#${step}`, '决策模型判断任务其实已经完成，提前收尾', 'info');
            finish('done', T('sdFinishVerified'));
            return;
          }
          state.decideCount += 1;
          planReplanHint();
        }

        const frame = { step, desc: '', ok: true, ms: 0, at: Date.now(), image: img ? img.data : '' };
        state.runFrames.push(frame);
        if (state.runFrames.length > 30) state.runFrames.shift();

        // 逐行消费动作队列：写出一行执行一行
        for (let i = 0; ; i++) {
          const hasAction = await waitForAction(cur, i);
          if (!hasAction) break;
          if (state.stopped || myToken !== state.token) return;
          await waitWhilePaused();
          if (state.stopped || myToken !== state.token) return;

          const actions = cur.actions;
          const batchTotal = actions.length;
          const say = cur.say;
          const action = actions[i];
          if (!action) continue;
          // 模型请求查看屏幕（按需截图）
          if (action.action === 'see') {
            if (state.shotMode === 'text') {
              state.seeCount = (state.seeCount || 0) + 1;
              log(`#${step}`, '当前是「文本感知（不截图）」模式，忽略模型的查看屏幕请求；请依据控件树/DOM 继续', 'warn');
              state.history.push(`${step}. 当前为文本感知模式，不截图；请依据控件树/DOM 继续，信息不足就直接输出 done 说明原因。`);
              if (state.seeCount >= 2) {
                finish('error', T('sdTextOnlyNeedShot'));
                return;
              }
            } else if (state.lastHadImage) {
              log(`#${step}`, '模型请求查看屏幕，但本步已经提供了截图，已忽略该请求', 'warn');
              state.history.push(`${step}. 已提供截图，忽略重复的 see 请求`);
            } else {
              state.needVisualNext = true;
              state.history.push(`${step}. 请求查看当前屏幕截图（下一步按需提供）`);
              log(`#${step}`, '模型请求查看屏幕截图，下一步将按需截图', 'info');
              setStatus(T('stStepNeedShot', { step }));
            }
            break;
          }
          if (action.action === 'say') {
            const msgSay = String(action.say || action.text || action.summary || say || '').trim();
            if (msgSay) {
              log(`#${step}`, msgSay, 'ok');
              state.history.push(`${step}. 回答：${msgSay}`);
            }
            // 逐行模式下 say 可能只是进度说明：给后面还没写完的动作一点时间
            if (!cur.ended) {
              await sleep(700);
              if (state.stopped || myToken !== state.token) return;
              if (cur.actions.length > i + 1) continue;
            }
            if (i === cur.actions.length - 1) {
              frame.desc = frame.desc || `回答：${msgSay.slice(0, 40)}`;
              finish('done', msgSay || say || T('sdFallbackOk'));
              return;
            }
            continue;
          }
          if (action.action === 'done') {
            const summary = String(action.summary || action.say || say || '任务已完成').slice(0, 500);
            // v0.6.0 · P0：决策模型复核完成度，避免主模型“自说自话”地宣布完成
            if (state.deciderEnabled && state.deciderProfile && state.decideCount < 2 && step >= 2) {
              setStatus(T('stStepDecide', { step }));
              const verd = await askDecider('主模型认为任务已经完成，请复核界面上是否真的达成用户目标。');
              if (state.stopped || myToken !== state.token) return;
              if (verd && verd.done === false && verd.hint) {
                state.decideCount += 1;
                log(`#${step}`, `决策模型复核：还没完成（${verd.hint}），继续执行`, 'warn');
                state.history.push(`${step}. 决策模型复核：任务尚未完成 —— ${verd.hint}`);
                setStatus(T('stDeciderBehind', { hint: verd.hint }), 'warn');
                break;
              }
              if (verd) log(`#${step}`, '决策模型复核：确认已完成', 'info');
            }
            frame.desc = frame.desc ? frame.desc + ' → 完成' : '完成';
            finish('done', summary);
            return;
          }
          // P1：模型主动提问，等用户语音/输入回答后继续
          if (action.action === 'ask') {
            const q = String(action.question || action.text || action.say || '需要你确认一下').trim();
            frame.desc = frame.desc ? frame.desc + ' → 提问' : '向用户提问';
            const ans = await askUser(q, action.options);
            if (state.stopped || myToken !== state.token) return;
            if (ans) {
              log(`#${step}`, `用户回答：${ans}`, 'ok');
              state.history.push(`${step}. 提问：${q.slice(0, 80)} → 用户回答：${ans}`);
              setStatus(T('stAnswer', { ans }));
              pushBar("running", T("barAnswer", { a: ans.slice(0, 34) }));
            } else {
              state.history.push(`${step}. 提问：${q.slice(0, 80)} → 用户没有回答（已跳过）`);
            }
            break; // 让下一步模型带着回答重新规划
          }

          const coordError = coordinateActionError(action, imgW, imgH);
          if (coordError) {
            const blockedDesc = `${String(action.action || '动作')}：${coordError}`;
            log(`#${step}`, `${blockedDesc}，已取消且不会进入风险审批`, 'error');
            state.history.push(`${step}. ${blockedDesc}（未执行）`);
            frame.ok = false;
            frame.desc = frame.desc ? `${frame.desc} → ${blockedDesc}` : blockedDesc;
            state.needVisualNext = true;
            state.macroInvalid = true;
            notePlanItemFail(coordError, 'coord');
            break;
          }

          const batchTag = batchTotal > 1 ? `批处理 ${i + 1}/${batchTotal} · ` : '';
          let desc = describeAction(action, imgW, imgH, state.lastOcr);
          const subSay = i === 0 ? say : '';
          frame.desc = frame.desc ? frame.desc + ' → ' + desc : desc;

          // P0：坐标复核 + 吸附
          const ver = verifyClickTarget(action, imgW, imgH, desc);
          if (ver.error) {
            log(`#${step}`, ver.error, 'error');
            state.history.push(`${step}. ${desc} → 失败：${ver.error}`);
            frame.ok = false;
            frame.desc = frame.desc + '（复核冲突已取消）';
            state.needVisualNext = true;
            state.macroInvalid = true;
            notePlanItemFail(ver.error, 'ver');
            break;
          }
          if (ver.action) action.x = ver.action.x !== undefined ? ver.action.x : action.x;
          if (ver.action) action.y = ver.action.y !== undefined ? ver.action.y : action.y;
          if (ver.changed && ver.note) {
            log(`#${step}`, ver.note, 'info');
            desc = describeAction(action, imgW, imgH, state.lastOcr);
          } else if (ver.note) {
            log(`#${step}`, ver.note, 'info');
          }

          // P1：不可逆操作审批（发送 / 删除 / 支付 / 提交等）
          const risk = detectRiskReason(action, desc, subSay || say, imgW, imgH);
          if (risk) {
            pushBar('paused', T('barConfirm', { d: desc.slice(0, 36) }));
            setStatus(T('stRiskPending', { desc, risk }), 'paused');
            log(`#${step}`, `⚠ 不可逆操作审批：${desc}（${risk}）`, 'warn');
            const ok = await confirmRisky(desc, risk);
            if (state.stopped || myToken !== state.token) return;
            if (!ok) {
              log(`#${step}`, '用户取消了这次高风险操作，已跳过并重新规划', 'warn');
              state.history.push(`${step}. ${desc} → 用户取消（高风险操作未执行）`);
              frame.ok = false;
              frame.desc = frame.desc + '（用户取消）';
              state.macroInvalid = true;
              notePlanItemFail('用户取消高风险操作', 'riskCancel');
              setStatus(T('stRiskCancel'), 'paused');
              pushBar("running", T("barCancelled"));
              break;
            }
            log(`#${step}`, '已确认执行高风险操作', 'ok');
            pushBar("running", T("barStep", { step, d: desc }));
          }

          // v0.6.0 · P1：运行模式门控 —— Watch 只观察、预演/讲解只标注，不产生任何真实输入
          const runMode = state.runMode || 'act';
          if (runMode === 'watch' && /^(click|double_click|right_click|click_text|drag|type|key|scroll|open_app)$/.test(String(action.action))) {
            log(`#${step}`, 'Watch 只观察模式禁止执行鼠标/键盘操作，已拦截', 'warn');
            state.history.push(`${step}. [Watch] 已拦截操作：${desc}`);
            finish('done', T('sdWatchNoAction'));
            return;
          }
          if (runMode === 'dry' || runMode === 'guide') {
            const explain = String(subSay || say || action.say || '').trim();
            const label = runMode === 'guide' ? `讲解：${explain || desc}` : `预演：${desc}`;
            pushOverlayForAction(action, imgW, imgH, batchTag + label, '', state.lastOcr);
            state.stats.preview = (state.stats.preview || 0) + 1;
            state.macroInvalid = true;
            log(`#${step}`, `${label}（${runMode === 'guide' ? '讲解模式，等待用户操作' : '预演模式'}，未执行真实操作）`, 'info');
            state.history.push(`${step}${batchTotal > 1 ? '.' + (i + 1) : ''}. [${runMode === 'guide' ? '讲解' : '预演'}] ${desc}${explain ? '：' + explain : ''}（未执行）`);
            frame.desc = frame.desc + (runMode === 'guide' ? '（讲解）' : '（预演）');
            if (runMode === 'guide') {
              await guideWaitForUser(desc, explain);
              if (state.stopped || myToken !== state.token) return;
              break;
            }
            if (explain) speak(explain);
            await sleep(600);
            continue;
          }

          if (/^(click|double_click|right_click|click_text|drag|type|key|scroll)$/.test(String(action.action))) {
            await guardFront(desc);
            if (state.stopped || myToken !== state.token) return;
          }

          macroRecordAction(action);
          pushOverlayForAction(action, imgW, imgH, batchTag + desc, subSay, state.lastOcr);
          setStatus(T('stStepBatch', { step, batch: batchTotal > 1 ? '（' + (i + 1) + '/' + batchTotal + '）' : '', desc, subSay: subSay ? '（' + subSay + '）' : '' }));
          pushBar('running', T('barStepBatch', { step, batch: batchTotal > 1 ? ' · ' + (i + 1) + '/' + batchTotal : '', d: desc }));

          // P2：先预览再执行（可选）
          if (optChecked('sdDryChk', false)) {
            log(`#${step}`, `动作预览（1.2 秒后执行）：${desc}`, 'info');
            await sleep(1200);
            if (state.stopped || myToken !== state.token) return;
          }

          const tAct = Date.now();
          let res;
          try {
            if (desktop() && typeof desktop().skydive.setActing === 'function') desktop().skydive.setActing(true);
            bumpAiInput();
            if (action.action === 'wait') {
              const sw = await smartWait(clamp(Math.round(num(action.ms) || 800), 100, 10000));
              res = { result: sw.result };
            } else {
              res = await executeAction(action, imgW, imgH, state.controller ? state.controller.signal : undefined, state.lastOcr);
            }
          } catch (err) {
            if (state.stopped || myToken !== state.token) return;
            res = { error: err && err.message ? err.message : String(err) };
          }
          frame.ms += Date.now() - tAct;
          if (state.stopped || myToken !== state.token) return;

          const tag = `#${step}${batchTotal > 1 ? '·' + (i + 1) : ''}`;
          if (res && res.error) {
            frame.ok = false;
            state.needVisualNext = true;
            state.macroInvalid = true;
            log(tag, `${desc} → 失败：${res.error}${subSay ? '（' + subSay + '）' : ''}`, 'error');
            state.history.push(`${step}${batchTotal > 1 ? '.' + (i + 1) : ''}. ${desc} → 失败：${res.error}`);
            setStatus(T('stStepFail', { step, err: res.error }));
            notePlanItemFail(res.error, 'exec');
            break; // 批处理中某步失败：停止本批剩余动作，下一步重新观察屏幕
          } else {
            let rtext = res && res.result ? String(res.result) : '成功';
            let typedOk = true;
            if (action.action === 'type') {
              const v = await verifyTypedByAx(action.text);
              if (v.note) {
                rtext += '（' + v.note + '）';
                log(tag, v.note, v.ok ? 'info' : 'warn');
                typedOk = Boolean(v.ok);
                if (!v.ok) state.needVisualNext = true;
              }
            }
            if (typedOk) notePlanItemOk();
            else notePlanItemFail('输入校验未通过', 'typeVerify');
            if (action.action === 'open_app') {
              await sleep(450);
            }
            log(tag, `${desc} → ${rtext}${subSay ? '（' + subSay + '）' : ''}`, 'ok');
            state.history.push(`${step}${batchTotal > 1 ? '.' + (i + 1) : ''}. ${desc} → ${rtext}`);
          }
          if (state.interjections.length) {
            log(`#${step}`, '收到用户插话，本批剩余动作取消，下一步优先按插话执行', 'interject');
            break;
          }
          await sleep(60);
        }
        // 队列消费完毕（或中途失败/插话）：立刻终止还没写完的生成，省 token 也省等待
        try {
          if (state.controller && !cur.ended) state.controller.abort();
        } catch (_) {}
        state.controller = null;
        renderStats();
        await sleep(100);
      }
      if (state.stopped || myToken !== state.token) return;
      finish('done', T('sdFinishMaxSteps', { n: state.maxSteps }));
    } catch (err) {
      if (state.stopped || myToken !== state.token) return;
      let msg = err && err.name === 'AbortError' ? T('sdAborted') : err && err.message ? err.message : String(err);
      if (/截图失败|could not create image|screencapture/i.test(msg)) {
        refreshPermissions();
        msg += screenshotErrorHint();
      } else if (!/纯文本模式|视觉模型/.test(msg) && (isImageUnsupportedError(msg) || /support.*image|image.*support|not.*vision|invalid image|multimodal|does not support images/i.test(msg))) {
        msg = T('sdModelNoVision', { model: profile.model || profile.name, msg: msg });
      }
      finish('error', msg);
    }
  }

  async function startSkydive(opts) {
    if (state.running) return;
    const voiceText = opts && typeof opts === 'object' && typeof opts.voiceText === 'string' ? opts.voiceText.trim() : '';
    const d = desktop();
    if (!d) {
      toast(T('toastDesktopOnly'));
      return;
    }
    if (window.AstraApp && window.AstraApp.tagConversation) window.AstraApp.tagConversation('desktop');
    let profile = activeProfile();
    if (!profile) {
      toast(T('toastNeedModel'));
      return;
    }
    const shotMode = els().shotMode ? els().shotMode.value : 'auto';
    const requestedGoal = els().goal.value.trim();
    if (window.AstraModelRouter) {
      const task = window.AstraModelRouter.taskFromText(requestedGoal, { vision: shotMode !== 'text' && profile && profile.vision !== false, tools: true, lowCost: true });
      const chosen = window.AstraModelRouter.select(typeof allProfiles === 'function' ? allProfiles() : [profile], task, profile);
      if (chosen && chosen.p && chosen.p.id !== (profile && profile.id) && chosen.score > 0) {
        const currentCaps = window.AstraModelRouter.capabilities(profile || {});
        if ((task.vision && !currentCaps.vision) || !currentCaps.tools || task.longContext) {
          profile = chosen.p;
          toast(T('toastSwitchedModel', { name: profile.name, model: profile.model }));
        }
      }
    }
    if (d && d.skydive && typeof d.skydive.barPref === 'function') {
      try { d.skydive.barPref(barEnabled()); } catch (_) {}
    }
    const wantOcrOpt = optChecked('sdOcrChk', true) && shotMode !== 'text';
    const wantAxOpt = optChecked('sdAxChk', true);
    if (shotMode === 'text' && !wantAxOpt) {
      toast(T('toastTextNeedsAx'));
      return;
    }
    const textOnlyMode = profile.vision === false;
    if (textOnlyMode && shotMode !== 'text' && !(wantOcrOpt || wantAxOpt)) {
      toast(T('toastVisionOff'));
      return;
    }
    const needScreen = shotMode !== 'text' && !(textOnlyMode && !wantOcrOpt);
    const local = /^https?:\/\/(localhost|127\.0\.0\.1)/i.test(profile.baseUrl || '');
    if (!profile.apiKey && !local) {
      toast(T('toastNoApiKey'));
      return;
    }
    const goal = requestedGoal;
    if (!goal) {
      toast(T('toastNoGoal'));
      els().goal.focus();
      return;
    }
    const maxSteps = clamp(Math.round(Number(els().maxSteps.value) || 30), 1, 100);

    let perm = await refreshPermissions();
    if (needScreen && perm && perm.platform === 'darwin' && perm.screen === 'not-determined' && typeof d.skydive.requestScreenPermission === 'function') {
      try {
        await d.skydive.requestScreenPermission();
      } catch (_) {
        /* ignore */
      }
      await sleep(350);
      perm = await refreshPermissions();
    }
    if (!permissionsReady(perm, { needScreen })) {
      const warn = needScreen
        ? T('stPermWarnScreen')
        : T('stPermWarnAx');
      setStatus(warn, 'warn');
      toast(needScreen ? T('toastPermScreen') : T('toastPermAx'));
      if (voiceText) {
        openModal(T('modalVoiceNeedPerm', { text: voiceText, warn }));
        speak(needScreen ? T('voicePermScreen') : T('voicePermAx'));
      }
      if (els().perm) els().perm.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      return;
    }

    if (state.duplex) stopDuplexRuntime();
    state.duplex = null;
    state.token += 1;
    state.running = true;
    state.paused = false;
    state.stopped = false;
    state.goal = goal;
    state.maxSteps = maxSteps;
    state.profile = profile;
    state.step = 0;
    state.history = [];
    state.interjections = [];
    state.controller = null;
    state.lastDone = false;
    state.lastOcr = [];
    state.lastAx = null;
    state.lastSig = '';
    state.sameSigCount = 0;
    state.lastShotFp = '';
    state.lastFrameMeta = null;
    state.lastFrameOcr = null;
    state.captureOffset = { x: 0, y: 0 };
    state.screenW = 0;
    state.screenH = 0;
    state.shotMode = shotMode;
    state.needVisualNext = false;
    state.firstShotDone = false;
    state.lastHadImage = false;
    state.stepW = 0;
    state.stepH = 0;
    state.macroActions = [];
    state.macroInvalid = false;
    state.macroReplay = false;
    state.macroSavedThisRun = false;
    state.fastPathUsed = false;
    state.seeCount = 0;
    state.lastDom = [];
    state.runId = 'run-' + Date.now();
    state.sharedContextHint = window.AstraTaskContext ? window.AstraTaskContext.hint() : '';
    state.sharedTask = window.AstraTaskContext ? window.AstraTaskContext.begin({ goal, mode: 'skydive' }) : null;
    state.runStart = Date.now();
    state.taskStartAt = Date.now();
    state.firstAiRecorded = false;
    state.runFrames = [];
    state.frameRing = [];
    state.plan = [];
    renderPlan();
    state.voiceSnapshot = null;
    state.ttsSayFed = '';
    state.ttsSayActive = false;
    state.ttsLastStreamed = '';
    state.ttsLastStreamedAt = 0;
    state.pendingPopup = null;
    state.lastPopupSig = '';
    state.workflowHintShown = false;
    state.askResolver = null;
    state.pendingVerify = null;
    state.fastPathUsed = false;
    state.textOnly = textOnlyMode;
    state.autoTextOnly = false;
    // v0.6.0：Freefall 借鉴的四组能力开关
    const rmEl = $('sdRunMode');
    state.runMode = rmEl && ['act', 'background', 'watch', 'dry', 'guide'].includes(rmEl.value) ? rmEl.value : 'act';
    state.guideSwitch = false;
    const allowedRaw = $('sdAllowedApps') ? String($('sdAllowedApps').value || '') : '';
    state.allowedApps = allowedRaw.split(/[,，、;；]/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    const maxMin = $('sdMaxMinutes') ? Math.max(1, Math.min(120, Number($('sdMaxMinutes').value) || 10)) : 10;
    state.deadlineAt = Date.now() + maxMin * 60000;
    if (state.maxDurationTimer) clearTimeout(state.maxDurationTimer);
    state.maxDurationTimer = setTimeout(() => {
      if (state.running) stopSkydive(`超过最长运行时间（${maxMin} 分钟），已自动停止`);
    }, maxMin * 60000);
    state.lineMode = optChecked('sdLineChk', true);
    state.fullDuplex = optChecked('sdFullDuplexChk', true);
    state.frameWatch = optChecked('sdFrameChk', true);
    state.privateMode = optChecked('sdPrivateChk', false);
    state.calmGuardMs = optChecked('sdCalmChk', false) ? 300 : 0;
    // 外部注入输入默认不触发接管/急停（Opt-in）；Calm 守卫默认关闭，仅勾选时生效。
    try {
      const d = desktop();
      if (d && d.skydive && typeof d.skydive.externalInputPolicy === 'function') d.skydive.externalInputPolicy(false);
    } catch (_) {}
    state.deciderEnabled = optChecked('sdDecideChk', true);
    state.deciderProfile = state.deciderEnabled ? resolveDeciderProfile() : null;
    state.shareWindowLost = false;
    state.decideCount = 0;
    state.planDecideCount = 0;
    state.lastActionOk = null;
    state.watch = { timer: null, last: null, seq: 0 };
    stopFrameWatch();
    resetStats();
    stopSpeak();

    $('sdLog').innerHTML = '';
    $('sdPreview').classList.add('hidden');
    $('sdPreviewEmpty').classList.remove('hidden');
    $('sdPreviewEmpty').textContent = T('previewStarting');
    $('sdPreviewBadge').classList.add('hidden');
    $('sdPreviewBadge').textContent = 'LIVE';
    updateControls();
    setStatus(T('stStarting'));
    if (voiceText) log('语音', '语音指令：' + voiceText, 'info');
    log('开始', `任务目标：${goal}（最多 ${maxSteps} 步，模型：${profile.name} · ${profile.model}）`, 'info');
    const feat = [];
    if (optChecked('sdOcrChk', true)) feat.push('OCR 定位');
    if (optChecked('sdAxChk', true)) feat.push('控件树');
    if (state.lineMode) feat.push('逐行流式执行');
    else feat.push('批处理');
    if (state.fullDuplex) feat.push('实验性全双工（Planner / Executor / Perception 并发 + 事件抢占 + 版本校验）');
    feat.push('流式动作');
    feat.push('本地快速通道/宏');
    feat.push('坐标复核');
    feat.push('高风险审批');
    feat.push(
      shotMode === 'text'
        ? '文本感知模式（不截图）'
        : shotMode === 'vision'
        ? '视觉模式（每步截图）'
        : '自动按需截图（控件树/DOM 优先，窗口截图）'
    );
    if (optChecked('sdSpeakChk', true)) feat.push('语音播报');
    if (optChecked('sdDryChk', false)) feat.push('先预览再执行');
    if (state.runMode === 'background') feat.push('后台静默操作（不动指针）');
    if (state.runMode === 'watch') feat.push('Watch 只观察问答（禁止键鼠输入）');
    if (state.runMode === 'dry') feat.push('预演模式（不真实执行）');
    if (state.runMode === 'guide') feat.push('Guide 边教边做（标注→等用户操作→继续，可一句“剩下的你来做”切 Act）');
    if (state.allowedApps.length) feat.push('授权应用：' + state.allowedApps.join('/'));
    feat.push(`会话最长 ${maxMin} 分钟`);
    if (state.frameWatch) feat.push('变化帧感知');
    if (state.privateMode) feat.push('私有模式（只截前台窗口）');
    if (state.shareTarget && state.shareTarget.kind !== 'auto') feat.push(shareStatusText());
    if (state.deciderProfile && state.deciderEnabled) feat.push('决策模型复核：' + (state.deciderProfile.name || state.deciderProfile.model || '同主模型'));
    if (textOnlyMode || shotMode === 'text') feat.push('纯文本模型模式（不发送截图）');
    log('模式', '已启用：' + feat.join(' + '), 'info');
    iconState('running', goal.slice(0, 60));
    // 语音指令触发的任务不再播报「Skydive 开始」，安静执行后只播报结果
    if (!voiceText) speak(T('speakSkydiveStart'));

    try {
      if (/(?:分析|总结|介绍|看看).{0,12}(?:项目|目录|仓库|代码库)/.test(goal) && !/(?:点击|屏幕|窗口|界面|鼠标)/.test(goal)) {
        const pathMatch = goal.match(/(?:^|\s)(\/[^\s，。；]+|[A-Za-z]:\\[^\s，。；]+)/);
        const r = await callTool('project_analyze', { path: pathMatch ? pathMatch[1] : workspace(), format: 'markdown', maxFiles: 900 });
        if (r.error) finish('error', T('sdProjectAnalyzeFail', { err: r.error }));
        else { log('项目分析', String(r.result || '').slice(0, 8000), 'ok'); finish('done', String(r.result || T('sdProjectAnalyzeDone')).slice(0, 6000)); }
        return;
      }
      const keys = await d.skydive.setActive(true);
      if (keys && keys.pttMode) state.pttMode = keys.pttMode === 'toggle' ? 'toggle' : 'hold';
      if (!keys || !keys.stop) {
        log('提示', '全局急停快捷键注册失败（可能被其他软件占用），请用悬浮控制条上的停止按钮', 'warn');
      }
      if (keys && keys.pttMode === 'toggle') log('语音', '原生按住说话监听不可用，已回退为点按式 PTT', 'warn');
      if (barEnabled()) await d.skydive.barShow({ status: 'running', text: T('barPreparing'), paused: false });
      await sleep(250);
      if (typeof d.skydive.setActing === 'function') d.skydive.setActing(true);
      // 先最小化主窗口，避免宏/快速输入/首屏截图作用在 Astra 自己的窗口上
      try {
        if (typeof d.skydive.minimizeMain === 'function') d.skydive.minimizeMain();
        await sleep(260);
      } catch (_) {}
      state.firstShotDone = true;
      // 记住启动前用户正在用的应用：之后工作台若被系统激活/对话框拉到前台，就把这个应用重新拉回来
      await guardFront('任务开始');
      // P0：先尝试确定性快速通道（技能注册表/打开应用/纯输入），命中即收尾，不调模型
      try {
        const fast = await runFastPath(goal);
        if (state.stopped || !state.running) return;
        if (fast && fast.done) {
          finish('done', fast.summary || T('sdFallbackDone'));
          return;
        }
      } catch (err) {
        log('快速通道', '快速通道异常，继续交给模型：' + (err && err.message ? err.message : String(err)), 'warn');
      }
      // P2：快速通道未覆盖，再试已保存的固定流程宏（完全不调用模型、不截图）
      try {
        const mac = await runMacro(goal);
        if (state.stopped || !state.running) return;
        if (mac && mac.done) {
          finish('done', mac.summary || T('sdFallbackDone'));
          return;
        }
        if (state.macroReplay) {
          // 宏执行失败：清除本轮宏记录，继续走模型循环
          state.macroReplay = false;
          state.macroActions = [];
          state.macroInvalid = false;
          state.fastPathUsed = false;
        }
      } catch (err) {
        log('宏', '宏回放异常，继续交给模型：' + (err && err.message ? err.message : String(err)), 'warn');
        state.macroReplay = false;
        state.macroActions = [];
        state.macroInvalid = false;
        state.fastPathUsed = false;
      }
      if (state.fullDuplex) await runFullDuplex();
      else await loop();
    } catch (err) {
      if (!state.stopped) {
        finish('error', err && err.message ? err.message : String(err));
      }
    }
    // 兜底：宏 / 快速通道 / 主循环提前 return 且未正常收尾时，running 可能残留 true，
    // 后端待命据此一直暂停聆听。这里统一走一次 finish 复位待命状态（finish 自带幂等保护，已收尾不会重复）。
    if (state.running && !state.stopped) {
      finish('done', T('sdFinishMaxSteps', { n: state.step || 0 }));
    }
  }

  function togglePause() {
    if (!state.running) return;
    state.paused = !state.paused;
    updateControls();
    if (state.paused) {
      setStatus(T('stPausedHint'), 'paused');
      pushBar("paused", T("barPaused"));
      log('暂停', '用户暂停了 Skydive 模式', 'warn');
    } else {
      setStatus(T('barResuming'));
      pushBar("running", T("barResuming"));
      log('继续', '恢复运行', 'info');
    }
  }

  function stopSkydive(reason) {
    if (!state.running) return;
    const tEstop = Date.now();
    state.stopped = true;
    try {
      if (state.controller) state.controller.abort();
    } catch (_) {
      /* ignore */
    }
    finish('stopped', reason || T('sdFallbackStopped'));
    recordPerf('estop', Date.now() - tEstop);
  }

  // 前台守卫：动作执行前确认工作台自己没有挡在目标应用前面（系统激活/审批对话框/面板被拉起都可能造成）
  async function guardFront(reason) {
    const d = desktop();
    if (!d || !d.skydive || typeof d.skydive.guardFront !== 'function') return null;
    try {
      const r = await d.skydive.guardFront();
      if (r && r.self) {
        state.stats.guard = (state.stats.guard || 0) + 1;
        const how = r.switched === 'still-front' ? '工作台仍在前台，请在面板里检查权限' : '已把工作台收回到后台';
        log('守卫', `检测到工作台自己站在前台（${reason || '动作前'}），${how}，避免点到自己`, 'warn');
      }
      return r;
    } catch (_) {
      return null;
    }
  }

  function iconState(st, detail) {
    const d = desktop();
    if (!d || !d.skydive || typeof d.skydive.iconState !== 'function') return;
    try {
      d.skydive.iconState(st, detail);
    } catch (_) {}
  }

  function workflowMinerLib() {
    return typeof AstraWorkflowMiner !== 'undefined' ? AstraWorkflowMiner : null;
  }

  function loadWorkflowMinerStore() {
    const lib = workflowMinerLib();
    if (!lib) return null;
    return lib.load(localStorage);
  }

  function saveWorkflowMinerStore(store) {
    const lib = workflowMinerLib();
    if (!lib || !store) return false;
    return lib.save(localStorage, store);
  }

  function renderWorkflowSuggestions() {
    const box = $('sdWorkflowSuggestions');
    if (!box) return;
    const lib = workflowMinerLib();
    if (!lib) { box.innerHTML = ''; return; }
    const store = loadWorkflowMinerStore();
    const list = lib.suggestions(store);
    if (!list.length) { box.innerHTML = ''; return; }
    const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    box.innerHTML = `<div class="sd-wf-title">${T('wfTitle')} <span class="sd-meta">${T('wfMeta')}</span></div>` + list.map((it) => `
      <div class="sd-wf-item" data-id="${it.id}">
        <div class="sd-wf-main"><b>${escHtml(it.goal || T('wfUnnamed'))}</b>
          <span class="sd-meta">${T('wfMetaLine', { count: it.count, steps: it.actionCount || 0, yesNo: it.canSaveMacro ? T('wfYes') : T('wfNo') })}</span></div>
        <div class="sd-wf-actions">
          <button class="btn sd-btn-mini primary" data-wf-save="${it.id}" ${it.canSaveMacro ? '' : 'disabled'} title="${T('wfSaveTitle')}">${T('wfSaveBtn')}</button>
          <button class="btn sd-btn-mini" data-wf-dismiss="${it.id}">${T('wfDismiss')}</button>
        </div>
      </div>`).join('');
  }

  async function saveWorkflowSuggestion(id) {
    const lib = workflowMinerLib();
    if (!lib) return;
    const store = loadWorkflowMinerStore();
    const cluster = store && store.clusters ? store.clusters.find((c) => c.id === id) : null;
    if (!cluster) return;
    const parameterized = lib.parameterizeMacro(cluster);
    const actions = parameterized.actions;
    if (!actions.length) { toast(T('toastWfNoActions')); return; }
    function paramLabel(p) {
    if (!p) return '';
    if (p.label === 'input') return T('paramTypeInput', { n: p.seq || 1 });
    const t = T('paramType_' + p.label);
    return t === 'paramType_' + p.label ? p.label : t;
  }
  for (const p of parameterized.params) {
      const value = await openPromptDialog({ title: T('wfParamTitle', { label: paramLabel(p), name: p.name }), value: p.default || '' });
      if (value === null) { toast(T('toastWfCancelSave')); return; }
      p.default = value;
    }
    const list = loadMacros().filter((m) => normalizeGoalText(m.goal) !== normalizeGoalText(parameterized.goal));
    list.unshift({ goal: String(parameterized.goal).trim(), actions: actions.slice(0, 40), params: parameterized.params, savedAt: Date.now(), source: 'workflow-miner' });
    persistMacros(list.slice(0, 30));
    saveWorkflowMinerStore(lib.markSaved(store, id));
    renderWorkflowSuggestions();
    toast(T('toastWfSaved', { goal: String(cluster.goal).slice(0, 30) }));
    log('流程挖掘', `已把重复流程保存为固定宏：${String(cluster.goal).slice(0, 60)}（${actions.length} 步）`, 'ok');
  }

  function dismissWorkflowSuggestion(id) {
    const lib = workflowMinerLib();
    if (!lib) return;
    const store = loadWorkflowMinerStore();
    saveWorkflowMinerStore(lib.dismiss(store, id));
    renderWorkflowSuggestions();
  }

  function recordWorkflowMinerRun(goal, ok) {
    const lib = workflowMinerLib();
    if (!lib) return null;
    const actions = Array.isArray(state.history) ? state.history.slice(-24) : [];
    const macroActions = !state.macroInvalid && Array.isArray(state.macroActions) ? state.macroActions.slice(0, 40) : [];
    let store = loadWorkflowMinerStore();
    const res = lib.recordRun(store, { goal, actions, macroActions, ok, at: Date.now() });
    store = res.store;
    saveWorkflowMinerStore(store);
    renderWorkflowSuggestions();
    if (res.matched && res.cluster && res.cluster.count >= 2) {
      state.workflowSuggestion = { goal: res.cluster.goal, count: res.cluster.count, at: Date.now(), id: res.cluster.id };
      if (res.cluster.count === 2) {
        log('流程挖掘', `发现重复流程（第 2 次，相似度 ${Math.round((res.similarity || 0) * 100)}%）：${String(res.cluster.goal).slice(0, 60)}，已生成自动化建议`, 'info');
        try { toast(T('toastWfRepeat')); } catch (_) {}
        speak(T('speakWfRepeat', { count: res.cluster.count }));
      }
    }
    return res;
  }

  function workflowGoalKey(goal) {
    return String(goal || '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[。.!！?？]+$/g, '').slice(0, 80);
  }

  function noteWorkflowFrequency(goal, ok) {
    const key = workflowGoalKey(goal);
    if (!key) return;
    let data = {};
    try { data = JSON.parse(localStorage.getItem('astra_workflow_counts') || '{}') || {}; } catch (_) { data = {}; }
    const rec = data[key] || { count: 0, ok: 0, lastAt: 0 };
    rec.count += 1;
    if (ok) rec.ok += 1;
    rec.lastAt = Date.now();
    data[key] = rec;
    const keys = Object.keys(data);
    if (keys.length > 40) delete data[keys.sort((a, b) => data[a].lastAt - data[b].lastAt)[0]];
    try { localStorage.setItem('astra_workflow_counts', JSON.stringify(data)); } catch (_) {}
    if (rec.ok >= 2) {
      state.workflowSuggestion = { goal: String(goal || '').slice(0, 80), count: rec.ok, at: Date.now() };
      log('自动化建议', `同一流程已成功执行 ${rec.ok} 次（「${String(goal || '').slice(0, 40)}」），已建议保存为固定 Workflow / 宏，下次可一键回放`, 'info');
      try { toast(T('toastWfRepeatMine', { count: rec.ok })); } catch (_) {}
      speak(T('speakWfRepeat', { count: rec.ok }));
    }
  }

  function finish(status, message) {
    stopFrameWatch();
    stopDuplexRuntime();
    if (state.maxDurationTimer) { clearTimeout(state.maxDurationTimer); state.maxDurationTimer = null; }
    if (!state.running && state.lastDone) return;
    finalizePlan(status, message);
    const pendingSummary = planPendingSummary();
    if (status !== 'done' || /已达到最大步数|超过最长运行时间|异常|失败/.test(String(message || '')) || pendingSummary) {
      const history = (state.history || []).slice(-12).map((h) => '- ' + String(h).slice(0, 180)).join('\n') || '- 尚未执行动作';
      message = `${message || '任务暂停'}\n\n### 阶段总结\n- 已执行 ${state.step || 0} 步，耗时 ${Math.round((Date.now() - Number(state.runStart || Date.now())) / 1000)} 秒\n- 成功/失败详情：\n${history}`;
      if (pendingSummary) message += `\n- 未完成计划项：\n${pendingSummary}`;
      message += '\n\n可在主对话或 Skydive 中继续，最近动作与结果已共享。';
    }
    state.lastDone = true;
    recordPerfTask(status === 'done');
    recordPerf('realtask', 1);
    state.firstAiRecorded = false;
    if (status === 'done' && !/已达到最大步数/.test(String(message || ''))) {
      try {
        if (saveMacroFromRun()) {
          log('宏', '本次成功流程已保存为宏：下次输入相同目标将直接回放（不调用模型、不截图）', 'info');
          state.macroSavedThisRun = true;
        }
      } catch (_) {}
      try {
        if (workflowMinerLib()) recordWorkflowMinerRun(state.goal, true);
        else noteWorkflowFrequency(state.goal, true);
      } catch (_) {}
    } else {
      try {
        if (workflowMinerLib()) recordWorkflowMinerRun(state.goal, false);
        else noteWorkflowFrequency(state.goal, false);
      } catch (_) {}
    }
    stopSpeak();
    renderStats();
    renderPerf();
    if (state.askResolver) {
      const r = state.askResolver;
      state.askResolver = null;
      hideAsk();
      try { r(''); } catch (_) {}
    }
    if (state._askTimer) {
      clearTimeout(state._askTimer);
      state._askTimer = null;
    }
    const d = desktop();
    state.running = false;
    state.paused = false;
    state.stopped = true;
    state.token += 1;
    const myToken = state.token;
    try {
      if (state.controller) state.controller.abort();
    } catch (_) {
      /* ignore */
    }
    state.controller = null;
    if (state.sharedTask) {
      window.AstraTaskContext.update(state.sharedTask.id, { actions: (state.history || []).slice(-40).map((h) => ({ name: 'skydive_step', ok: !/失败|取消/.test(h), detail: String(h).slice(0, 300), at: Date.now() })) });
      window.AstraTaskContext.finish(state.sharedTask.id, { status: status === 'done' ? 'done' : status === 'error' ? 'error' : 'paused', summary: String(message || '').slice(0, 2500) });
    }
    saveRun(status, message).catch(() => {});
    updateControls();
    const kind = status === 'done' ? 'done' : status === 'error' ? 'error' : 'stopped';
    setStatus(message, kind);
    if (status === 'done') {
      log('完成', message, 'done');
      speak(message);
    } else if (status === 'error') {
      log('错误', message, 'error');
      speak(T('speakError', { message }));
    } else {
      log('停止', message, 'warn');
    }
    if (d) {
      try { if (typeof d.skydive.setActing === 'function') d.skydive.setActing(false); } catch (_) {}
      if (barEnabled()) d.skydive.barUpdate({ status, text: message.slice(0, 70), paused: false });
      // 伴侣状态机：完成=绿色对勾，出错=红色，停止=灰
      if (status === 'done') iconState('done', message.slice(0, 60));
      else if (status === 'error') iconState('blocked', message.slice(0, 60));
      else iconState('idle', T('stStoppedIdle'));
      setTimeout(() => {
        if (myToken === state.token + 1) return;
        iconState('idle', '');
      }, 5200);
      d.skydive.overlayHide().catch(() => {});
      d.skydive.setActive(false).catch(() => {});
      setTimeout(() => {
        if (myToken !== state.token) return;
        d.skydive.barHide();
        // 只有面板开着时才把主窗口拉回来；语音待命模式在后台跑完只收起控制条，回到悬浮小图标
        if (state.open) d.skydive.restoreMain();
      }, status === 'done' ? 900 : 200);
    }
    const previewEmpty = $('sdPreviewEmpty');
    if (previewEmpty) previewEmpty.textContent = T('stRunEnded');
  }

  function addInterjection(text) {
    const t = String(text || '').trim();
    if (!t) return;
    // 模型正在用 ask 提问：用户的话就是回答
    if (state.askResolver) {
      log('回答', t, 'ok');
      resolveAsk(t);
      return;
    }
    // 语义急停：支持“停一下 / 先停一下 / 别做了 / 停一停”等自然说法
    const stopRe = /^(先|快|赶紧|马上)?\s*(停|停下|停止|停一下|停一停|暂停|暂停一下|急停|别动|别做了|不要做了|取消|stop|cancel)(一下|一停|吧|啊|呀|！|!|。|\.|\s)*$/i;
    // 语义交还控制权：最后一步/这一步由用户自己完成，AI 停止且不再恢复操作
    const handoverRe = /((最后一步|最后这步|最后那步|剩余(的)?(一步|几步)?|剩下(的)?(一步|几步)?)[^。！？\n]{0,12}(我(自己)?来|交给我|我来(做|点|弄|完成|操作)?|让我来)|这(一)?步(我)?(自己)?来|我自己来|交还(给)?我|把控制权(还给|交给)我)/;
    if (handoverRe.test(t)) {
      stopSpeak();
      if (state.running) {
        log('语义', '识别到“交还控制权”语义：' + t, 'warn');
        stopSkydive('已停止并交还控制权：' + t);
      } else {
        setStatus(T('stNoTask', { t }));
        toast(T('toastHandover'));
      }
      return;
    }
    // 语音急停：任何状态下只停止，不做别的
    if (stopRe.test(t)) {
      stopSpeak();
      if (state.running) stopSkydive('语义急停：' + t);
      return;
    }
    if (state.speaking) {
      stopSpeak();
      state.stats.bargeIns = (state.stats.bargeIns || 0) + 1;
      log('语音', '插话打断播报（barge-in）', 'info');
    }
    if (!state.running) {
      // 未运行时允许直接作为目标填入，方便语音连续指令
      if (els().goal && (state.runMode === 'watch' || /^(看看|看一下|告诉我|现在屏幕|这是什么)/.test(t))) {
        els().goal.value = t;
        setStatus(T('stGoalFilled', { t }));
        log('语音', '收到目标：' + t, 'info');
        if (state.runMode === 'watch') speak(T('speakLook'));
      } else {
        toast(T('toastNoRunning'));
      }
      return;
    }
    // Guide → Act 无缝切换：“剩下的你来做 / 交给你”
    if (state.runMode === 'guide' && /(剩下的.*(你|你帮我|你来)|你来做|帮我做|交给你|自动执行|继续执行)/.test(t)) {
      state.runMode = 'act';
      const rm = $('sdRunMode');
      if (rm) rm.value = 'act';
      state.guideSwitch = true;
      state.stats.modeSwitches = (state.stats.modeSwitches || 0) + 1;
      const msg = '用户说：' + t + '。已从 Guide 切换为 Act，请接手完成剩余步骤，保留前面指导过的目标与窗口上下文。';
      state.interjections.push(msg);
      log('模式', 'Guide → Act：' + t, 'ok');
      setStatus(T('stGuideToAct'), 'paused');
      pushBar("running", T("barGuideToAct"));
      speak(T('speakGuideToAct'));
      return;
    }
    state.interjections.push(t);
    if (state.fullDuplex && state.duplex && state.duplex.coord) {
      duplexPreempt(state.duplex, '用户实时插话', 'high', t);
    }
    log('插话', t, 'interject');
    setStatus(T('stInterject', { mode: state.fullDuplex ? T('stInterjectPreempt') : T('stInterjectNext'), t }));
    pushBar(state.paused ? 'paused' : 'running', T('barInterjection', { t: t.slice(0, 30) }));
    speak(T('speakReceived'));
  }

  async function handleVoiceCommand(cmd) {
    const text = String((cmd && cmd.text) || '').trim();
    if (!text) return;
    const d = desktop();
    const report = (ok, reason) => {
      try {
        if (d && typeof d.skydive.voiceResult === 'function') d.skydive.voiceResult(Boolean(ok), reason || '');
      } catch (_) {
        /* ignore */
      }
    };
    if (state.running) {
      report(false);
      return;
    }
    els().goal.value = text;
    const profile = activeProfile();
    const local = profile && /^https?:\/\/(localhost|127\.0\.0\.1)/i.test(profile.baseUrl || '');
    const vShotMode = els().shotMode ? els().shotMode.value : 'auto';
    const vAxOn = optChecked('sdAxChk', true);
    const vOcrOn = optChecked('sdOcrChk', true) && vShotMode !== 'text';
    const perceptionOn = vOcrOn || vAxOn;
    let why = '';
    if (vShotMode === 'text' && !vAxOn) why = T('whyTextNeedsAx');
    else if (!profile) why = T('whyNoProfile');
    else if (!profile.apiKey && !local) why = T('whyNoApiKey');
    else if (profile.vision === false && !perceptionOn) why = T('whyVisionOff');
    const needScreen = vShotMode !== 'text' && !(profile && profile.vision === false && !vOcrOn);
    if (why) {
      log('语音', '收到语音指令：' + text, 'info');
      openModal(T('modalVoiceNeedModel', { text, why }));
      speak(T('speakNeedModel'));
      report(false, why);
      return;
    }
    let perm = null;
    try {
      perm = await refreshPermissions();
    } catch (_) {
      perm = null;
    }
    if (perm && perm.platform === 'darwin' && !permissionsReady(perm, { needScreen })) {
      log('语音', '收到语音指令：' + text, 'info');
      const what = needScreen ? T('voicePermWhatScreen') : T('voicePermWhatAx');
      openModal(T('modalVoiceNeedPerm2', { text, what }));
      speak(needScreen ? T('voicePermScreen') : T('voicePermAx'));
      report(false, needScreen ? '缺少屏幕录制或辅助功能权限' : '缺少辅助功能权限');
      return;
    }
    report(true);
    startSkydive({ voiceText: text });
  }

  /* ------------------------------ Learn by Demonstration（演示学习） ------------------------------ */
  const WORKFLOW_KEY = 'astra.sd.workflows';
  function loadWorkflows() {
    try {
      const raw = JSON.parse(localStorage.getItem(WORKFLOW_KEY) || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch (_) { return []; }
  }
  function saveWorkflows(list) {
    try { localStorage.setItem(WORKFLOW_KEY, JSON.stringify((list || []).slice(0, 30))); } catch (_) {}
  }

  function demoKeyInfo(ev) {
    const mods = Array.isArray(ev.mods) ? ev.mods.map((x) => String(x).toLowerCase()) : [];
    // macOS 虚拟键码 / Windows VK 码映射为可读按键
    const code = Number(ev.keyCode !== undefined ? ev.keyCode : ev.vk);
    const chars = String(ev.chars || '');
    let key = '';
    if (Number.isFinite(code)) {
      const macMap = { 36: 'Enter', 48: 'Tab', 49: 'Space', 51: 'Backspace', 53: 'Escape', 123: 'Left', 124: 'Right', 125: 'Down', 126: 'Up', 117: 'Delete', 115: 'Home', 119: 'End' };
      if (macMap[code]) key = macMap[code];
    }
    if (!key && ev.vk !== undefined) {
      const vk = Number(ev.vk);
      const winMap = { 8: 'Backspace', 13: 'Enter', 27: 'Escape', 32: 'Space', 37: 'Left', 38: 'Up', 39: 'Right', 40: 'Down' };
      if (winMap[vk]) key = winMap[vk];
      else if (vk >= 0x30 && vk <= 0x39) key = String.fromCharCode(vk);
      else if (vk >= 0x41 && vk <= 0x5A) key = String.fromCharCode(vk).toLowerCase();
    }
    if ((mods.includes('cmd') || mods.includes('ctrl')) && (chars || key)) {
      return { shortcut: true, key: mods.concat([(chars || key).toLowerCase()]).join('+') };
    }
    if (key) return { shortcut: false, key };
    if (chars) return { shortcut: false, key: chars };
    return { shortcut: false, key: '' };
  }

  function demoEventsToWorkflow(events, name) {
    const steps = [];
    const params = [];
    const keyframes = [];
    const windows = [];
    let typed = '';
    let paramSeq = 0;
    const flushTyped = () => {
      if (!typed) return;
      let text = typed;
      typed = '';
      if (text.length >= 3) {
        paramSeq += 1;
        const pname = 'input_' + paramSeq;
        params.push({ name: pname, label: 'input', seq: paramSeq, default: text });
        text = '{{' + pname + '}}';
      }
      steps.push({ action: 'type', text });
    };
    for (const ev of events || []) {
      const t = String(ev.type || '');
      if (t === 'record_start') continue;
      if (t === 'keyframe') { keyframes.push({ ts: ev.ts, file: ev.file || '' }); continue; }
      if (t === 'window_switch') { windows.push({ ts: ev.ts, app: ev.app || '' }); continue; }
      if (t === 'click' || t === 'right_click') {
        flushTyped();
        steps.push({
          action: t === 'right_click' ? 'right_click' : (Number(ev.clicks) >= 2 ? 'double_click' : 'click'),
          x: Math.round(Number(ev.x) || 0),
          y: Math.round(Number(ev.y) || 0),
          button: t === 'right_click' ? 'right' : 'left',
          count: Number(ev.clicks) >= 2 ? 2 : 1,
        });
      } else if (t === 'scroll') {
        flushTyped();
        const dy = Number(ev.dy || 0), dx = Number(ev.dx || 0);
        const dir = Math.abs(dy) >= Math.abs(dx) ? (dy >= 0 ? 'down' : 'up') : (dx >= 0 ? 'right' : 'left');
        const amount = clamp(Math.round(Math.abs(dy || dx) / 40) || 1, 1, 20);
        steps.push({ action: 'scroll', direction: dir, amount });
      } else if (t === 'key') {
        const info = demoKeyInfo(ev);
        if (!info.key) continue;
        if (info.shortcut) {
          flushTyped();
          steps.push({ action: 'key', keys: info.key });
        } else if (info.key === 'Enter' || info.key === 'Tab' || info.key === 'Escape' || /^(Left|Right|Up|Down)$/.test(info.key)) {
          flushTyped();
          steps.push({ action: 'key', keys: info.key });
        } else if (info.key === 'Backspace') {
          if (typed) typed = typed.slice(0, -1);
          else steps.push({ action: 'key', keys: 'Backspace' });
        } else if (info.key === 'Space') {
          typed += ' ';
        } else if (info.key.length === 1) {
          // 忽略纯修饰键字符
          typed += info.key;
        }
      }
    }
    flushTyped();
    // 限制在 40 步内（与宏上限一致），超出时截断并标记
    const limited = steps.slice(0, 40);
    return {
      name: String(name || T('demoDefaultNameShort')).trim().slice(0, 60) || T('demoDefaultNameShort'),
      description: '由用户演示录制生成的可复用 Workflow（' + limited.length + ' 步）',
      actions: limited,
      params,
      keyframes: keyframes.slice(0, 12),
      windows: windows.slice(0, 12),
      truncated: steps.length > limited.length,
      recordedAt: Date.now(),
    };
  }

  function workflowToSkillMarkdown(w) {
    const lines = [];
    lines.push('---');
    lines.push('name: ' + w.name);
    lines.push('description: ' + (w.description || '由演示录制生成的电脑操作流程'));
    lines.push('---', '');
    lines.push('# ' + w.name, '');
    if (w.params && w.params.length) {
      lines.push('## 参数', '');
      w.params.forEach((p) => lines.push('- `' + p.name + '`：' + (paramLabel(p) || p.name) + '（演示默认值：`' + String(p.default || '').replace(/`/g, '') + '`）'));
      lines.push('');
    }
    lines.push('## 操作步骤', '');
    (w.actions || []).forEach((a, i) => {
      const act = String(a.action || '');
      if (act === 'click' || act === 'double_click' || act === 'right_click') lines.push((i + 1) + '. ' + act + ' 屏幕坐标 (' + Math.round(a.x) + ', ' + Math.round(a.y) + ')');
      else if (act === 'type') lines.push((i + 1) + '. 输入文字：`' + String(a.text || '') + '`');
      else if (act === 'key') lines.push((i + 1) + '. 按快捷键：`' + String(a.keys || '') + '`');
      else if (act === 'scroll') lines.push((i + 1) + '. 向' + (a.direction || 'down') + '滚动 ' + (a.amount || 1) + ' 格');
      else lines.push((i + 1) + '. `' + JSON.stringify(a) + '`');
    });
    lines.push('', '## 在 Astra 工作台执行', '', '在 Skydive 面板打开「演示学习 → 我的流程」选择 `' + w.name + '`，或在目标输入框填写 `' + w.name + '` 后开始。');
    return lines.join('\n');
  }

  async function demoRecordStart() {
    const d = desktop();
    if (!d || !d.skydive || typeof d.skydive.demoRecordStart !== 'function') { toast(T('toastDemoDesktop')); return; }
    if (state.running) { toast(T('toastDemoStopFirst')); return; }
    const r = await d.skydive.demoRecordStart();
    if (!r || !r.ok) {
      toast(r && r.error ? r.error : T('toastDemoStartFail'));
      log('演示', '演示录制启动失败：' + (r && r.error ? r.error : '未知原因'), 'error');
      return;
    }
    state.demo.recording = true;
    const bs = $('sdDemoStart'), bp = $('sdDemoStop'), hint = $('sdDemoHint');
    if (bs) bs.classList.add('hidden');
    if (bp) bp.classList.remove('hidden');
    if (hint) hint.textContent = T('demoRecordingHint');
    log('演示', '开始演示录制（全局点击/输入/窗口切换 + 关键帧）', 'info');
    setStatus(T('stDemoRecording'));
    const narrBtn = $('sdDemoNarr');
    if (narrBtn) narrBtn.classList.remove('hidden');
    speak(T('speakDemoStart'));
  }

  /* 口播旁白（录制闭环）：分块长录音 + 实时字幕；停止后转写文本作为口播证据 */
  async function demoNarrToggle() {
    const btn = $('sdDemoNarr'), sub = $('sdDemoNarrSub');
    if (state.demo.narration && state.demo.narration.id) {
      // 停止旁白：收全量转写
      const r = await callTool('narration_stop', { id: state.demo.narration.id });
      clearInterval(state.demo.narrTimer);
      state.demo.narration = null;
      if (btn) btn.textContent = T('narrBtn');
      if (sub) { sub.classList.add('hidden'); }
      const text = String((r && r.data && r.data.transcript) || '').trim();
      state.demo.narrationText = text;
      toast(text ? T('toastNarrStop', { n: text.length }) : T('toastNarrStopEmpty'));
      log('演示', text ? '口播旁白停止：' + text.slice(0, 60) + '…' : '口播旁白停止：无内容', 'info');
      return;
    }
    const r = await callTool('narration_start', { name: '演示口播', chunk_seconds: 15 });
    if (r && r.error) { toast(r.error); log('演示', '旁白启动失败：' + r.error, 'warn'); return; }
    state.demo.narration = { id: r.data.id };
    if (btn) btn.textContent = T('narrBtnRec');
    if (sub) { sub.classList.remove('hidden'); sub.textContent = T('narrSubRec'); }
    log('演示', '口播旁白已启动（单块 15s，转写实时显示）', 'info');
    state.demo.narrTimer = setInterval(async () => {
      if (!state.demo.narration || !state.demo.narration.id) { clearInterval(state.demo.narrTimer); return; }
      const st = await callTool('narration_status', { id: state.demo.narration.id });
      if (!st || st.error || !sub) return;
      const s = (st.data && st.data.sessions && st.data.sessions[0]) || null;
      if (!s) return;
      const lines = (s.lines || []).filter((l) => l.text || l.error).slice(-8);
      sub.innerHTML = '';
      for (const l of lines) {
        const div = document.createElement('div');
        div.style.cssText = 'font-size:11.5px;line-height:1.5;color:' + (l.error ? '#fca5a5' : '#e2e8f0');
        div.textContent = `[${new Date(l.t_ms).toLocaleTimeString('zh-CN', { hour12: false })}] ${l.error ? '（' + l.error + '）' : l.text}`;
        sub.appendChild(div);
      }
      sub.scrollTop = sub.scrollHeight;
    }, 3000);
  }

  /* 一键回测：先保存当前流程（注册为可回放宏），再直接以流程名开始 Skydive 回放 */
  async function demoReplay() {
    const ta = $('sdDemoJson');
    let w = null;
    try { w = JSON.parse(String((ta && ta.value) || '')); } catch (_) { w = null; }
    if (!w) { toast(T('toastReplayNone')); return; }
    if (!Array.isArray(w.actions) && Array.isArray(w.steps)) w.actions = w.steps;
    if (!Array.isArray(w.actions) || !w.actions.length) { toast(T('toastReplayNeedAction')); return; }
    const name = String(w.name || '').trim();
    if (!name) { toast(T('toastReplayNeedName')); return; }
    saveDemoWorkflow(); // 注册为可回放宏并持久化
    const goal = els().goal;
    if (goal) goal.value = name;
    await sleep(150);
    if (state.running) { toast(T('toastReplayBusy')); return; }
    log('回测', `开始回测流程「${name}」（${w.actions.length} 步）`, 'info');
    toast(T('toastReplayStart', { name }));
    await startSkydive();
  }

  async function demoRecordStop() {
    // 若旁白还开着，先收掉（转写文本并入流程生成）
    if (state.demo.narration && state.demo.narration.id) {
      const ns = await callTool('narration_stop', { id: state.demo.narration.id });
      clearInterval(state.demo.narrTimer);
      state.demo.narration = null;
      state.demo.narrationText = String((ns && ns.data && ns.data.transcript) || '').trim();
      const btn = $('sdDemoNarr'), sub = $('sdDemoNarrSub');
      if (btn) btn.textContent = T('narrBtn');
      if (sub) sub.classList.add('hidden');
    }
    const d = desktop();
    if (!d || !d.skydive || typeof d.skydive.demoRecordStop !== 'function') return;
    const r = await d.skydive.demoRecordStop();
    state.demo.recording = false;
    const bs = $('sdDemoStart'), bp = $('sdDemoStop'), hint = $('sdDemoHint');
    if (bs) bs.classList.remove('hidden');
    if (bp) bp.classList.add('hidden');
    const narrBtn = $('sdDemoNarr');
    if (narrBtn && !state.demo.narration) narrBtn.classList.add('hidden');
    const events = (r && Array.isArray(r.events)) ? r.events : [];
    if (events.length <= 1) {
      if (hint) hint.textContent = T('demoNoEventHint');
      toast(T('toastDemoNoEvent'));
      log('演示', '录制结束但未捕获到点击/键盘事件（请检查辅助功能权限）', 'warn');
      return;
    }
    const defaultName = T('demoDefaultName', { date: new Date().toLocaleString() });
    // 后端归纳为内容块（意图/步骤/参数/固定规则/口播证据）；不可用时回退本地流程归纳
    let wf = null;
    try {
      const br = await callTool('record_flow_blocks', { events, name: defaultName, duration_ms: r && r.duration_ms, narration: state.demo.narrationText || undefined });
      if (br && br.data && br.data.blocks) wf = br.data.blocks;
    } catch (_) { wf = null; }
    if (!wf) wf = demoEventsToWorkflow(events, defaultName);
    if (!Array.isArray(wf.actions) && Array.isArray(wf.steps)) wf.actions = wf.steps;
    state.demo.workflow = wf;
    const ta = $('sdDemoJson'), rev = $('sdDemoReview');
    if (ta) ta.value = JSON.stringify(wf, null, 2);
    if (rev) rev.classList.remove('hidden');
    const stepCount = (wf.actions || wf.steps || []).length;
    const noNarration = wf.narration && wf.narration.has === false;
    const params = wf.params.length ? T('demoParams', { n: wf.params.length }) : '';
    const narration = noNarration ? T('demoNoNarration') : '';
    if (hint) hint.textContent = T('demoGeneratedHint', { stepCount, params, narration });
    log('演示', `录制完成：${stepCount} 步，${wf.params.length} 个参数${noNarration ? '，无口播转写' : ''}`, 'ok');
    setStatus(T('stDemoGenerated'));
  }

  // 审核后的流程块 → 注册表条目 + 本机持久化（坐标为参考快照，不固化复现）
  async function saveDemoSkill() {
    const ta = $('sdDemoJson');
    let w = null;
    try { w = JSON.parse(String((ta && ta.value) || '')); } catch (err) {
      toast(T('toastJsonInvalid', { msg: err && err.message ? err.message : T('toastJsonParseFail') }));
      return;
    }
    if (!w) { toast(T('toastNoSaveFlow')); return; }
    if (!Array.isArray(w.steps) && Array.isArray(w.actions)) w.steps = w.actions;
    if (!Array.isArray(w.steps) || !w.steps.length) { toast(T('toastFlowNeedStep')); return; }
    const res = await callTool('record_flow_save', { blocks: w, export_markdown: true });
    if (res && res.error) { toast(res.error); log('演示', '存为技能失败：' + res.error, 'error'); return; }
    toast(T('toastSkillSaved', { name: w.name }));
    log('演示', `流程「${w.name}」已注册为可检索技能条目并持久化`, 'ok');
  }

  /* ------------------------------ AI 同传 ------------------------------ */
  function itpLangName(code) {
    return { 'en-US': '英语', 'ja-JP': '日语', 'zh-CN': '简体中文' }[code] || code;
  }

  function appendItpRow(col, index, text) {
    const box = $(col === 'source' ? 'sdItpSource' : 'sdItpTargetCol');
    if (!box) return;
    const div = document.createElement('div');
    div.dataset.index = index;
    div.style.cssText = 'padding:4px 6px;border-bottom:1px solid rgba(125,211,252,.12);font-size:12px;line-height:1.5';
    div.textContent = text;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }

  async function itpStart() {
    const target = ($('sdItpTarget') || {}).value || 'en-US';
    const speak = Boolean($('sdItpSpeak') && $('sdItpSpeak').checked);
    const live = Boolean($('sdItpLive') && $('sdItpLive').checked);
    const r = await callTool('interpretation_start', { target_lang: target, speak_translation: speak });
    if (r && r.error) { toast(r.error); log('同传', r.error, 'error'); return; }
    state.itp = { id: r.data.id, targetLang: target, speak, listen: false };
    if (window.AstraApp && window.AstraApp.tagConversation) window.AstraApp.tagConversation('interpret');
    $('sdItpStart').classList.add('hidden');
    $('sdItpStop').classList.remove('hidden');
    const board = $('sdItpBoard'); if (board) board.style.display = 'grid';
    const src = $('sdItpSource'), tgt = $('sdItpTargetCol');
    if (src) src.innerHTML = ''; if (tgt) tgt.innerHTML = '';
    $('sdItpHint').textContent = live
      ? T('itpHintLive')
      : T('itpHintOnce');
    log('同传', '会话已开启（' + r.data.id + '）' + (live ? '，常驻监听已启动' : ''), 'info');
    if (live) itpListenStart();
  }

  /* 常驻麦克风串流：循环"聆听一段 → 静音自动断句 → 转写 → 推入同传"，直到用户结束会话。
     复用现有 VAD（startVoiceMeter）与流式识别（transcribeStream）原语，每段自动收尾后立即开始下一段。 */
  async function itpListenStart() {
    if (!state.itp.id || state.itp.listen) return;
    state.itp.listen = true;
    let failures = 0;
    while (state.itp.listen && state.itp.id) {
      try {
        startVoiceMeter({ vad: true, silenceMs: 1150, onSilence: () => {} }).catch(() => {});
        const r = await transcribeStream(15, () => {}, {});
        stopVoiceMeter();
        if (!state.itp.listen) break;
        if (r && r.error) {
          if (/NO_SPEECH_PERM|NO_MIC_PERM|权限/.test(String(r.error))) {
            itpListenStop(T('itpListenMicDenied'));
            break;
          }
          failures++;
          if (failures >= 3) { itpListenStop(T('itpListenFail')); break; }
          await sleep(600);
          continue;
        }
        failures = 0;
        const text = String((r && r.text) || '').trim();
        if (text) await itpPushSource(text);
      } catch (err) {
        stopVoiceMeter();
        failures++;
        if (failures >= 3 || !state.itp.listen) { itpListenStop(T('itpListenError', { err: err && err.message ? err.message : err })); break; }
        await sleep(600);
      }
    }
  }

  function itpListenStop(reason) {
    state.itp.listen = false;
    stopVoiceMeter();
    if (reason) {
      const hint = $('sdItpHint');
      if (hint) hint.textContent = reason;
      log('同传', reason, 'warn');
    }
  }

  async function itpStop() {
    if (!state.itp.id) return;
    itpListenStop();
    await callTool('interpretation_stop', { id: state.itp.id });
    log('同传', '会话结束，原文已归档（译文未保存）', 'ok');
    state.itp = { id: '', targetLang: 'en-US', speak: false };
    $('sdItpStart').classList.remove('hidden');
    $('sdItpStop').classList.add('hidden');
    const board = $('sdItpBoard'); if (board) board.style.display = 'none';
    const hist = $('sdItpHistoryList'); if (hist) hist.classList.add('hidden');
    $('sdItpHint').textContent = T('itpHintEnded');
    toast(T('toastItpEnded'));
  }

  async function itpPushSource(text) {
    if (!state.itp.id || !text) return;
    const entry = await callTool('interpretation_entry', { id: state.itp.id, source: text });
    if (entry && entry.error) { log('同传', entry.error, 'warn'); return; }
    const index = entry.data.index;
    appendItpRow('source', index, text);
    let translation = '';
    if (state.profile) {
      try {
        const out = await postJson('/api/llm', {
          provider: Object.assign({}, state.profile, { maxTokens: 200, temperature: 0 }),
          system: '你是同声传译。把给定原文翻译成' + itpLangName(state.itp.targetLang) + '，只输出译文本身，不要解释、不要加注。',
          messages: [{ role: 'user', content: text }],
          tools: [],
        });
        translation = String((out && out.text) || '').trim();
      } catch (_) { translation = ''; }
    }
    if (translation) {
      await callTool('interpretation_translate', { id: state.itp.id, index, translation });
      appendItpRow('target', index, translation);
      if (state.itp.speak) speak(translation);
    } else {
      appendItpRow('target', index, T('itpUnavailable'));
    }
  }

  /* 历史会话回览：列出归档/检查点记录，点一条回看原文，可导出纪要 */
  async function itpToggleHistory() {
    const list = $('sdItpHistoryList');
    if (!list) return;
    if (!list.classList.contains('hidden')) { list.classList.add('hidden'); return; }
    const r = await callTool('interpretation_history', { limit: 30 });
    if (r && r.error) { toast(r.error); return; }
    const items = (r && r.data && r.data.history) || [];
    list.innerHTML = '';
    if (!items.length) {
      list.innerHTML = `<div class="sd-meta">${T('itpHistEmpty')}</div>`;
    }
    for (const x of items) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;align-items:center;font-size:11.5px;padding:4px 6px;border:1px solid rgba(125,211,252,.14);border-radius:8px;cursor:pointer';
      const label = document.createElement('span');
      label.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      label.textContent = T('itpHistLabel', { status: x.active ? T('itpHistActive') : T('itpHistArchived'), count: x.entryCount, preview: x.preview || x.id });
      const loadBtn = document.createElement('button');
      loadBtn.className = 'btn sd-btn-mini';
      loadBtn.textContent = T('itpLoadBtn');
      loadBtn.addEventListener('click', async (ev) => { ev.stopPropagation(); await itpLoadRecording(x.id); });
      const expBtn = document.createElement('button');
      expBtn.className = 'btn sd-btn-mini';
      expBtn.textContent = T('itpExpBtn');
      expBtn.addEventListener('click', async (ev) => { ev.stopPropagation(); await itpExportMinutes(x.id); });
      row.appendChild(label);
      row.appendChild(loadBtn);
      row.appendChild(expBtn);
      row.addEventListener('click', () => { navigator.clipboard && navigator.clipboard.writeText(x.id); toast(T('toastItpIdCopied', { id: x.id })); });
      list.appendChild(row);
    }
    list.classList.remove('hidden');
  }

  async function itpLoadRecording(id) {
    const r = await callTool('interpretation_recording', { id });
    if (r && r.error) { toast(r.error); return; }
    const entries = (r && r.data && r.data.entries) || [];
    const src = $('sdItpSource'), tgt = $('sdItpTargetCol');
    if (src) src.innerHTML = '';
    if (tgt) tgt.innerHTML = '';
    for (const e of entries) {
      appendItpRow('source', e.index != null ? e.index : 0, `[${new Date(e.t_ms).toLocaleTimeString('zh-CN', { hour12: false })}] ${e.source}`);
      appendItpRow('target', e.index != null ? e.index : 0, e.translation || '');
    }
    const board = $('sdItpBoard'); if (board) board.style.display = 'grid';
    const hint = $('sdItpHint');
    if (hint) hint.textContent = T('itpReplayHint', { id, count: entries.length, suffix: r.data.active ? T('itpReplayActive') : T('itpReplayArchived') });
  }

  async function itpExportMinutes(id) {
    const r = await callTool('interpretation_minutes', { id, format: 'md' });
    if (r && r.error) { toast(r.error); return; }
    const p = (r && r.data && r.data.path) || '';
    toast(T('toastItpMinutes', { path: p }));
    log('同传', '纪要导出：' + p, 'ok');
  }

  function saveDemoWorkflow() {
    const ta = $('sdDemoJson');
    let w = null;
    try { w = JSON.parse(String(ta && ta.value || '')); } catch (err) {
      toast(T('toastJsonInvalid', { msg: err && err.message ? err.message : T('toastJsonParseFail') }));
      return;
    }
    if (!w) { toast(T('toastNoSaveFlow')); return; }
    if (!Array.isArray(w.actions) && Array.isArray(w.steps)) w.actions = w.steps;
    if (!Array.isArray(w.actions) || !w.actions.length) { toast(T('toastReplayNeedAction')); return; }
    w.name = String(w.name || T('demoDefaultNameShort')).trim() || T('demoDefaultNameShort');
    w.actions = w.actions.slice(0, 40);
    w.savedAt = Date.now();
    const list = loadWorkflows().filter((x) => normalizeGoalText(x.name) !== normalizeGoalText(w.name));
    list.unshift(w);
    saveWorkflows(list);
    // 同步注册为 Skydive 固定流程宏：在目标里输入流程名即可直接回放（支持参数提示）
    const macros = loadMacros().filter((m) => normalizeGoalText(m.goal) !== normalizeGoalText(w.name));
    macros.unshift({ goal: w.name, actions: w.actions, params: w.params || [], savedAt: Date.now(), source: 'demonstration' });
    persistMacros(macros.slice(0, 30));
    state.demo.workflow = null;
    const rev = $('sdDemoReview');
    if (rev) rev.classList.add('hidden');
    const hint = $('sdDemoHint');
    if (hint) hint.textContent = T('toastWfSavedHint', { name: w.name });
    toast(T('toastWfSavedFlow', { name: w.name }));
    log('演示', `已保存 Workflow「${w.name}」（${w.actions.length} 步），并注册为可回放宏`, 'ok');
  }

  function exportDemoSkill() {
    let w = null;
    try { w = JSON.parse(String(($('sdDemoJson') && $('sdDemoJson').value) || '')); } catch (_) {}
    if (!w) { toast(T('toastWfExportNone')); return; }
    if (!Array.isArray(w.actions) && Array.isArray(w.steps)) w.actions = w.steps;
    if (!Array.isArray(w.actions)) { toast(T('toastWfExportNone')); return; }
    w.name = String(w.name || T('demoDefaultNameShort')).trim() || T('demoDefaultNameShort');
    const md = workflowToSkillMarkdown(w);
    try {
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = w.name.replace(/[\\/:*?"<>|]/g, '_') + '.SKILL.md';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { try { a.remove(); URL.revokeObjectURL(url); } catch (_) {} }, 500);
      toast(T('toastSkillExported'));
      log('演示', '已导出 Skill：' + a.download, 'ok');
    } catch (err) {
      toast(T('toastExportFail', { msg: err && err.message ? err.message : T('unknownError') }));
    }
  }

  async function listDemoWorkflows() {
    const list = loadWorkflows();
    if (!list.length) { toast(T('toastWfListEmpty')); return; }
    log('演示', '已保存的流程：' + list.map((w, i) => (i + 1) + '. ' + w.name + '（' + (w.actions || []).length + ' 步）').join('；'), 'info');
    const names = list.map((w, i) => (i + 1) + '. ' + w.name).join('\n');
    const pick = await openPromptDialog({ title: T('wfPickTitle', { names }), value: '1' });
    if (!pick) return;
    let target = null;
    const idx = Number(pick);
    if (Number.isInteger(idx) && idx >= 1 && idx <= list.length) target = list[idx - 1];
    else target = list.find((w) => normalizeGoalText(w.name) === normalizeGoalText(pick));
    if (!target) { toast(T('toastWfNotFound')); return; }
    if (state.running) { toast(T('toastWfBusy')); return; }
    if (els().goal) els().goal.value = target.name;
    log('演示', '准备运行流程：「' + target.name + '」', 'info');
    startSkydive();
  }

  function handleCommand(cmd) {
    if (!cmd || !cmd.type) return;
    switch (cmd.type) {
      case 'stop':
        stopSkydive(T('stStoppedHotkey'));
        break;
      case 'takeover':
        stopSkydive(T('stTakeover'));
        break;
      case 'overlay-invalidated': {
        const st = state.shareTarget || {};
        const sameWin = st.kind === 'window' && Number(st.id) === Number(cmd.window_id);
        if (cmd.reason === 'window-closed' && sameWin) {
          state.shareWindowLost = true;
          renderShareStatus();
          log('共享', '共享窗口已关闭，标注已清除' + (state.running ? '；任务停止，请重新选择窗口后再开始' : ''), 'warn');
          if (state.running) stopSkydive(T('stShareWinClosed'));
        } else if (cmd.reason === 'window-moved') {
          if (sameWin && cmd.bounds) {
            st.bounds = { x: cmd.bounds.x, y: cmd.bounds.y, w: cmd.bounds.w, h: cmd.bounds.h };
            if (cmd.window && cmd.window.name) st.name = cmd.window.name;
            renderShareStatus();
          }
          if (state.running) {
            state.needVisualNext = true;
            if (state.watch) state.watch.last = null;
            const msg = '[窗口变化] 标注绑定的目标窗口已移动，旧标注已清除，请重新观察窗口当前位置后再操作。';
            log('窗口', msg, 'warn');
            addInterjection(msg);
          } else {
            log('窗口', '目标窗口已移动，旧标注已清除', 'info');
          }
        } else if (cmd.reason === 'display-removed' || cmd.reason === 'display-changed') {
          const sameDisp = st.kind === 'display' && String(st.id) === String(cmd.display_id);
          refreshShareSources(true).catch(() => {});
          if (sameDisp) {
            state.needVisualNext = true;
            if (state.running) {
              const msg = '[屏幕变化] 正在共享的屏幕已移除或分辨率变化，请重新观察当前共享屏幕后再操作。';
              log('共享', msg, 'warn');
              addInterjection(msg);
            } else {
              log('共享', '共享屏幕发生变化，请重新选择共享屏幕', 'warn');
            }
          }
        }
        break;
      }
      case 'toggle-pause':
      case 'pause':
      case 'resume':
        if (cmd.type === 'toggle-pause') togglePause();
        else if (cmd.type === 'pause' && !state.paused) togglePause();
        else if (cmd.type === 'resume' && state.paused) togglePause();
        break;
      case 'say':
        resolveDeicticReference(cmd.text).then((t) => addInterjection(t)).catch(() => addInterjection(cmd.text));
        break;
      case 'open-settings': {
        openModal();
        setTimeout(() => {
          const adv = document.querySelector('.sd-adv');
          if (adv) { adv.open = true; try { adv.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (_) {} }
        }, 120);
        break;
      }
      case 'ptt':
        state.stats.ptt = (state.stats.ptt || 0) + 1;
        if (state.voiceBusy) { stopSpeak(); break; }
        stopSpeak();
        if (state.speaking) { state.stats.bargeIns = (state.stats.bargeIns || 0) + 1; }
        setStatus(T('stPttListening'), 'paused');
        log('语音', state.running ? '语音 PTT：开始插话（barge-in）' : '语音 PTT：输入目标', 'info');
        voiceInput(state.running ? 'say' : 'goal', !state.running, { holdToTalk: false });
        break;
      case 'ptt-down':
        if (state.pttMode === 'toggle') break;
        if (state.voiceBusy) break;
        state.stats.ptt = (state.stats.ptt || 0) + 1;
        stopSpeak();
        if (state.speaking) { state.stats.bargeIns = (state.stats.bargeIns || 0) + 1; }
        log('语音', state.running ? '按住说话：开始插话（barge-in）' : '按住说话：输入目标', 'info');
        voiceInput(state.running ? 'say' : 'goal', !state.running, { holdToTalk: true });
        break;
      case 'ptt-up':
        if (state.pttMode === 'toggle' || !state.pttHold) break;
        if (state.pttReleaseTimer) clearTimeout(state.pttReleaseTimer);
        state.pttReleaseTimer = setTimeout(() => {
          state.pttReleaseTimer = null;
          releasePttVoice();
        }, 90);
        break;
      case 'ptt-mode':
        if (cmd.mode === 'toggle' || cmd.mode === 'off') {
          state.pttMode = cmd.mode === 'toggle' ? 'toggle' : 'hold';
          log('语音', cmd.mode === 'toggle' ? '按住说话监听器不可用，已回退为“按一下开始/再按一下结束”' : '语音快捷键不可用', 'warn');
        }
        break;
      default:
        break;
    }
  }

  function bind() {
    applyPlatformCopy();
    bindVoiceConversationMode();
    const btn = $('skydiveBtn');
    const modeChk = $('skydiveModeChk');
    if (modeChk) {
      // 启动回填待命总闸：与首次向导持久化的 prefs.standby（默认 true）对齐，避免后端在聆听而开关显示关
      try {
        const rawPref = localStorage.getItem('astra_onboard_prefs');
        const onboardPref = rawPref ? JSON.parse(rawPref) : null;
        modeChk.checked = !onboardPref || onboardPref.standby !== false;
      } catch (_) { modeChk.checked = true; }
      const syncIcon = () => {
        const d = desktop();
        if (d && d.skydive && typeof d.skydive.iconVisible === 'function') {
          d.skydive.iconVisible(modeChk.checked);
        }
      };
      // 顶栏开关 = 待命总闸：勾选开启后台聆听待命，取消则退出待命并停聆听
      const syncStandby = () => {
        const d = desktop();
        if (d && d.skydive && typeof d.skydive.setVoiceStandby === 'function') {
          d.skydive.setVoiceStandby(Boolean(modeChk.checked));
        }
      };
      const syncEnabled = () => {
        if (btn) btn.disabled = !modeChk.checked;
        if (!modeChk.checked && state.open) closeModal();
        syncIcon();
      };
      modeChk.addEventListener('change', () => {
        if (modeChk.checked) {
          if (btn) btn.disabled = false;
          syncIcon();
          syncStandby();
        } else {
          if (state.open) closeModal();
          syncIcon();
          syncStandby();
        }
      });
      // 启动后按开关初始状态同步一次：默认关 → 按钮禁用、浮窗隐藏
      syncEnabled();
    } else if (btn) {
      btn.disabled = true;
    }
    if (btn) btn.addEventListener('click', () => { if (btn.disabled) return; openModal(); });
    els().close.addEventListener('click', collapsePanel);
    els().start.addEventListener('click', () => startSkydive());
    els().pause.addEventListener('click', togglePause);
    els().stop.addEventListener('click', () => stopSkydive(T('stStoppedManual')));
    els().sayBtn.addEventListener('click', async () => {
      const input = els().sayInput;
      const t = input.value.trim();
      if (!t) return;
      input.value = '';
      const resolved = await resolveDeicticReference(t);
      addInterjection(resolved);
    });
    els().sayInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        els().sayBtn.click();
      }
    });
    const wfBox = $('sdWorkflowSuggestions');
    if (wfBox) {
      wfBox.addEventListener('click', (e) => {
        const saveBtn = e.target && e.target.closest ? e.target.closest('[data-wf-save]') : null;
        if (saveBtn) { saveWorkflowSuggestion(saveBtn.getAttribute('data-wf-save')); return; }
        const dis = e.target && e.target.closest ? e.target.closest('[data-wf-dismiss]') : null;
        if (dis) dismissWorkflowSuggestion(dis.getAttribute('data-wf-dismiss'));
      });
    }
    renderWorkflowSuggestions();
    if (els().clearMacros) {
      els().clearMacros.addEventListener('click', () => {
        try { localStorage.removeItem(MACRO_KEY); } catch (_) {}
        toast(T('toastClearMacros'));
        log('宏', '已清空保存的固定流程宏', 'info');
      });
    }
    const dStart = $('sdDemoStart'), dStop = $('sdDemoStop'), dMine = $('sdDemoMine'), dSave = $('sdDemoSave'), dSkill = $('sdDemoSkill'), dExp = $('sdDemoExport'), dDiscard = $('sdDemoDiscard');
    const perfRun = $('sdPerfRun');
    if (perfRun) perfRun.addEventListener('click', () => runPerfBenchmark());
    const recModeBtn = $('sdRecommendMode');
    if (recModeBtn) recModeBtn.addEventListener('click', () => applyModeRecommendation(true));
    if (els().goal) {
      let recTimer = null;
      els().goal.addEventListener('input', () => {
        if (recTimer) clearTimeout(recTimer);
        recTimer = setTimeout(() => applyModeRecommendation(false), 320);
      });
    }
    const scSave = $('sdShortcutsSave'), scReset = $('sdShortcutsReset');
    if (scSave) scSave.addEventListener('click', async () => {
      const d = desktop();
      const cfg = {
        stop: ($('sdShortcutStop') && $('sdShortcutStop').value.trim()) || 'CommandOrControl+Shift+Space',
        pause: ($('sdShortcutPause') && $('sdShortcutPause').value.trim()) || 'CommandOrControl+Shift+P',
        ptt: ($('sdShortcutPtt') && $('sdShortcutPtt').value.trim()) || 'CommandOrControl+Shift+U',
      };
      if (!d || !d.skydive || typeof d.skydive.setShortcuts !== 'function') { toast(T('toastScUnsupported')); return; }
      try {
        const r = await d.skydive.setShortcuts(cfg);
        const saved = (r && r.config) || cfg;
        fillShortcutInputs(saved);
        refreshShortcutHintFromConfig(saved);
        const reg = r && r.registration;
        if (reg && reg.active) {
          const bad = [];
          if (!reg.stop) bad.push(T('scBadStop'));
          if (!reg.pause) bad.push(T('scBadPause'));
          if (!reg.ptt) bad.push(T('scBadPtt'));
          toast(bad.length ? T('toastScOccupied', { bad: bad.join('、') }) : T('toastScActive'));
        } else {
          toast(T('toastScNextStart'));
        }
        log('快捷键', '已更新全局快捷键配置：' + JSON.stringify(saved), 'info');
      } catch (err) {
        toast(T('toastScSaveFail', { msg: err && err.message ? err.message : err }));
      }
    });
    if (scReset) scReset.addEventListener('click', async () => {
      const d = desktop();
      const defaults = state.shortcutDefaults || { stop: 'CommandOrControl+Shift+Space', pause: 'CommandOrControl+Shift+P', ptt: 'CommandOrControl+Shift+U' };
      fillShortcutInputs(defaults);
      if (d && d.skydive && typeof d.skydive.setShortcuts === 'function') {
        try {
          const r = await d.skydive.setShortcuts(defaults);
          const saved = (r && r.config) || defaults;
          refreshShortcutHintFromConfig(saved);
          toast(T('toastScReset'));
          log('快捷键', '已恢复默认快捷键', 'info');
        } catch (_) {}
      }
    });
    loadShortcutConfigUI();
    const shareSel = $('sdShareSelect'), sharePick = $('sdSharePick'), shareRefresh = $('sdShareRefresh');
    if (shareSel) shareSel.addEventListener('change', () => setShareTargetByKey(shareSel.value));
    if (sharePick) sharePick.addEventListener('click', () => openShareModal());
    if (shareRefresh) shareRefresh.addEventListener('click', () => refreshShareSources(true).then(() => toast(T('toastShareRefresh'))));
    const shareModal = $('sdShareModal');
    if (shareModal) shareModal.addEventListener('click', (e) => { if (e.target === shareModal) closeShareModal(); });
    const shareClose = $('sdShareModalClose');
    if (shareClose) shareClose.addEventListener('click', () => closeShareModal());
    const shareReload = $('sdShareReload');
    if (shareReload) shareReload.addEventListener('click', async () => {
      await refreshShareSources(true);
      renderSharePicker();
    });
    if (dStart) dStart.addEventListener('click', () => demoRecordStart());
    const dNarr = $('sdDemoNarr'), dReplay = $('sdDemoReplay');
    if (dNarr) dNarr.addEventListener('click', () => demoNarrToggle());
    if (dReplay) dReplay.addEventListener('click', () => demoReplay());
    if (dStop) dStop.addEventListener('click', () => demoRecordStop());
    if (dMine) dMine.addEventListener('click', () => listDemoWorkflows());
    if (dSave) dSave.addEventListener('click', () => saveDemoWorkflow());
    if (dSkill) dSkill.addEventListener('click', () => saveDemoSkill());
    if (dExp) dExp.addEventListener('click', () => exportDemoSkill());
    const itpStartBtn = $('sdItpStart'), itpStopBtn = $('sdItpStop'), itpTarget = $('sdItpTarget'), itpSpeak = $('sdItpSpeak');
    if (itpStartBtn) itpStartBtn.addEventListener('click', () => itpStart());
    if (itpStopBtn) itpStopBtn.addEventListener('click', () => itpStop());
    if (itpTarget) itpTarget.addEventListener('change', async () => {
      state.itp.targetLang = itpTarget.value;
      if (state.itp.id) await callTool('interpretation_update', { id: state.itp.id, target_lang: itpTarget.value });
    });
    if (itpSpeak) itpSpeak.addEventListener('change', async () => {
      state.itp.speak = itpSpeak.checked;
      if (state.itp.id) await callTool('interpretation_update', { id: state.itp.id, speak_translation: itpSpeak.checked });
    });
    const itpLive = $('sdItpLive');
    if (itpLive) itpLive.addEventListener('change', () => {
      if (!state.itp.id) { toast(T('toastItpNeedStart')); itpLive.checked = false; return; }
      if (itpLive.checked) { itpListenStart(); log('同传', '常驻监听已开启', 'info'); }
      else { itpListenStop(); log('同传', '常驻监听已停止', 'info'); }
    });
    const itpHistoryBtn = $('sdItpHistoryBtn');
    if (itpHistoryBtn) itpHistoryBtn.addEventListener('click', () => itpToggleHistory());
    if (dDiscard) dDiscard.addEventListener('click', () => {
      state.demo.workflow = null;
      const rev = $('sdDemoReview');
      if (rev) rev.classList.add('hidden');
      const hint = $('sdDemoHint');
      if (hint) hint.textContent = T('demoDiscarded');
    });
    if (els().voiceEngine) els().voiceEngine.addEventListener('change', onVoiceEngineChange);
    if (els().voiceGoal) els().voiceGoal.addEventListener('click', () => voiceInput('goal'));
    if (els().voiceSay) els().voiceSay.addEventListener('click', () => voiceInput('say'));
    if (els().permScreen) els().permScreen.addEventListener('click', () => { const d = desktop(); if (d) d.skydive.openPermission('screen'); });
    if (els().permAx) els().permAx.addEventListener('click', () => { const d = desktop(); if (d) d.skydive.openPermission('accessibility'); });
    if (els().permGrant) els().permGrant.addEventListener('click', async () => {
      const d = desktop();
      if (!d) return;
      const r = await d.skydive.requestScreenPermission();
      log('权限', '系统屏幕录制授权状态：' + (r && r.screen ? r.screen : '未知'), 'info');
      await refreshPermissions();
      if (state.perm && state.perm.screen !== 'granted') {
        setStatus(T('stPermRelaunchHint'), 'warn');
      }
    });
    if (els().permRelaunch) els().permRelaunch.addEventListener('click', () => { const d = desktop(); if (d) d.skydive.relaunch(); });
    if (els().permRecheck) els().permRecheck.addEventListener('click', async () => {
      const st = await refreshPermissions();
      if (permissionsReady(st)) {
        setStatus(T('stPermReady'));
        toast(T('toastPermReady'));
      } else {
        const detail = st ? T('permDetailFail', { screen: screenPermissionOk(st) ? T('permScreenOk') : T('permScreenFail'), ax: st.accessibility ? T('permAxOk') : T('permAxNo') }) : T('permDetailUnknown');
        setStatus(T('stPermNotReady', { detail }), 'warn');
      }
    });
    els().goal.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        startSkydive();
      }
    });
    // 点击遮罩空白处关闭（运行中会先停止）
    els().modal.addEventListener('click', (e) => {
      if (e.target === els().modal) collapsePanel();
    });
    refreshModelInfo();
    bindReplay();
    bindDoctor();
    bindEscapeInterrupt();
    if (desktop()) {
      cmdUnsubscribe = desktop().skydive.onCommand(handleCommand);
      if (typeof desktop().skydive.onVoiceCommand === 'function') {
        voiceCmdUnsubscribe = desktop().skydive.onVoiceCommand(handleVoiceCommand);
      }
      if (typeof desktop().skydive.onVoiceProgress === 'function') {
        desktop().skydive.onVoiceProgress((p) => {
          const tip = els().voiceStatus;
          if (!tip || !p) return;
          if (p.phase === 'downloading') {
            tip.textContent = T('dlModel', { model: p.model === 'turbo' ? T('modelTurbo') : T('modelSmall'), percent: p.percent || 0 });
          } else if (p.phase === 'done') {
            tip.textContent = T('dlDone');
            setTimeout(refreshVoiceEngine, 800);
          } else if (p.phase === 'error') {
            tip.textContent = T('dlFail');
          } else if (p.phase === 'engine') {
            tip.textContent = p.msg || T('dlInstalling');
          }
        });
      }
      if (typeof desktop().skydive.onOpenPanel === 'function') {
        openPanelUnsubscribe = desktop().skydive.onOpenPanel((payload) => {
          // 模式开关已关闭时，忽略主进程的开面板请求，避免面板/图标被重新拉起
          const chk = $('skydiveModeChk');
          if (chk && !chk.checked) return;
          openModal(payload && payload.warning ? payload.warning : '');
        });
      }
      if (typeof desktop().skydive.onLaunch === 'function') {
        desktop().skydive.onLaunch((payload) => {
          if (typeof window.AstraSkydive !== 'undefined' && window.AstraSkydive.launch) window.AstraSkydive.launch(payload && payload.mode, payload && payload.goal);
        });
      }
      void cmdUnsubscribe;
      void voiceCmdUnsubscribe;
      void openPanelUnsubscribe;
    }
    const modelSelect = $('modelSelect');
    if (modelSelect) modelSelect.addEventListener('change', refreshModelInfo);
  }

  // 供主对话 /computer watch|guide|act 入口调用
  window.AstraSkydive = {
    launch(mode, goal) {
      const m = ['watch', 'guide', 'act'].includes(String(mode || '').toLowerCase()) ? String(mode).toLowerCase() : 'act';
      const rm = $('sdRunMode');
      if (rm) rm.value = m === 'watch' ? 'watch' : m === 'guide' ? 'guide' : 'act';
      const g = $('sdGoal');
      if (g && goal) g.value = String(goal);
      openModal();
      if (g && String(goal || '').trim()) {
        setTimeout(() => { startSkydive({}); }, 180);
      } else if (g) {
        g.focus();
      }
    },
    open: openModal,
    start: startSkydive,
    setMode(mode) { const rm = $('sdRunMode'); if (rm && ['act', 'watch', 'guide', 'dry', 'background'].includes(mode)) rm.value = mode; },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }
})();