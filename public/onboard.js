/*
 * Astra 工作台 · 首次启动设置向导
 * 结构参照 Freefall：欢迎 → 模型（Agent）→ 权限 → 语音 → 屏幕范围 → 完成
 * 依赖 app.js 的全局：state / save / allProfiles / activeProfile / postJson / toast / esc
 * 依赖 preload 的 astraDesktop.skydive：permissionStatus / requestScreenPermission / requestMicPermission /
 *   openPermission / relaunch / stt / minimizeMain / onboardingState / completeOnboarding / setVoiceStandby
 */
(function () {
  const PREF_KEY = 'astra_onboard_prefs';
  const STEPS = ['welcome', 'model', 'perms', 'voice', 'screen', 'try', 'done'];
  const prefs = { privateMode: false, speak: true, standby: true, preview: false };
  let cur = 0;
  let ollama = null; // { ok, models:[{name,size}], error }
  let testing = false;
  let pollTimer = null;
  let el = {};
  let obCopilotLogin = { active: false, timer: null, code: '' };

  function stopObCopilotLogin() {
    obCopilotLogin.active = false;
    obCopilotLogin.code = '';
    if (obCopilotLogin.timer) {
      clearTimeout(obCopilotLogin.timer);
      obCopilotLogin.timer = null;
    }
  }

  function $(id) {
    return document.getElementById(id);
  }
  function dsk() {
    return (window.astraDesktop && window.astraDesktop.skydive) || null;
  }
  function loadPrefs() {
    try {
      const raw = localStorage.getItem(PREF_KEY);
      if (!raw) return;
      const p = JSON.parse(raw);
      if (p && typeof p === 'object') {
        prefs.privateMode = Boolean(p.privateMode);
        prefs.speak = p.speak !== false;
        prefs.standby = p.standby !== false;
        prefs.preview = Boolean(p.preview);
      }
    } catch (_) {
      /* ignore */
    }
  }
  function savePrefs() {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
    } catch (_) {
      /* ignore */
    }
  }
  // 把向导里的选择同步到 Skydive 面板的开关上
  function applyPrefs() {
    const pc = $('sdPrivateChk');
    const sc = $('sdSpeakChk');
    if (pc) pc.checked = prefs.privateMode;
    if (sc) sc.checked = prefs.speak;
    const dc = $('sdDryChk');
    if (dc) dc.checked = prefs.preview;
    if (dsk()) dsk().setVoiceStandby(prefs.standby);
  }

  function fmtSize(bytes) {
    if (!bytes) return '';
    return (bytes / 1024 / 1024 / 1024).toFixed(1) + ' GB';
  }

  function profileHint(p) {
    if (!p) return '';
    if (p.type === 'copilot' || p.type === 'github-copilot') return p.apiKey ? T('hintCopilotLogin') : T('hintCopilotNoLogin');
    const local = /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(p.baseUrl || '');
    if (local) return T('hintLocal');
    if (p.apiKey) return T('hintKeyOk');
    return T('hintKeyNo');
  }

  /* ------------------------------ 渲染骨架 ------------------------------ */
  function ensureShell() {
    let mask = $('ob');
    if (mask) return mask;
    mask = document.createElement('div');
    mask.id = 'ob';
    mask.className = 'ob-mask hidden';
    mask.innerHTML =
      '<div class="ob">' +
      '  <div class="ob-brand"><img src="/icon-192.png?v=0.8.2" alt="Astra" /><span>' + T('appName') + '</span></div>' +
      '  <div id="obSteps" class="ob-steps"></div>' +
      '  <div id="obBody" class="ob-body"></div>' +
      '  <div class="ob-foot">' +
      '    <button id="obBack" class="btn ob-ghost">' + T('obBack') + '</button>' +
      '    <div class="ob-foot-right"><button id="obSkip" class="btn ob-ghost">' + T('obSkip') + '</button><button id="obNext" class="btn primary">' + T('continue') + '</button></div>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(mask);
    el = { mask, steps: $('obSteps'), body: $('obBody'), back: $('obBack'), skip: $('obSkip'), next: $('obNext') };
    el.back.addEventListener('click', () => go(cur - 1));
    el.next.addEventListener('click', onNext);
    el.skip.addEventListener('click', () => finish(true));
    return mask;
  }

  function renderSteps() {
    el.steps.innerHTML = STEPS.map((key, i) => {
      const cls = i === cur ? 'ob-step active' : i < cur ? 'ob-step done' : 'ob-step';
      const name = T('obStep_' + key);
      const label = i < cur ? '✓ ' + name : i + 1 + ' · ' + name;
      return '<div class="' + cls + '">' + label + '</div>';
    }).join('');
    const last = cur >= STEPS.length - 1;
    el.back.classList.toggle('hidden', cur === 0 || last);
    el.skip.classList.toggle('hidden', cur === 0 || last);
    el.next.classList.toggle('hidden', last);
    el.next.textContent = cur === STEPS.length - 2 ? T('obNextDone') : T('continue');
  }

  function go(i) {
    if (i < 0 || i >= STEPS.length) return;
    cur = i;
    stopPolling();
    renderSteps();
    if (cur === 0) renderWelcome();
    else if (cur === 1) renderModel();
    else if (cur === 2) renderPerms();
    else if (cur === 3) renderVoice();
    else if (cur === 4) renderScreen();
    else if (cur === 5) renderTry();
    else renderDone();
  }

  async function onNext() {
    if (cur === STEPS.length - 2) return finish(false);
    go(cur + 1);
  }

  /* ------------------------------ 第 0 步：欢迎 ------------------------------ */
  function renderWelcome() {
    const mac = isMacOS();
    const win = isWindowsOS();
    const machine = mac ? T('obMachineMac') : win ? T('obMachineWin') : T('obMachineOther');
    const intro = mac ? T('obIntroMac') : T('obIntroOther', { machine });
    const permDesc = mac ? T('obPermDescMac') : T('obPermDescWin');
    el.body.innerHTML =
      '<h1 class="ob-title">' + T('obWelcomeTitle') + '</h1>' +
      '<p class="ob-sub">' + intro + '</p>' +
      '<div class="ob-cards">' +
      '  <div class="ob-card"><div class="ob-card-ico">' + (typeof window.astraIcon === 'function' ? window.astraIcon('spark') : '') + '</div><div class="ob-card-t">' + T('obCard1Title') + '</div><div class="ob-card-d">' + T('obCard1Desc') + '</div></div>' +
      '  <div class="ob-card"><div class="ob-card-ico">' + (typeof window.astraIcon === 'function' ? window.astraIcon('check') : '') + '</div><div class="ob-card-t">' + T('obCard2Title') + '</div><div class="ob-card-d">' + permDesc + '</div></div>' +
      '  <div class="ob-card"><div class="ob-card-ico">' + (typeof window.astraIcon === 'function' ? window.astraIcon('mic') : '') + '</div><div class="ob-card-t">' + T('obCard3Title') + '</div><div class="ob-card-d">' + T('obCard3Desc') + '</div></div>' +
      '</div>' +
      '<div class="ob-note">' + T('obNoteLocal', { machine }) + '</div>';
  }

  /* ------------------------------ 第 1 步：模型 ------------------------------ */
  function renderModel() {
    const list = allProfiles();
    const active = activeProfile();
    el.body.innerHTML =
      '<h1 class="ob-title">' + T('obModelTitle') + '</h1>' +
      '<p class="ob-sub">' + T('obModelSub') + '</p>' +
      '<div id="obProfiles" class="ob-grid"></div>' +
      '<div id="obEditor"></div>' +
      '<div class="ob-sec"><div class="ob-sec-t">' + T('obOllamaSec') + '</div><div id="obOllama" class="ob-ollama"><span class="ob-muted">' + T('obOllamaDetecting') + '</span></div></div>';
    renderProfiles(list, active);
    renderEditor(active ? active.id : '');
    loadOllama();
  }

  function renderProfiles(list, active) {
    const box = $('obProfiles');
    if (!box) return;
    box.innerHTML = list
      .map((p) => {
        const on = active && p.id === active.id;
        const cls = 'ob-pcard' + (on ? ' on' : '');
        return (
          '<div class="' + cls + '" data-pid="' + esc(p.id) + '">' +
          '  <div class="ob-pcard-n">' + esc(p.name) + '</div>' +
          '  <div class="ob-pcard-m">' + esc(p.model || T('obModelUnfilled')) + '</div>' +
          '  <div class="ob-pcard-s">' + esc(profileHint(p)) + '</div>' +
          '</div>'
        );
      })
      .join('');
    box.querySelectorAll('.ob-pcard').forEach((node) => {
      node.addEventListener('click', () => {
        state.activeProfileId = node.dataset.pid;
        save();
        renderProfiles(list, activeProfile());
        renderEditor(node.dataset.pid);
      });
    });
  }

  async function bindObProxy() {
    const mode = $('obProxyMode'), url = $('obProxyUrl'), user = $('obProxyUser'), pass = $('obProxyPass'), msg = $('obProxyMsg');
    if (!mode) return;
    try {
      const r = await (await fetch('/api/proxy')).json();
      if (r && r.ok) {
        const c = r.configured || {};
        mode.value = c.mode || 'auto';
        url.value = c.url || '';
        user.value = c.user || '';
        pass.placeholder = c.hasPassword ? T('obProxySavedPwd') : T('obProxyNeed407');
        if (msg) msg.textContent = r.effective ? T('obProxyEffective', { host: r.effective.host, source: r.effective.source }) : T('obProxyDirect');
      }
    } catch (_) { /* 服务未就绪时静默 */ }
    const saveProxy = async () => {
      const patch = { mode: mode.value, url: url.value.trim(), user: user.value.trim() };
      if (pass.value) patch.password = pass.value;
      const r = await postJson('/api/proxy', patch);
      if (r && r.ok) {
        pass.value = '';
        pass.placeholder = T('obProxySavedPwd');
        if (msg) { msg.className = 'ob-test ok'; msg.textContent = T('obProxyOk'); }
        return true;
      }
      if (msg) { msg.className = 'ob-test err'; msg.textContent = '✗ ' + ((r && r.error) || T('obProxySaveFail')); }
      return false;
    };
    $('obProxySave').addEventListener('click', saveProxy);
    $('obProxyTest').addEventListener('click', async () => {
      if (!(await saveProxy())) return;
      if (msg) { msg.className = 'ob-test'; msg.textContent = T('obProxyTesting'); }
      const r = await postJson('/api/proxy/test', {});
      if (msg) {
        msg.className = 'ob-test ' + (r && r.ok ? 'ok' : 'err');
        msg.textContent = r && r.ok ? '✓ ' + (r.detail || T('obProxyOk2')) : '✗ ' + ((r && (r.error || r.detail)) || T('obProxyFail'));
      }
    });
  }

  function renderEditor(pid) {
    const box = $('obEditor');
    if (!box) return;
    stopObCopilotLogin();
    const p = allProfiles().find((x) => x.id === pid);
    if (!p) {
      box.innerHTML = '';
      return;
    }
    const isCopilot = p.type === 'copilot' || p.type === 'github-copilot';
    box.innerHTML =
      '<div class="ob-editor">' +
      '  <div class="ob-editor-t">' + T('obEditorTitle', { name: esc(p.name) }) + '<span class="ob-muted">' + (isCopilot ? T('obEditorCopilotNote') : T('obEditorKeyNote')) + '</span></div>' +
      '  <div class="ob-form">' +
      '    <label>' + T('obPfModel') + '<input id="obPfModel" value="' + esc(p.model || '') + '" placeholder="' + (isCopilot ? T('obPfModelExCopilot') : T('obPfModelExOpen')) + '" /></label>' +
      (isCopilot ? '' : '    <label>Base URL<input id="obPfUrl" value="' + esc(p.baseUrl || '') + '" placeholder="https://…" /></label>') +
      '    <label class="wide">' + (isCopilot ? T('obPfKeyCopilot') : T('obPfKeyApi')) + '<input id="obPfKey" type="password" value="' + esc(p.apiKey || '') + '" placeholder="' + (isCopilot ? T('obPfKeyCopilotPh') : T('obPfKeyPh')) + '" /></label>' +
      '  </div>' +
      (isCopilot
        ? '  <div class="ob-editor-btns"><button id="obCopilotLogin" class="btn primary">' + T('copilotLogin') + '</button><span id="obCopilotRes" class="ob-test"></span></div>' +
          '  <div id="obCopilotDevice" class="ob-cmd hidden" style="margin-top:8px"></div>' +
          '  <details class="ob-proxy" style="margin-top:8px"><summary class="ob-muted">' + T('obProxySummary') + '</summary>' +
          '    <div class="ob-form">' +
          '      <label>' + T('obProxyMode') + '<select id="obProxyMode"><option value="auto">' + T('obProxyModeAuto') + '</option><option value="manual">' + T('obProxyModeManual') + '</option><option value="direct">' + T('obProxyModeDirect') + '</option></select></label>' +
          '      <label>' + T('obProxyUrlLabel') + '<input id="obProxyUrl" placeholder="http://proxy.corp.com:8080" /></label>' +
          '      <label>' + T('obProxyUserLabel') + '<input id="obProxyUser" placeholder="' + T('obProxyUserPh') + '" /></label>' +
          '      <label>' + T('obProxyPassLabel') + '<input id="obProxyPass" type="password" placeholder="' + T('obProxyNeed407') + '" /></label>' +
          '    </div>' +
          '    <div class="ob-editor-btns"><button id="obProxySave" class="btn">' + T('obProxySave') + '</button><button id="obProxyTest" class="btn">' + T('obProxyTest') + '</button><span id="obProxyMsg" class="ob-test"></span></div>' +
          '  </details>' +
          '  <div class="ob-muted" style="margin-top:6px">' + T('obCopilotNote') + '</div>'
        : '') +
      '  <label class="ob-chk"><input id="obPfVision" type="checkbox"' + (p.vision !== false ? ' checked' : '') + '/> ' + T('obVision') + '</label>' +
      '  <div class="ob-editor-btns"><button id="obPfTest" class="btn">' + T('obPfTest') + '</button><span id="obPfTestRes" class="ob-test"></span></div>' +
      '</div>';
    const bind = (id, key) => {
      const input = $(id);
      if (!input) return;
      input.addEventListener('input', () => {
        p[key] = input.value.trim();
        save();
      });
    };
    bind('obPfModel', 'model');
    bind('obPfUrl', 'baseUrl');
    bind('obPfKey', 'apiKey');
    $('obPfVision').addEventListener('change', (e) => {
      p.vision = e.target.checked;
      save();
    });
    $('obPfTest').addEventListener('click', () => testProfile(p));
    if (isCopilot) {
      const loginBtn = $('obCopilotLogin');
      const loginMsg = $('obCopilotRes');
      const devBox = $('obCopilotDevice');
      bindObProxy();
      loginBtn.addEventListener('click', async () => {
        if (obCopilotLogin.active) return;
        stopObCopilotLogin();
        obCopilotLogin.active = true;
        loginBtn.disabled = true;
        loginMsg.textContent = T('obCopilotGettingCode');
        loginMsg.className = 'ob-test';
        try {
          const d = await postJson('/api/copilot/device', {});
          if (!d || !d.ok) throw new Error((d && d.error) || T('obCopilotCodeFail'));
          if (!obCopilotLogin.active) return;
          obCopilotLogin.code = d.device_code;
          devBox.classList.remove('hidden');
          devBox.innerHTML =
            T('obCopilotCode') + '：<code>' + esc(d.user_code) + '</code> ' +
            '<a href="' + esc(d.verification_uri_complete || d.verification_uri || 'https://github.com/login/device') + '" target="_blank" rel="noopener">' + T('obCopilotOpenPage') + '</a>' +
            '<div class="ob-muted" style="margin-top:6px">' + T('obCopilotDeviceHint') + '</div>';
          loginMsg.textContent = T('obCopilotWaiting');
          const deadline = Date.now() + (Number(d.expires_in) || 900) * 1000;
          let interval = Math.max(2, Number(d.interval) || 5);
          const code = d.device_code;
          const tick = async () => {
            if (!obCopilotLogin.active || obCopilotLogin.code !== code) return;
            if (Date.now() > deadline) {
              stopObCopilotLogin();
              loginBtn.disabled = false;
              loginMsg.textContent = T('obCopilotExpired');
              loginMsg.className = 'ob-test err';
              return;
            }
            try {
              const r = await postJson('/api/copilot/poll', { device_code: code });
              if (!obCopilotLogin.active || obCopilotLogin.code !== code) return;
              if (!r || !r.ok) throw new Error((r && r.error) || T('obCopilotAuthFail'));
              if (r.status === 'authorized') {
                p.apiKey = String(r.token || '');
                p.baseUrl = '';
                save();
                const keyInput = $('obPfKey');
                if (keyInput) keyInput.value = p.apiKey;
                stopObCopilotLogin();
                loginBtn.disabled = false;
                loginBtn.textContent = T('copilotRelogin');
                loginMsg.textContent = T('obCopilotLoggedIn');
                loginMsg.className = 'ob-test ok';
                devBox.classList.add('hidden');
                toast(T('obCopilotAuthToast'));
                return;
              }
              if (r.status === 'pending') {
                interval = Math.max(2, Number(r.interval) || interval);
                obCopilotLogin.timer = setTimeout(tick, interval * 1000);
                return;
              }
              throw new Error(T('copilotUnknownStatus'));
            } catch (err) {
              if (!obCopilotLogin.active || obCopilotLogin.code !== code) return;
              stopObCopilotLogin();
              loginBtn.disabled = false;
              loginMsg.textContent = '✗ ' + String((err && err.message) || err).slice(0, 120);
              loginMsg.className = 'ob-test err';
            }
          };
          obCopilotLogin.timer = setTimeout(tick, interval * 1000);
        } catch (err) {
          stopObCopilotLogin();
          loginBtn.disabled = false;
          loginMsg.textContent = '✗ ' + String((err && err.message) || err).slice(0, 120);
          loginMsg.className = 'ob-test err';
        }
      });
    }
  }

  async function testProfile(p) {
    const out = $('obPfTestRes');
    if (!out || testing) return;
    const isCopilot = p.type === 'copilot' || p.type === 'github-copilot';
    if (isCopilot && !p.apiKey) {
      out.textContent = T('obNeedCopilotLogin');
      out.className = 'ob-test err';
      return;
    }
    const local = /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(p.baseUrl || '');
    if (!isCopilot && !local && !p.apiKey) {
      out.textContent = T('obNeedKey');
      out.className = 'ob-test err';
      return;
    }
    testing = true;
    out.textContent = T('obConnecting');
    out.className = 'ob-test';
    const t0 = Date.now();
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 30000);
      const data = await postJson(
        '/api/llm',
        {
          provider: { type: p.type, baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model, maxTokens: p.maxTokens, vision: p.vision },
          messages: [{ role: 'user', content: '只回复两个字母：OK' }],
        },
        ctrl.signal,
      );
      clearTimeout(timer);
      if (data && data.error) throw new Error(String(data.error));
      const text = data && (data.text || data.content) ? String(data.text || data.content).trim() : 'OK';
      out.textContent = '✓ ' + (Date.now() - t0) + ' ms · ' + text.slice(0, 40);
      out.className = 'ob-test ok';
    } catch (e) {
      out.textContent = '✗ ' + String((e && e.message) || e).slice(0, 120);
      out.className = 'ob-test err';
    } finally {
      testing = false;
    }
  }

  async function loadOllama() {
    const box = $('obOllama');
    if (!box) return;
    if (!ollama) {
      try {
        ollama = await fetch('/api/ollama/models').then((r) => r.json());
      } catch (e) {
        ollama = { ok: false, error: (e && e.message) || String(e), models: [] };
      }
    }
    if (!box) return;
    if (!ollama.ok) {
      box.innerHTML =
        '<div class="ob-muted">' + T('obNoOllama') + '</div>' +
        '<div class="ob-cmd">' + T('obNoOllamaCmd') + '</div><button id="obOllamaRetry" class="btn ob-sm">' + T('obOllamaRetry') + '</button>';
    } else if (!ollama.models.length) {
      box.innerHTML =
        '<div class="ob-muted">' + T('obOllamaEmpty') + '</div>' +
        '<div class="ob-cmd">' + T('obOllamaEmptyCmd') + '</div><button id="obOllamaRetry" class="btn ob-sm">' + T('obOllamaRetry') + '</button>';
    } else {
      box.innerHTML =
        '<div class="ob-ollama-list">' +
        ollama.models
          .map(
            (m) =>
              '<div class="ob-ollama-item"><span class="ob-ollama-n">' + esc(m.name) + '</span><span class="ob-muted">' + fmtSize(m.size) + '</span>' +
              '<button class="btn ob-sm" data-use="' + esc(m.name) + '">' + T('obUse') + '</button></div>',
          )
          .join('') +
        '</div>' +
        '<div class="ob-muted">' + T('obOllamaNote') + '</div>';
      box.querySelectorAll('[data-use]').forEach((b) =>
        b.addEventListener('click', () => {
          useOllama(b.dataset.use);
        }),
      );
    }
    const retry = $('obOllamaRetry');
    if (retry)
      retry.addEventListener('click', () => {
        ollama = null;
        loadOllama();
      });
  }

  function useOllama(modelName) {
    let p = state.profiles.find((x) => x.id === 'pf_ollama');
    if (!p) {
      p = { id: 'pf_ollama', name: T('obOllamaName'), type: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: modelName, maxTokens: '', vision: true };
      state.profiles.push(p);
    }
    p.model = modelName;
    p.vision = true;
    state.activeProfileId = p.id;
    save();
    toast(T('obToastOllama', { model: modelName }));
    renderProfiles(allProfiles(), p);
    renderEditor(p.id);
    testProfile(p);
  }

  /* ------------------------------ 第 2 步：权限 ------------------------------ */
  function rowHtml(key, title, desc) {
    return (
      '<div class="ob-row" id="obRow_' + key + '">' +
      '  <div class="ob-row-main"><div class="ob-row-t">' + title + '</div><div class="ob-row-d">' + desc + '</div></div>' +
      '  <div class="ob-row-status" id="obSt_' + key + '"><span class="ob-muted">' + T('obDetecting') + '</span></div>' +
      '  <div class="ob-row-btns" id="obBtns_' + key + '"></div>' +
      '</div>'
    );
  }

  function renderPerms() {
    if (isWindowsOS()) {
      el.body.innerHTML =
        '<h1 class="ob-title">' + T('obPermTitle') + '</h1>' +
        '<p class="ob-sub">' + T('obPermSubWin') + '</p>' +
        '<div class="ob-rows">' +
        rowHtml('ax', T('obWinAxT'), T('obWinAxD')) +
        rowHtml('screen', T('obWinScreenT'), T('obWinScreenD')) +
        rowHtml('mic', T('obWinMicT'), T('obWinMicD')) +
        rowHtml('browser', T('obWinBrowserT'), T('obWinBrowserD')) +
        '</div>' +
        '<div class="ob-note">' + T('obPermNoteWin') + '</div>';
      refreshPerms();
      return;
    }
    el.body.innerHTML =
      '<h1 class="ob-title">' + T('obPermTitleMac') + '</h1>' +
      '<p class="ob-sub">' + T('obPermSubMac') + '</p>' +
      '<div class="ob-rows">' +
      rowHtml('ax', T('obMacAxT'), T('obMacAxD')) +
      rowHtml('screen', T('obMacScreenT'), T('obMacScreenD')) +
      rowHtml('mic', T('obMacMicT'), T('obMacMicD')) +
      rowHtml('browser', T('obMacBrowserT'), T('obMacBrowserD')) +
      '</div>' +
      '<div id="obBrowserGuide" class="ob-muted" style="margin-top:8px;line-height:1.6"></div>' +
      '<div class="ob-note" style="margin-top:10px;line-height:1.6">' + T('obAutomationNote') + '<button id="obAutomationOpen" class="btn ob-sm" style="margin-left:6px">' + T('obAutomationOpen') + '</button></div>' +
      '<div class="ob-perm-foot"><button id="obPermRecheck" class="btn">' + T('obPermRecheck') + '</button><button id="obPermRelaunch" class="btn">' + T('obPermRelaunch') + '</button><span id="obPermMsg" class="ob-muted"></span></div>';
    $('obPermRecheck').addEventListener('click', refreshPerms);
    $('obPermRelaunch').addEventListener('click', () => dsk() && dsk().relaunch());
    const autoBtn = $('obAutomationOpen');
    if (autoBtn) autoBtn.addEventListener('click', () => { const d = dsk(); if (d) d.openPermission('automation'); });
    refreshPerms();
    stopPolling();
    pollTimer = setInterval(refreshPerms, 2500);
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  function setStatus(key, ok, text) {
    const node = $('obSt_' + key);
    if (node) node.innerHTML = '<span class="ob-badge ' + (ok ? 'ok' : 'no') + '">' + text + '</span>';
  }
  function setBtns(key, html) {
    const node = $('obBtns_' + key);
    if (node) {
      node.innerHTML = html;
      node.querySelectorAll('button').forEach((b) => {
        b.addEventListener('click', () => {
          const act = b.dataset.act;
          const d = dsk();
          if (!d) return;
          if (act === 'open') d.openPermission(b.dataset.kind);
          else if (act === 'req-screen') d.requestScreenPermission().then(refreshPerms);
          else if (act === 'req-mic') d.requestMicPermission().then(refreshPerms);
          else if (act === 'relaunch') d.relaunch();
        });
      });
    }
  }

  async function refreshPerms() {
    const d = dsk();
    if (!d || cur !== 2) return;
    let s;
    try {
      s = await d.permissionStatus();
    } catch (_) {
      return;
    }
    if (cur !== 2) return;
    if (s.platform !== 'darwin') {
      ['ax', 'screen', 'mic', 'browser'].forEach((k) => {
        setStatus(k, true, k === 'browser' ? T('obNoAuthNeeded') : T('obReady'));
        setBtns(k, '');
      });
      return;
    }
    // 辅助功能
    const axOk = Boolean(s.accessibility);
    setStatus('ax', axOk, axOk ? T('granted') : T('notGranted'));
    setBtns('ax', axOk ? '' : '<button class="btn ob-sm" data-act="open" data-kind="accessibility">' + T('obOpenSetting') + '</button>');
    // 屏幕录制：TCC 状态 + 真实截图测试
    const screenOk = s.screen === 'granted' && s.functionalScreen !== false;
    setStatus('screen', screenOk, screenOk ? T('granted') : s.screen === 'not-determined' ? T('notGranted') : s.functionalScreen === false ? T('obNeedRelaunch') : T('notGranted'));
    let sBtn = '';
    if (s.screen === 'not-determined') sBtn = '<button class="btn ob-sm" data-act="req-screen">' + T('obReqPermission') + '</button>';
    else if (!screenOk) sBtn = '<button class="btn ob-sm" data-act="open" data-kind="screen">' + T('obOpenSetting') + '</button>';
    setBtns('screen', sBtn);
    // 麦克风
    const micOk = s.microphone === 'granted';
    setStatus('mic', micOk, micOk ? T('granted') : T('notGranted'));
    let mBtn = '';
    if (s.microphone === 'not-determined') mBtn = '<button class="btn ob-sm" data-act="req-mic">' + T('obReqPermission') + '</button>';
    else if (!micOk) mBtn = '<button class="btn ob-sm" data-act="open" data-kind="microphone">' + T('obOpenSetting') + '</button>';
    setBtns('mic', mBtn);

    const msg = $('obPermMsg');
    if (msg) {
      const allOk = axOk && screenOk && micOk;
      msg.textContent = allOk ? T('obPermAllOk') : T('obPermMsgAfter');
    }
    refreshBrowserChannel();
  }

  // 浏览器网页通道（可选）：单独探测，不进 2.5s 轮询，避免重复截图/脚本注入
  async function refreshBrowserChannel() {
    if (cur !== 2) return;
    const guide = $('obBrowserGuide');
    try {
      const res = await fetch('/api/diagnostics?deep=1');
      const diag = await res.json();
      if (cur !== 2) return;
      const bc = diag && diag.checks && diag.checks.browserChannel;
      if (!bc || bc.skipped) {
        setStatus('browser', true, bc && bc.reason ? T('obNoBrowser') : T('obNotDetected'));
        setBtns('browser', '');
        if (guide) guide.textContent = '';
      } else if (bc.ok) {
        setStatus('browser', true, T('obChannelOk'));
        setBtns('browser', '');
        if (guide) guide.textContent = bc.title ? T('obBrowserCurrent', { title: bc.title }) : '';
      } else {
        setStatus('browser', false, T('notGranted'));
        setBtns('browser', '');
        if (guide) guide.textContent = bc.guide || bc.reason || '';
      }
    } catch (_) {
      setStatus('browser', true, T('obSkip'));
      setBtns('browser', '');
    }
  }

  /* ------------------------------ 第 3 步：语音 ------------------------------ */
  let vsState = null; // voiceStatus() 返回值
  let vsProgress = null; // 模型下载/引擎安装进度
  let vsBusy = false;

  function voiceProgressText() {
    if (!vsProgress) return '';
    if (vsProgress.phase === 'engine') return vsProgress.msg || T('voiceProgressMsg');
    return '';
  }

  function renderVoice() {
    const mac = isMacOS();
    const voiceIntro = mac ? T('obVoiceIntroMac') : T('obVoiceIntroWin', { os: osDisplayName() });
    el.body.innerHTML =
      '<h1 class="ob-title">' + T('obVoiceTitle') + '</h1>' +
      '<p class="ob-sub">' + voiceIntro + '</p>' +
      '<div id="obEngineWarn"></div>' +
      '<div id="obVoiceList" class="ob-rows"><div class="ob-muted">' + T('obVoiceDetecting') + '</div></div>' +
      '<div class="ob-row ob-vtest">' +
      '  <div class="ob-row-main"><div class="ob-row-t">' + T('obTryTitle') + '</div><div class="ob-row-d">' + T('obTryDesc') + '</div></div>' +
      '  <div class="ob-row-status"><span id="obMicRes" class="ob-test"></span></div>' +
      '  <div class="ob-row-btns"><button id="obMicTest" class="btn ob-sm">' + T('obMicTest') + '</button></div>' +
      '</div>' +
      '<label class="ob-chk ob-big"><input id="obStandby" type="checkbox"' + (prefs.standby ? ' checked' : '') + '/><span><b>' + T('obStandby') + '</b><br /><span class="ob-muted">' + T('obStandbyDesc') + '</span></span></label>' +
      '<label class="ob-chk ob-big"><input id="obSpeak" type="checkbox"' + (prefs.speak ? ' checked' : '') + '/><span><b>' + T('obSpeak') + '</b><br /><span class="ob-muted">' + T('obSpeakDesc') + '</span></span></label>';
    $('obStandby').addEventListener('change', (e) => {
      prefs.standby = e.target.checked;
    });
    $('obSpeak').addEventListener('change', (e) => {
      prefs.speak = e.target.checked;
    });
    $('obMicTest').addEventListener('click', runMicTest);
    refreshVoice(true);
  }

  async function runMicTest() {
    const out = $('obMicRes');
    const d = dsk();
    if (!d || !out) return;
    out.textContent = T('obListening');
    out.className = 'ob-test';
    try {
      const r = await d.stt(3);
      const text = r && r.text ? String(r.text).trim() : '';
      if (text) {
        out.textContent = T('obHeard', { text: text.slice(0, 40) });
        out.className = 'ob-test ok';
      } else if (r && r.error) {
        // 后端诊断（麦克风无信号 / 语言包缺失 / 权限被拒等）原样透出，别只说"没听到"
        // 显示前清理乱码替换符（后端已做多编码兜底，这里是最后一道保险）
        out.textContent = '✗ ' + String(r.error).replace(/\uFFFD+/g, '').slice(0, 220);
        out.className = 'ob-test err';
      } else {
        out.textContent = T('obNoHeard');
        out.className = 'ob-test err';
      }
    } catch (e) {
      out.textContent = '✗ ' + String((e && e.message) || e).slice(0, 100);
      out.className = 'ob-test err';
    }
  }

  async function refreshVoice(showLoading) {
    const d = dsk();
    if (!d || cur !== 3) return;
    try {
      const st = await d.voiceStatus();
      if (cur !== 3) return;
      vsState = st;
      renderVoiceRows();
    } catch (e) {
      const box = $('obVoiceList');
      if (box) box.innerHTML = '<div class="ob-muted">' + T('obVoiceEngineFail', { err: esc(String((e && e.message) || e)) }) + '</div>';
    }
  }

  function voiceRowBadge(active, installedLabel, notInstalledLabel) {
    if (active) return '<span class="ob-badge on">' + T('obActive') + '</span>';
    if (installedLabel) return '<span class="ob-badge ok">' + installedLabel + '</span>';
    return '<span class="ob-badge no">' + notInstalledLabel + '</span>';
  }

  function renderVoiceRows() {
    const box = $('obVoiceList');
    const warnBox = $('obEngineWarn');
    if (!box || !vsState) return;
    const st = vsState;
    const binOk = Boolean(st.bin && st.bin.ok);
    const isMac = st.platform === 'darwin';
    if (warnBox) {
      if (isMac && !binOk) {
        const installing = vsProgress && vsProgress.phase === 'engine';
        warnBox.innerHTML =
          '<div class="ob-note ob-warn"><b>' + T('obWhisperNotInstalled') + '</b>' +
          (installing
            ? '<div class="ob-engine-msg">' + esc(vsProgress.msg || T('obInstalling')) + '</div>'
            : '<button id="obInstallWhisper" class="btn ob-sm">' + T('obInstallWhisper') + '</button><span class="ob-muted"> ' + T('obWhisperCmd') + '</span>') +
          '</div>';
        const ib = $('obInstallWhisper');
        if (ib) ib.addEventListener('click', installWhisperEngine);
      } else {
        warnBox.innerHTML = '';
      }
    }

    const localEngineName = isMac ? T('obEngineApple') : st.platform === 'win32' ? T('obEngineWin') : T('obEngineSys');
    const localEngineDesc = isMac ? T('obEngineAppleDesc') : st.platform === 'win32' ? T('obEngineWinDesc') : T('obEngineSysDesc');
    const appleActive = !isMac || st.engine !== 'whisper';
    let html = '';
    // 系统本机识别
    html +=
      '<div class="ob-row ob-vrow" data-id="apple">' +
      '  <div class="ob-row-main"><div class="ob-row-t">' + localEngineName + ' <span class="ob-vtag">' + T('obSysTag') + '</span></div><div class="ob-row-d">' + localEngineDesc + ' · ' + T('obEngineDescTail') + '</div></div>' +
      '  <div class="ob-row-status">' + (appleActive ? '<span class="ob-badge on">' + T('obActive') + '</span>' : '<span class="ob-badge ok">' + T('obReady') + '</span>') + '</div>' +
      '  <div class="ob-row-btns">' + (appleActive ? '' : '<button class="btn ob-sm" data-use="apple">' + T('obUse') + '</button>') + '</div>' +
      '</div>';
    // Whisper 模型（仅 macOS 展示）
    if (isMac) {
      for (const m of st.models || []) {
        const active = st.engine === 'whisper' && st.whisperModel === m.id;
        const dl = vsProgress && vsProgress.phase === 'downloading' && vsProgress.model === m.id ? vsProgress : null;
        const downloadingAny = vsProgress && vsProgress.phase === 'downloading';
        let status = '';
        let btns = '';
        if (dl) {
          status = '<span class="ob-muted">' + (dl.percent || 0) + '%</span>';
          btns = '<div class="ob-progress"><div class="ob-progress-bar" style="width:' + Math.max(2, dl.percent || 0) + '%"></div></div>';
        } else if (m.installed) {
          status = active ? '<span class="ob-badge on">' + T('obActive') + '</span>' : '<span class="ob-badge ok">' + T('whisperInstalled') + '</span>';
          btns = active ? '' : '<button class="btn ob-sm" data-use="whisper:' + m.id + '">' + T('obUse') + '</button>';
        } else {
          status = '<span class="ob-badge no">' + T('obNotDownloaded') + '</span>';
          const dis = !binOk || downloadingAny || vsBusy ? ' disabled' : '';
          btns = '<button class="btn ob-sm" data-dl="' + m.id + '"' + dis + '>' + T('obDownload', { size: esc(m.sizeLabel) }) + '</button>';
        }
        html +=
          '<div class="ob-row ob-vrow' + (active ? ' on' : '') + '" data-id="' + m.id + '">' +
          '  <div class="ob-row-main"><div class="ob-row-t">' + esc(m.name) + ' <span class="ob-vtag">whisper.cpp</span></div><div class="ob-row-d">' + esc(m.desc) + ' · ' + esc(m.sizeLabel) + '</div></div>' +
          '  <div class="ob-row-status">' + status + '</div>' +
          '  <div class="ob-row-btns">' + btns + '</div>' +
          '</div>';
      }
    }
    box.innerHTML = html;
    box.querySelectorAll('[data-use]').forEach((b) =>
      b.addEventListener('click', () => {
        const v = b.dataset.use;
        if (v === 'apple') selectVoiceEngine({ engine: 'apple' });
        else selectVoiceEngine({ engine: 'whisper', whisperModel: v.split(':')[1] });
      }),
    );
    box.querySelectorAll('[data-dl]').forEach((b) =>
      b.addEventListener('click', () => downloadWhisperModel(b.dataset.dl)),
    );
  }

  async function selectVoiceEngine(patch) {
    const d = dsk();
    if (!d || vsBusy) return;
    vsBusy = true;
    try {
      const r = await d.voiceSet(patch);
      if (r && r.status) vsState = r.status;
      if (r && !r.ok) toast((r && r.error) || T('obToastSwitchFail'));
      else toast(patch.engine === 'whisper' ? T('obToastEngineWhisper') : T('obToastEngineApple'));
      if (cur === 3) renderVoiceRows();
    } finally {
      vsBusy = false;
    }
  }

  async function downloadWhisperModel(id) {
    const d = dsk();
    if (!d || vsBusy) return;
    vsBusy = true;
    vsProgress = { phase: 'downloading', model: id, percent: 0 };
    if (cur === 3) renderVoiceRows();
    try {
      const r = await d.whisperDownload(id);
      if (r && r.status) vsState = r.status;
      if (r && r.ok) {
        vsProgress = null;
        toast(T('obToastModelDone'));
        // 下载完自动切到 Whisper
        const sr = await d.voiceSet({ engine: 'whisper', whisperModel: id });
        if (sr && sr.status) vsState = sr.status;
      } else {
        vsProgress = null;
        toast((r && r.error) || T('obToastModelFail'));
      }
    } catch (e) {
      vsProgress = null;
      toast(T('obToastModelFailDetail', { err: String((e && e.message) || e).slice(0, 80) }));
    } finally {
      vsBusy = false;
      if (cur === 3) renderVoiceRows();
    }
  }

  async function installWhisperEngine() {
    const d = dsk();
    if (!d || vsBusy) return;
    vsBusy = true;
    vsProgress = { phase: 'engine', msg: T('obEngineInstalling') };
    if (cur === 3) renderVoiceRows();
    try {
      const r = await d.whisperInstallEngine();
      vsProgress = null;
      if (r && r.status) vsState = r.status;
      if (r && r.ok) toast(T('obToastEngineOk'));
      else toast((r && r.error) || T('obToastInstallFail'));
    } catch (e) {
      vsProgress = null;
      toast(T('obToastInstallFailDetail', { err: String((e && e.message) || e).slice(0, 80) }));
    } finally {
      vsBusy = false;
      if (cur === 3) renderVoiceRows();
    }
  }

  // 主进程推送的下载 / 安装进度（全局订阅一次）
  function onVoiceProgress(p) {
    if (!p) return;
    if (p.phase === 'downloading') {
      vsProgress = p;
    } else if (p.phase === 'engine') {
      vsProgress = { phase: 'engine', msg: p.msg || T('obInstalling') };
    } else if (p.phase === 'done' || p.phase === 'error') {
      vsProgress = null;
    }
    if (cur === 3) renderVoiceRows();
  }

  /* ------------------------------ 第 4 步：屏幕范围 ------------------------------ */
  function renderScreen() {
    const p = activeProfile();
    el.body.innerHTML =
      '<h1 class="ob-title">' + T('obScreenTitle') + '</h1>' +
      '<p class="ob-sub">' + T('obScreenSub', { name: esc(p ? p.name : T('obScreenWholeWho')), model: esc(p ? p.model : '') }) + '</p>' +
      '<div class="ob-cards ob-two">' +
      '  <div class="ob-card ob-pick' + (prefs.privateMode ? '' : ' on') + '" data-v="0"><div class="ob-card-ico">' + (typeof window.astraIcon === 'function' ? window.astraIcon('monitor') : '') + '</div><div class="ob-card-t">' + T('obScreenWhole') + '</div><div class="ob-card-d">' + T('obScreenWholeDesc') + '</div></div>' +
      '  <div class="ob-card ob-pick' + (prefs.privateMode ? ' on' : '') + '" data-v="1"><div class="ob-card-ico">' + (typeof window.astraIcon === 'function' ? window.astraIcon('check') : '') + '</div><div class="ob-card-t">' + T('obScreenWin') + '</div><div class="ob-card-d">' + T('obScreenWinDesc') + '</div></div>' +
      '</div>' +
      '<div class="ob-note">' + T('obScreenNote') + '</div>';
    el.body.querySelectorAll('.ob-pick').forEach((node) => {
      node.addEventListener('click', () => {
        prefs.privateMode = node.dataset.v === '1';
        el.body.querySelectorAll('.ob-pick').forEach((n) => n.classList.toggle('on', n === node));
      });
    });
  }

  /* ------------------------------ 完成 ------------------------------ */
  function finish(skipped) {
    clearDemo();
    applyPrefs();
    savePrefs();
    stopPolling();
    if (!activeProfile()) {
      state.activeProfileId = allProfiles()[0] && allProfiles()[0].id;
      save();
    }
    if (dsk()) dsk().completeOnboarding();
    go(STEPS.length - 1);
  }

  /* ------------------------------ 第 5 步：安全地试一试 ------------------------------ */
  let demoTimer = [];
  function clearDemo() {
    demoTimer.forEach((t) => clearTimeout(t));
    demoTimer = [];
  }
  function later(fn, ms) {
    demoTimer.push(setTimeout(fn, ms));
  }

  function renderTry() {
    clearDemo();
    el.body.innerHTML =
      '<h1 class="ob-title">' + T('obTryTitle2') + '</h1>' +
      '<p class="ob-sub">' + T('obTrySub') + '</p>' +
      '<div class="ob-practice">' +
      '  <div id="obPracWin" class="ob-practice-win">' +
      '    <div class="ob-practice-bar"><span class="ob-dot r"></span><span class="ob-dot y"></span><span class="ob-dot g"></span><b>' + T('obPracTitle') + '</b></div>' +
      '    <div class="ob-practice-row"><div id="obPracInput" class="ob-practice-input"><span id="obPracText"></span><span class="ob-caret"></span></div><button id="obPracBtn" class="ob-practice-btn">' + T('obPracSearch') + '</button></div>' +
      '    <div id="obPracRes" class="ob-practice-res"></div>' +
      '    <div id="obMarker" class="ob-marker hidden"></div>' +
      '  </div>' +
      '  <div class="ob-practice-side"><button id="obRunDemo" class="btn primary">' + (typeof window.astraIcon === 'function' ? window.astraIcon('play') : '') + ' ' + T('obRunDemo') + '</button><div id="obDemoMsg" class="ob-muted">' + T('obDemoMsg') + '</div></div>' +
      '</div>' +
      '<div class="ob-divider">' + T('obDivider') + '</div>' +
      '<div class="ob-mode-row"><span class="ob-mode-l">' + T('obMode') + '</span>' +
      '  <button class="ob-mode' + (prefs.preview ? '' : ' on') + '" data-m="0">' + T('obModeBg') + '</button>' +
      '  <button class="ob-mode' + (prefs.preview ? ' on' : '') + '" data-m="1">' + T('obModePreview') + '</button></div>' +
      '<div class="ob-try-row"><button id="obTryOwn" class="btn">' + T('obTryOwn') + '</button><label class="ob-switch"><input id="obLogin" type="checkbox" /><span class="ob-sw"></span>' + T('obLoginAuto') + '</label></div>' +
      '<div class="ob-safe-row"><kbd>esc</kbd> ' + T('obSafeNoteHotkey') + ' ' +
      (isMacOS()
        ? '<kbd>⌃</kbd><kbd>⇧</kbd><kbd>空格</kbd>'
        : '<kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>空格</kbd>') +
      ' ' + T('obSafeNoteTail') + '</div>';
    el.body.querySelectorAll('.ob-mode').forEach((b) =>
      b.addEventListener('click', () => {
        prefs.preview = b.dataset.m === '1';
        el.body.querySelectorAll('.ob-mode').forEach((n) => n.classList.toggle('on', n === b));
      }),
    );
    $('obRunDemo').addEventListener('click', runDemo);
    $('obTryOwn').addEventListener('click', tryOwnScreen);
    const login = $('obLogin');
    if (login && dsk() && dsk().loginItem) {
      dsk()
        .loginItem()
        .then((r) => {
          if (r && r.ok) login.checked = Boolean(r.openAtLogin);
        })
        .catch(() => {});
      login.addEventListener('change', () => {
        if (dsk() && dsk().loginItem) dsk().loginItem(login.checked).catch(() => {});
      });
    }
  }

  function markerAt(node) {
    const win = $('obPracWin');
    const mk = $('obMarker');
    if (!win || !mk) return;
    const w = win.getBoundingClientRect();
    const r = node.getBoundingClientRect();
    mk.classList.remove('hidden');
    mk.style.transform = 'translate(' + Math.round(r.left - w.left + r.width * 0.62) + 'px,' + Math.round(r.top - w.top + r.height * 0.7) + 'px)';
  }

  function runDemo() {
    clearDemo();
    const input = $('obPracInput');
    const text = $('obPracText');
    const btn = $('obPracBtn');
    const res = $('obPracRes');
    const msg = $('obDemoMsg');
    input.classList.remove('focus', 'done');
    btn.classList.remove('press');
    res.classList.remove('show');
    res.textContent = '';
    text.textContent = '';
    msg.textContent = T('obDemoFind');
    later(() => {
      input.classList.add('focus');
      markerAt(input);
      msg.textContent = T('obDemoFound');
    }, 400);
    const word = 'Annie';
    word.split('').forEach((ch, i) => {
      later(() => {
        text.textContent += ch;
      }, 800 + i * 140);
    });
    later(() => {
      input.classList.remove('focus');
      markerAt(btn);
      msg.textContent = T('obDemoClick');
    }, 800 + word.length * 140 + 200);
    later(() => {
      btn.classList.add('press');
    }, 800 + word.length * 140 + 700);
    later(() => {
      btn.classList.remove('press');
      input.classList.add('done');
      res.innerHTML = '<span class="ob-ok">✓</span> ' + T('obDemoResult');
      res.classList.add('show');
      msg.textContent = T('obDemoDone');
    }, 800 + word.length * 140 + 1000);
  }

  function tryOwnScreen() {
    // 在真实屏幕上试一次：按向导设置完成，然后打开面板发起一次「只观察」任务
    applyPrefs();
    savePrefs();
    if (!activeProfile()) {
      state.activeProfileId = allProfiles()[0] && allProfiles()[0].id;
      save();
    }
    if (dsk()) dsk().completeOnboarding();
    hide();
    const sb = $('skydiveBtn');
    if (sb) sb.click();
    const goal = $('sdGoal');
    if (goal) goal.value = '看一下当前屏幕，告诉我打开了哪些应用和窗口。只观察，不要点击或输入任何东西。';
    const start = $('sdStart');
    if (start) start.click();
  }

  function renderDone() {
    const p = activeProfile();
    el.body.innerHTML =
      '<div class="ob-done"><div class="ob-done-ico">✓</div>' +
      '<h1 class="ob-title">' + T('obDoneTitle') + '</h1>' +
      '<p class="ob-sub">' + T('obDoneSub', { model: esc(p ? p.name + ' · ' + p.model : T('obNoProfile')) }) + '</p>' +
      '<div class="ob-done-btns"><button id="obOpenPanel" class="btn primary">' + T('obOpenPanel') + '</button><button id="obClose" class="btn">' + T('obClosePanel') + '</button></div>' +
      '<div class="ob-muted">' + T('obDoneNote') + '</div></div>';
    $('obOpenPanel').addEventListener('click', () => {
      hide();
      const d = dsk();
      if (d) d.restoreMain();
      if (typeof openSkydiveModal === 'function') openSkydiveModal();
      else {
        const sb = $('skydiveBtn');
        if (sb) sb.click();
      }
    });
    $('obClose').addEventListener('click', () => {
      hide();
      if (dsk()) dsk().minimizeMain();
    });
  }

  function hide() {
    stopPolling();
    const mask = $('ob');
    if (mask) mask.classList.add('hidden');
  }

  function show() {
    ensureShell();
    el.mask.classList.remove('hidden');
    go(0);
  }

  /* ------------------------------ 入口 ------------------------------ */
  function init() {
    loadPrefs();
    applyPrefs();
    // 主界面设置弹窗里的「重新运行向导」按钮
    const btn = $('runOnboardBtn');
    if (btn)
      btn.addEventListener('click', async () => {
        if (dsk()) await dsk().resetOnboarding();
        const cm = $('settingsModal');
        if (cm) cm.classList.add('hidden');
        show();
      });
    const d = dsk();
    if (!d) return;
    if (typeof d.onVoiceProgress === 'function') d.onVoiceProgress(onVoiceProgress);
    d.onboardingState()
      .then((s) => {
        if (s && !s.onboarded) show();
      })
      .catch(() => {});
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
