/*
 * Astra 工作台 · 首次启动设置向导
 * 结构参照 Freefall：欢迎 → 模型（Agent）→ 权限 → 语音 → 屏幕范围 → 完成
 * 依赖 app.js 的全局：state / save / allProfiles / activeProfile / postJson / toast / esc
 * 依赖 preload 的 astraDesktop.skydive：permissionStatus / requestScreenPermission / requestMicPermission /
 *   openPermission / relaunch / stt / minimizeMain / onboardingState / completeOnboarding / setVoiceStandby
 */
(function () {
  const PREF_KEY = 'astra_onboard_prefs';
  const STEPS = ['欢迎', '模型', '权限', '语音', '屏幕范围', '试一试', '完成'];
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
    if (p.type === 'copilot' || p.type === 'github-copilot') return p.apiKey ? '已登录 GitHub' : '需 GitHub 账号授权';
    const local = /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(p.baseUrl || '');
    if (local) return '本机服务，无需 Key';
    if (p.apiKey) return '已配置 Key';
    return '未配置 Key';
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
      '  <div class="ob-brand"><img src="/icon-192.png?v=0.8.2" alt="Astra" /><span>Astra 工作台</span></div>' +
      '  <div id="obSteps" class="ob-steps"></div>' +
      '  <div id="obBody" class="ob-body"></div>' +
      '  <div class="ob-foot">' +
      '    <button id="obBack" class="btn ob-ghost">返回</button>' +
      '    <div class="ob-foot-right"><button id="obSkip" class="btn ob-ghost">跳过</button><button id="obNext" class="btn primary">继续</button></div>' +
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
    el.steps.innerHTML = STEPS.map((name, i) => {
      const cls = i === cur ? 'ob-step active' : i < cur ? 'ob-step done' : 'ob-step';
      const label = i < cur ? '✓ ' + name : i + 1 + ' · ' + name;
      return '<div class="' + cls + '">' + label + '</div>';
    }).join('');
    const last = cur >= STEPS.length - 1;
    el.back.classList.toggle('hidden', cur === 0 || last);
    el.skip.classList.toggle('hidden', cur === 0 || last);
    el.next.classList.toggle('hidden', last);
    el.next.textContent = cur === STEPS.length - 2 ? '完成设置' : '继续';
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
    const machine = mac ? '这台 Mac' : win ? '这台 Windows 电脑' : '这台电脑';
    const intro = mac
      ? '一个运行在你 Mac 上的本地智能体：看屏幕、点按钮、打字、跑命令，然后告诉你结果。'
      : '一个运行在' + machine + '上的本地智能体：看屏幕、点按钮、打字、跑命令，然后告诉你结果。';
    const permDesc = mac
      ? '需要「辅助功能」「屏幕录制」「麦克风」三项系统权限。'
      : 'Windows 下可直接使用，首次语音时会请求麦克风权限。';
    el.body.innerHTML =
      '<h1 class="ob-title">欢迎使用 Astra 工作台</h1>' +
      '<p class="ob-sub">' + intro + '</p>' +
      '<div class="ob-cards">' +
      '  <div class="ob-card"><div class="ob-card-ico">' + (typeof window.astraIcon === 'function' ? window.astraIcon('spark') : '') + '</div><div class="ob-card-t">选一个模型</div><div class="ob-card-d">DeepSeek、通义千问、Kimi、Claude，或本机 Ollama，都行。</div></div>' +
      '  <div class="ob-card"><div class="ob-card-ico">' + (typeof window.astraIcon === 'function' ? window.astraIcon('check') : '') + '</div><div class="ob-card-t">授予权限</div><div class="ob-card-d">' + permDesc + '</div></div>' +
      '  <div class="ob-card"><div class="ob-card-ico">' + (typeof window.astraIcon === 'function' ? window.astraIcon('mic') : '') + '</div><div class="ob-card-t">开语音待命</div><div class="ob-card-d">完成后收进顶部小图标，随时用语音唤起，也可以随时打开完整面板。</div></div>' +
      '</div>' +
      '<div class="ob-note">Astra 完全在本机运行。只有当你让它执行任务时，屏幕截图才会发送给<b>你自己选择的模型</b>；API Key 和对话记录都只保存在' + machine + '上。</div>';
  }

  /* ------------------------------ 第 1 步：模型 ------------------------------ */
  function renderModel() {
    const list = allProfiles();
    const active = activeProfile();
    el.body.innerHTML =
      '<h1 class="ob-title">选择你的 Agent</h1>' +
      '<p class="ob-sub">Astra 用哪个模型来理解屏幕、决定下一步。选好之后填入 API Key；有 Ollama 的话也可以完全离线。</p>' +
      '<div id="obProfiles" class="ob-grid"></div>' +
      '<div id="obEditor"></div>' +
      '<div class="ob-sec"><div class="ob-sec-t">本机 Ollama（可选，完全离线）</div><div id="obOllama" class="ob-ollama"><span class="ob-muted">正在检测本机 Ollama…</span></div></div>';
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
          '  <div class="ob-pcard-m">' + esc(p.model || '未填模型') + '</div>' +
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
        pass.placeholder = c.hasPassword ? '已保存（留空则不修改）' : '407 认证需要';
        if (msg) msg.textContent = r.effective ? '当前生效：' + r.effective.host + '（' + r.effective.source + '）' : '当前直连（未检测到代理）';
      }
    } catch (_) { /* 服务未就绪时静默 */ }
    const saveProxy = async () => {
      const patch = { mode: mode.value, url: url.value.trim(), user: user.value.trim() };
      if (pass.value) patch.password = pass.value;
      const r = await postJson('/api/proxy', patch);
      if (r && r.ok) {
        pass.value = '';
        pass.placeholder = '已保存（留空则不修改）';
        if (msg) { msg.className = 'ob-test ok'; msg.textContent = '✓ 代理已保存并生效'; }
        return true;
      }
      if (msg) { msg.className = 'ob-test err'; msg.textContent = '✗ ' + ((r && r.error) || '保存失败'); }
      return false;
    };
    $('obProxySave').addEventListener('click', saveProxy);
    $('obProxyTest').addEventListener('click', async () => {
      if (!(await saveProxy())) return;
      if (msg) { msg.className = 'ob-test'; msg.textContent = '正在测试代理 CONNECT（api.github.com:443）…'; }
      const r = await postJson('/api/proxy/test', {});
      if (msg) {
        msg.className = 'ob-test ' + (r && r.ok ? 'ok' : 'err');
        msg.textContent = r && r.ok ? '✓ ' + (r.detail || '代理连通正常') : '✗ ' + ((r && (r.error || r.detail)) || '代理测试失败');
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
      '  <div class="ob-editor-t">配置「' + esc(p.name) + '」<span class="ob-muted">' + (isCopilot ? 'GitHub 官方账号授权 · 令牌只存本机' : 'Key 只存本机') + '</span></div>' +
      '  <div class="ob-form">' +
      '    <label>模型名<input id="obPfModel" value="' + esc(p.model || '') + '" placeholder="' + (isCopilot ? '例如 gpt-6.3-astra' : '例如 deepseek-chat') + '" /></label>' +
      (isCopilot ? '' : '    <label>Base URL<input id="obPfUrl" value="' + esc(p.baseUrl || '') + '" placeholder="https://…" /></label>') +
      '    <label class="wide">' + (isCopilot ? 'GitHub 授权令牌' : 'API Key') + '<input id="obPfKey" type="password" value="' + esc(p.apiKey || '') + '" placeholder="' + (isCopilot ? '点击下方「使用 GitHub 账号登录」自动填入，也可粘贴 GitHub Token' : 'sk-…') + '" /></label>' +
      '  </div>' +
      (isCopilot
        ? '  <div class="ob-editor-btns"><button id="obCopilotLogin" class="btn primary">使用 GitHub 账号登录</button><span id="obCopilotRes" class="ob-test"></span></div>' +
          '  <div id="obCopilotDevice" class="ob-cmd hidden" style="margin-top:8px"></div>' +
          '  <details class="ob-proxy" style="margin-top:8px"><summary class="ob-muted">网络代理（公司网络需要代理 / 报 407 认证时展开填写）</summary>' +
          '    <div class="ob-form">' +
          '      <label>模式<select id="obProxyMode"><option value="auto">自动（环境变量 / 系统代理）</option><option value="manual">手动指定</option><option value="direct">直连（不走代理）</option></select></label>' +
          '      <label>代理地址<input id="obProxyUrl" placeholder="http://proxy.corp.com:8080" /></label>' +
          '      <label>账号<input id="obProxyUser" placeholder="域账号：DOMAIN\\用户名" /></label>' +
          '      <label>密码<input id="obProxyPass" type="password" placeholder="407 认证需要" /></label>' +
          '    </div>' +
          '    <div class="ob-editor-btns"><button id="obProxySave" class="btn">保存代理</button><button id="obProxyTest" class="btn">测试代理</button><span id="obProxyMsg" class="ob-test"></span></div>' +
          '  </details>' +
          '  <div class="ob-muted" style="margin-top:6px">GitHub Copilot 不是本地模型：无需 Base URL 和本地代理，授权后可直接拉取官方模型并对话。</div>'
        : '') +
      '  <label class="ob-chk"><input id="obPfVision" type="checkbox"' + (p.vision !== false ? ' checked' : '') + '/> 支持看图（视觉模型）</label>' +
      '  <div class="ob-editor-btns"><button id="obPfTest" class="btn">测试连接</button><span id="obPfTestRes" class="ob-test"></span></div>' +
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
        loginMsg.textContent = '正在获取 GitHub 验证码…';
        loginMsg.className = 'ob-test';
        try {
          const d = await postJson('/api/copilot/device', {});
          if (!d || !d.ok) throw new Error((d && d.error) || '获取 GitHub 验证码失败');
          if (!obCopilotLogin.active) return;
          obCopilotLogin.code = d.device_code;
          devBox.classList.remove('hidden');
          devBox.innerHTML =
            '验证码：<code>' + esc(d.user_code) + '</code> ' +
            '<a href="' + esc(d.verification_uri_complete || d.verification_uri || 'https://github.com/login/device') + '" target="_blank" rel="noopener">打开 GitHub 验证页面</a>' +
            '<div class="ob-muted" style="margin-top:6px">在 GitHub 页面输入验证码并授权，完成后这里会自动填入令牌。</div>';
          loginMsg.textContent = '等待在 GitHub 完成授权…';
          const deadline = Date.now() + (Number(d.expires_in) || 900) * 1000;
          let interval = Math.max(2, Number(d.interval) || 5);
          const code = d.device_code;
          const tick = async () => {
            if (!obCopilotLogin.active || obCopilotLogin.code !== code) return;
            if (Date.now() > deadline) {
              stopObCopilotLogin();
              loginBtn.disabled = false;
              loginMsg.textContent = '✗ GitHub 验证码已过期，请重新点击登录';
              loginMsg.className = 'ob-test err';
              return;
            }
            try {
              const r = await postJson('/api/copilot/poll', { device_code: code });
              if (!obCopilotLogin.active || obCopilotLogin.code !== code) return;
              if (!r || !r.ok) throw new Error((r && r.error) || 'GitHub 授权失败');
              if (r.status === 'authorized') {
                p.apiKey = String(r.token || '');
                p.baseUrl = '';
                save();
                const keyInput = $('obPfKey');
                if (keyInput) keyInput.value = p.apiKey;
                stopObCopilotLogin();
                loginBtn.disabled = false;
                loginBtn.textContent = '重新登录 GitHub';
                loginMsg.textContent = '✓ 已登录 GitHub Copilot';
                loginMsg.className = 'ob-test ok';
                devBox.classList.add('hidden');
                toast('GitHub Copilot 授权成功');
                return;
              }
              if (r.status === 'pending') {
                interval = Math.max(2, Number(r.interval) || interval);
                obCopilotLogin.timer = setTimeout(tick, interval * 1000);
                return;
              }
              throw new Error('GitHub 返回了未知的授权状态');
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
      out.textContent = '请先点击「使用 GitHub 账号登录」完成授权';
      out.className = 'ob-test err';
      return;
    }
    const local = /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(p.baseUrl || '');
    if (!isCopilot && !local && !p.apiKey) {
      out.textContent = '请先填 API Key';
      out.className = 'ob-test err';
      return;
    }
    testing = true;
    out.textContent = '正在连接…';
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
        '<div class="ob-muted">未检测到 Ollama。可以跳过这一步，用云端模型也完全没问题。</div>' +
        '<div class="ob-cmd">如需离线：安装 Ollama 后在终端执行 <code>ollama pull qwen3-vl:8b</code>，再点「重新检测」。</div><button id="obOllamaRetry" class="btn ob-sm">重新检测</button>';
    } else if (!ollama.models.length) {
      box.innerHTML =
        '<div class="ob-muted">Ollama 已在运行，但还没有模型。</div>' +
        '<div class="ob-cmd">在终端执行 <code>ollama pull qwen3-vl:8b</code>（约 6 GB），完成后点「重新检测」。</div><button id="obOllamaRetry" class="btn ob-sm">重新检测</button>';
    } else {
      box.innerHTML =
        '<div class="ob-ollama-list">' +
        ollama.models
          .map(
            (m) =>
              '<div class="ob-ollama-item"><span class="ob-ollama-n">' + esc(m.name) + '</span><span class="ob-muted">' + fmtSize(m.size) + '</span>' +
              '<button class="btn ob-sm" data-use="' + esc(m.name) + '">使用</button></div>',
          )
          .join('') +
        '</div>' +
        '<div class="ob-muted">选一个后，Astra 会新建「Ollama 本机」档案并启用，截图不出本机。</div>';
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
      p = { id: 'pf_ollama', name: 'Ollama 本机', type: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: modelName, maxTokens: '', vision: true };
      state.profiles.push(p);
    }
    p.model = modelName;
    p.vision = true;
    state.activeProfileId = p.id;
    save();
    toast('已启用 Ollama 本机 · ' + modelName);
    renderProfiles(allProfiles(), p);
    renderEditor(p.id);
    testProfile(p);
  }

  /* ------------------------------ 第 2 步：权限 ------------------------------ */
  function rowHtml(key, title, desc) {
    return (
      '<div class="ob-row" id="obRow_' + key + '">' +
      '  <div class="ob-row-main"><div class="ob-row-t">' + title + '</div><div class="ob-row-d">' + desc + '</div></div>' +
      '  <div class="ob-row-status" id="obSt_' + key + '"><span class="ob-muted">检测中…</span></div>' +
      '  <div class="ob-row-btns" id="obBtns_' + key + '"></div>' +
      '</div>'
    );
  }

  function renderPerms() {
    if (isWindowsOS()) {
      el.body.innerHTML =
        '<h1 class="ob-title">系统权限</h1>' +
        '<p class="ob-sub">Windows 下无需手动授予辅助功能或屏幕录制权限；首次使用麦克风时 Windows 会弹出隐私权限提示。</p>' +
        '<div class="ob-rows">' +
        rowHtml('ax', '键鼠控制', 'Astra 可直接模拟点击、输入和滚动，无需额外授权') +
        rowHtml('screen', '屏幕捕获', 'Astra 可直接查看屏幕，无需额外授权') +
        rowHtml('mic', '麦克风', '首次使用语音时 Windows 会请求麦克风权限') +
        rowHtml('browser', '浏览器网页通道', 'Windows 走 UIA / 坐标与 OCR 兜底，无需额外授权') +
        '</div>' +
        '<div class="ob-note">如果语音无法识别，请到 Windows「设置 → 隐私和安全性 → 麦克风」确认已允许桌面应用访问麦克风。</div>';
      refreshPerms();
      return;
    }
    el.body.innerHTML =
      '<h1 class="ob-title">授予权限</h1>' +
      '<p class="ob-sub">macOS 需要你手动允许这三项。授权后通常要<b>重启一次 Astra</b> 才会生效。</p>' +
      '<div class="ob-rows">' +
      rowHtml('ax', '辅助功能', '让 Astra 能模拟点击、输入和滚动') +
      rowHtml('screen', '屏幕录制', '让 Astra 能看到屏幕') +
      rowHtml('mic', '麦克风', '让 Astra 能听懂语音指令') +
      rowHtml('browser', '浏览器网页通道（可选）', '需要直接读/操作网页时才开；不开也能用截图 OCR 兜底') +
      '</div>' +
      '<div id="obBrowserGuide" class="ob-muted" style="margin-top:8px;line-height:1.6"></div>' +
      '<div class="ob-note" style="margin-top:10px;line-height:1.6"><b>自动化（控制应用 / 浏览器）</b>：首次让 Astra 打开或操作其他 App、浏览器时，macOS 会弹「是否允许 Astra 控制 …」，点「允许」即可；可在 系统设置 → 隐私与安全性 → 自动化 里查看或收回。<button id="obAutomationOpen" class="btn ob-sm" style="margin-left:6px">打开设置</button></div>' +
      '<div class="ob-perm-foot"><button id="obPermRecheck" class="btn">重新检测</button><button id="obPermRelaunch" class="btn">重启应用</button><span id="obPermMsg" class="ob-muted"></span></div>';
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
        setStatus(k, true, k === 'browser' ? '无需授权' : '已就绪');
        setBtns(k, '');
      });
      return;
    }
    // 辅助功能
    const axOk = Boolean(s.accessibility);
    setStatus('ax', axOk, axOk ? '已授权' : '未授权');
    setBtns('ax', axOk ? '' : '<button class="btn ob-sm" data-act="open" data-kind="accessibility">打开设置</button>');
    // 屏幕录制：TCC 状态 + 真实截图测试
    const screenOk = s.screen === 'granted' && s.functionalScreen !== false;
    setStatus('screen', screenOk, screenOk ? '已授权' : s.screen === 'not-determined' ? '未授权' : s.functionalScreen === false ? '授权后需重启' : '未授权');
    let sBtn = '';
    if (s.screen === 'not-determined') sBtn = '<button class="btn ob-sm" data-act="req-screen">请求权限</button>';
    else if (!screenOk) sBtn = '<button class="btn ob-sm" data-act="open" data-kind="screen">打开设置</button>';
    setBtns('screen', sBtn);
    // 麦克风
    const micOk = s.microphone === 'granted';
    setStatus('mic', micOk, micOk ? '已授权' : '未授权');
    let mBtn = '';
    if (s.microphone === 'not-determined') mBtn = '<button class="btn ob-sm" data-act="req-mic">请求权限</button>';
    else if (!micOk) mBtn = '<button class="btn ob-sm" data-act="open" data-kind="microphone">打开设置</button>';
    setBtns('mic', mBtn);

    const msg = $('obPermMsg');
    if (msg) {
      const allOk = axOk && screenOk && micOk;
      msg.textContent = allOk ? '✓ 三项权限都已就绪' : '授权完成后如果状态没变，请点「重启应用」。';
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
        setStatus('browser', true, bc && bc.reason ? '未检测到浏览器' : '未检测');
        setBtns('browser', '');
        if (guide) guide.textContent = '';
      } else if (bc.ok) {
        setStatus('browser', true, '通道可用');
        setBtns('browser', '');
        if (guide) guide.textContent = bc.title ? `当前：${bc.title}` : '';
      } else {
        setStatus('browser', false, '未授权');
        setBtns('browser', '');
        if (guide) guide.textContent = bc.guide || bc.reason || '';
      }
    } catch (_) {
      setStatus('browser', true, '跳过');
      setBtns('browser', '');
    }
  }

  /* ------------------------------ 第 3 步：语音 ------------------------------ */
  let vsState = null; // voiceStatus() 返回值
  let vsProgress = null; // 模型下载/引擎安装进度
  let vsBusy = false;

  function voiceProgressText() {
    if (!vsProgress) return '';
    if (vsProgress.phase === 'engine') return vsProgress.msg || '正在安装 whisper 引擎…';
    return '';
  }

  function renderVoice() {
    const mac = isMacOS();
    const voiceIntro = mac
      ? '选一个语音识别引擎。两个都在本机运行、录音不离开这台 Mac：Apple 本机识别不用下载；Whisper 对中文和噪音环境更准一些。'
      : '使用 ' + osDisplayName() + ' 系统语音识别（中文 zh-CN）。录音只在本机处理、不离开这台电脑，无需下载额外模型。';
    el.body.innerHTML =
      '<h1 class="ob-title">语音</h1>' +
      '<p class="ob-sub">' + voiceIntro + '</p>' +
      '<div id="obEngineWarn"></div>' +
      '<div id="obVoiceList" class="ob-rows"><div class="ob-muted">正在检测语音引擎…</div></div>' +
      '<div class="ob-row ob-vtest">' +
      '  <div class="ob-row-main"><div class="ob-row-t">试一句</div><div class="ob-row-d">用当前选中的引擎听 3 秒，看看能不能识别出中文</div></div>' +
      '  <div class="ob-row-status"><span id="obMicRes" class="ob-test"></span></div>' +
      '  <div class="ob-row-btns"><button id="obMicTest" class="btn ob-sm">说一句话试试</button></div>' +
      '</div>' +
      '<label class="ob-chk ob-big"><input id="obStandby" type="checkbox"' + (prefs.standby ? ' checked' : '') + '/><span><b>启动后开启语音待命</b><br /><span class="ob-muted">Astra 收进顶部小图标，听到指令就执行；不需要时右键小图标可以暂停。</span></span></label>' +
      '<label class="ob-chk ob-big"><input id="obSpeak" type="checkbox"' + (prefs.speak ? ' checked' : '') + '/><span><b>用语音播报执行结果</b><br /><span class="ob-muted">任务完成时用系统语音读出结果，只播报结果、不播报过程。</span></span></label>';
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
    out.textContent = '正在听 3 秒…请说话';
    out.className = 'ob-test';
    try {
      const r = await d.stt(3);
      const text = r && r.text ? String(r.text).trim() : '';
      if (text) {
        out.textContent = '✓ 听到：“' + text.slice(0, 40) + '”';
        out.className = 'ob-test ok';
      } else if (r && r.error) {
        // 后端诊断（麦克风无信号 / 语言包缺失 / 权限被拒等）原样透出，别只说"没听到"
        // 显示前清理乱码替换符（后端已做多编码兜底，这里是最后一道保险）
        out.textContent = '✗ ' + String(r.error).replace(/\uFFFD+/g, '').slice(0, 220);
        out.className = 'ob-test err';
      } else {
        out.textContent = '没听到内容，再试一次';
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
      if (box) box.innerHTML = '<div class="ob-muted">读取语音引擎状态失败：' + esc(String((e && e.message) || e)) + '</div>';
    }
  }

  function voiceRowBadge(active, installedLabel, notInstalledLabel) {
    if (active) return '<span class="ob-badge on">使用中</span>';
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
          '<div class="ob-note ob-warn"><b>Whisper 引擎还没安装</b>（需要 whisper.cpp 的命令行工具 whisper-cli）。' +
          (installing
            ? '<div class="ob-engine-msg">' + esc(vsProgress.msg || '正在安装…') + '</div>'
            : '<button id="obInstallWhisper" class="btn ob-sm">安装 whisper 引擎</button><span class="ob-muted"> 或在终端执行 <code>brew install whisper.cpp</code></span>') +
          '</div>';
        const ib = $('obInstallWhisper');
        if (ib) ib.addEventListener('click', installWhisperEngine);
      } else {
        warnBox.innerHTML = '';
      }
    }

    const localEngineName = isMac ? 'Apple 本机识别' : st.platform === 'win32' ? 'Windows 系统语音识别' : '系统语音识别';
    const localEngineDesc = isMac ? 'macOS 语音框架' : st.platform === 'win32' ? 'Windows 语音识别' : '系统语音识别框架';
    const appleActive = !isMac || st.engine !== 'whisper';
    let html = '';
    // 系统本机识别
    html +=
      '<div class="ob-row ob-vrow" data-id="apple">' +
      '  <div class="ob-row-main"><div class="ob-row-t">' + localEngineName + ' <span class="ob-vtag">系统自带</span></div><div class="ob-row-d">' + localEngineDesc + ' · 中文（zh-CN）· 无需下载，录音不出本机</div></div>' +
      '  <div class="ob-row-status">' + (appleActive ? '<span class="ob-badge on">使用中</span>' : '<span class="ob-badge ok">已就绪</span>') + '</div>' +
      '  <div class="ob-row-btns">' + (appleActive ? '' : '<button class="btn ob-sm" data-use="apple">使用</button>') + '</div>' +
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
          status = active ? '<span class="ob-badge on">使用中</span>' : '<span class="ob-badge ok">已下载</span>';
          btns = active ? '' : '<button class="btn ob-sm" data-use="whisper:' + m.id + '">使用</button>';
        } else {
          status = '<span class="ob-badge no">未下载</span>';
          const dis = !binOk || downloadingAny || vsBusy ? ' disabled' : '';
          btns = '<button class="btn ob-sm" data-dl="' + m.id + '"' + dis + '>下载 ' + esc(m.sizeLabel) + '</button>';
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
      if (r && !r.ok) toast((r && r.error) || '切换失败');
      else toast(patch.engine === 'whisper' ? '语音引擎：Whisper' : '语音引擎：系统本机识别');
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
        toast('模型下载完成');
        // 下载完自动切到 Whisper
        const sr = await d.voiceSet({ engine: 'whisper', whisperModel: id });
        if (sr && sr.status) vsState = sr.status;
      } else {
        vsProgress = null;
        toast((r && r.error) || '模型下载失败');
      }
    } catch (e) {
      vsProgress = null;
      toast('模型下载失败：' + String((e && e.message) || e).slice(0, 80));
    } finally {
      vsBusy = false;
      if (cur === 3) renderVoiceRows();
    }
  }

  async function installWhisperEngine() {
    const d = dsk();
    if (!d || vsBusy) return;
    vsBusy = true;
    vsProgress = { phase: 'engine', msg: '正在通过 Homebrew 安装 whisper.cpp…' };
    if (cur === 3) renderVoiceRows();
    try {
      const r = await d.whisperInstallEngine();
      vsProgress = null;
      if (r && r.status) vsState = r.status;
      if (r && r.ok) toast('Whisper 引擎已安装');
      else toast((r && r.error) || '安装失败');
    } catch (e) {
      vsProgress = null;
      toast('安装失败：' + String((e && e.message) || e).slice(0, 80));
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
      vsProgress = { phase: 'engine', msg: p.msg || '正在安装…' };
    } else if (p.phase === 'done' || p.phase === 'error') {
      vsProgress = null;
    }
    if (cur === 3) renderVoiceRows();
  }

  /* ------------------------------ 第 4 步：屏幕范围 ------------------------------ */
  function renderScreen() {
    const p = activeProfile();
    el.body.innerHTML =
      '<h1 class="ob-title">发送什么，发给谁</h1>' +
      '<p class="ob-sub">执行任务时 Astra 会截图交给模型理解。截图只会发送给<b>' + esc(p ? p.name : '你选择的模型') + '</b>' +
      '（' + esc(p ? p.model : '') + '），对话记录保存在本机。</p>' +
      '<div class="ob-cards ob-two">' +
      '  <div class="ob-card ob-pick' + (prefs.privateMode ? '' : ' on') + '" data-v="0"><div class="ob-card-ico">' + (typeof window.astraIcon === 'function' ? window.astraIcon('monitor') : '') + '</div><div class="ob-card-t">整个屏幕</div><div class="ob-card-d">默认。适合跨应用操作，模型能看到完整桌面。</div></div>' +
      '  <div class="ob-card ob-pick' + (prefs.privateMode ? ' on' : '') + '" data-v="1"><div class="ob-card-ico">' + (typeof window.astraIcon === 'function' ? window.astraIcon('check') : '') + '</div><div class="ob-card-t">仅当前窗口（私有模式）</div><div class="ob-card-d">只截最前面的那个窗口，适合处理敏感内容。</div></div>' +
      '</div>' +
      '<div class="ob-note">这个选择之后可以在面板里随时切换。</div>';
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
      '<h1 class="ob-title">安全地试一试</h1>' +
      '<p class="ob-sub">可选。先在下面的练习窗口里跑一遍，不会碰你的电脑；也可以在自己的屏幕上试一次。</p>' +
      '<div class="ob-practice">' +
      '  <div id="obPracWin" class="ob-practice-win">' +
      '    <div class="ob-practice-bar"><span class="ob-dot r"></span><span class="ob-dot y"></span><span class="ob-dot g"></span><b>练习：通讯录</b></div>' +
      '    <div class="ob-practice-row"><div id="obPracInput" class="ob-practice-input"><span id="obPracText"></span><span class="ob-caret"></span></div><button id="obPracBtn" class="ob-practice-btn">搜索</button></div>' +
      '    <div id="obPracRes" class="ob-practice-res"></div>' +
      '    <div id="obMarker" class="ob-marker hidden"></div>' +
      '  </div>' +
      '  <div class="ob-practice-side"><button id="obRunDemo" class="btn primary">' + (typeof window.astraIcon === 'function' ? window.astraIcon('play') : '') + ' 运行演示</button><div id="obDemoMsg" class="ob-muted">演示：Astra 会找到搜索框、输入「Annie」、点击「搜索」。</div></div>' +
      '</div>' +
      '<div class="ob-divider">或者在你自己的屏幕上试一次（只观察，不点击）</div>' +
      '<div class="ob-mode-row"><span class="ob-mode-l">模式</span>' +
      '  <button class="ob-mode' + (prefs.preview ? '' : ' on') + '" data-m="0">后台：直接替你操作</button>' +
      '  <button class="ob-mode' + (prefs.preview ? ' on' : '') + '" data-m="1">先预览再执行</button></div>' +
      '<div class="ob-try-row"><button id="obTryOwn" class="btn">在自己的屏幕上试一次</button><label class="ob-switch"><input id="obLogin" type="checkbox" /><span class="ob-sw"></span>登录时自动打开 Astra</label></div>' +
      '<div class="ob-safe-row"><kbd>esc</kbd> 运行中随时按 Esc 中断；' +
      (isMacOS()
        ? '<kbd>⌃</kbd><kbd>⇧</kbd><kbd>空格</kbd>'
        : '<kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>空格</kbd>') +
      ' 全局急停。<span class="ob-hand">✋</span> 删除、发送、购买、输入密码等操作会先征求你确认。</div>';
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
    msg.textContent = '正在找搜索框…';
    later(() => {
      input.classList.add('focus');
      markerAt(input);
      msg.textContent = '找到了搜索框，输入「Annie」…';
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
      msg.textContent = '点击「搜索」…';
    }, 800 + word.length * 140 + 200);
    later(() => {
      btn.classList.add('press');
    }, 800 + word.length * 140 + 700);
    later(() => {
      btn.classList.remove('press');
      input.classList.add('done');
      res.innerHTML = '<span class="ob-ok">✓</span> 结果：Annie · 房产经纪';
      res.classList.add('show');
      msg.textContent = '演示完成。你的鼠标没有动，屏幕上什么都没碰。';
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
      '<h1 class="ob-title">设置完成</h1>' +
      '<p class="ob-sub">Astra 已在顶部小图标待命。模型：<b>' + esc(p ? p.name + ' · ' + p.model : '未设置') + '</b></p>' +
      '<div class="ob-done-btns"><button id="obOpenPanel" class="btn primary">打开面板试试</button><button id="obClose" class="btn">收起到小图标</button></div>' +
      '<div class="ob-muted">以后想重新走一遍这个向导：主界面「模型与设置」→「重新运行首次设置向导」。</div></div>';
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
