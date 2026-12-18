'use strict';

/**
 * 语音引擎配置与 Whisper 模型管理（Skydive 语音输入的可选第二引擎）
 *  - 引擎：apple（macOS 系统 Speech framework / Windows 系统识别，零下载）或 whisper（whisper.cpp CLI + ggml 模型）
 *  - 配置文件：<userData>/voice-settings.json
 *  - 模型目录：<userData>/models/whisper/
 *  - whisper.cpp 可执行文件由系统提供（macOS 推荐 brew install whisper.cpp）
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const { spawn, spawnSync } = require('child_process');

const MODELS = [
  {
    id: 'small',
    name: 'Whisper Small',
    file: 'ggml-small-q5_1.bin',
    bytes: 190085487,
    desc: '速度快（一句话不到 1 秒），中文够用',
  },
  {
    id: 'turbo',
    name: 'Whisper Turbo',
    file: 'ggml-large-v3-turbo-q5_0.bin',
    bytes: 574041195,
    desc: '更准，稍慢；在意准确率选它',
  },
];

const MODEL_MIRRORS = [
  'https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/',
  'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/',
];

function userDataDir() {
  if (process.env.ASTRA_USER_DATA) return process.env.ASTRA_USER_DATA;
  if (process.env.ASTRA_DATA_DIR) return path.dirname(path.resolve(process.env.ASTRA_DATA_DIR));
  return path.join(__dirname, '..', 'data');
}
function modelsDir() {
  return path.join(userDataDir(), 'models', 'whisper');
}
function settingsPath() {
  return path.join(userDataDir(), 'voice-settings.json');
}
function modelPath(id) {
  const m = MODELS.find((x) => x.id === id);
  return m ? path.join(modelsDir(), m.file) : '';
}
function modelInstalled(id) {
  const m = MODELS.find((x) => x.id === id);
  if (!m) return false;
  try {
    const st = fs.statSync(path.join(modelsDir(), m.file));
    return st.size >= m.bytes * 0.98;
  } catch (_) {
    return false;
  }
}

function getSettings() {
  const def = { engine: 'apple', whisperModel: 'small' };
  try {
    const raw = fs.readFileSync(settingsPath(), 'utf8');
    const s = JSON.parse(raw);
    return {
      engine: s.engine === 'whisper' ? 'whisper' : 'apple',
      whisperModel: MODELS.some((m) => m.id === s.whisperModel) ? s.whisperModel : def.whisperModel,
    };
  } catch (_) {
    return def;
  }
}

function setSettings(patch) {
  const cur = getSettings();
  const next = { ...cur };
  if (patch && typeof patch === 'object') {
    if (patch.engine === 'apple' || patch.engine === 'whisper') next.engine = patch.engine;
    if (MODELS.some((m) => m.id === patch.whisperModel)) next.whisperModel = patch.whisperModel;
  }
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2));
  } catch (e) {
    console.log('[voice] save settings failed', e && e.message);
  }
  return next;
}

// 查找 whisper-cli 可执行文件
function findWhisperBin() {
  const candidates = [];
  if (process.env.ASTRA_WHISPER_BIN) candidates.push(process.env.ASTRA_WHISPER_BIN);
  if (process.platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli', '/opt/homebrew/bin/whisper-cpp');
  } else if (process.platform === 'win32') {
    candidates.push(path.join(userDataDir(), 'bin', 'whisper-cli.exe'), path.join(userDataDir(), 'bin', 'whisper-cli'));
  }
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) {
        fs.accessSync(c, fs.constants.X_OK);
        return c;
      }
    } catch (_) {
      /* try next */
    }
  }
  // PATH 里找
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const r = spawnSync(cmd, ['whisper-cli'], { encoding: 'utf8', timeout: 3000 });
    const first = String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    if (first && fs.existsSync(first)) return first;
  } catch (_) {
    /* ignore */
  }
  return '';
}

function parseSizeLabel(bytes) {
  return (bytes / 1024 / 1024).toFixed(0) + ' MB';
}

function status() {
  const st = getSettings();
  const bin = findWhisperBin();
  const downloading = Object.keys(activeDownloads).filter((id) => activeDownloads[id]);
  return {
    platform: process.platform,
    engine: st.engine,
    whisperModel: st.whisperModel,
    bin: { ok: Boolean(bin), path: bin },
    modelsDir: modelsDir(),
    models: MODELS.map((m) => ({
      id: m.id,
      name: m.name,
      file: m.file,
      bytes: m.bytes,
      sizeLabel: parseSizeLabel(m.bytes),
      desc: m.desc,
      installed: modelInstalled(m.id),
      downloading: Boolean(downloading.find((d) => d === m.id)),
    })),
  };
}

/* ------------------------------ 模型下载（支持断点续传 / 自动重试） ------------------------------ */
const activeDownloads = {}; // id -> { promise, received, total, percent, error }

function followGet(url, extraHeaders, onRes, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      fn(v);
    };
    let req;
    try {
      req = https.get(url, { headers: { 'User-Agent': 'AstraWorkbench/1.0', ...(extraHeaders || {}) } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return done(reject, new Error('重定向次数过多'));
          const next = new URL(res.headers.location, url).toString();
          followGet(next, extraHeaders, onRes, redirectsLeft - 1).then((r) => done(resolve, r), (e) => done(reject, e));
          return;
        }
        if (res.statusCode !== 200 && res.statusCode !== 206) {
          res.resume();
          return done(reject, new Error('HTTP ' + res.statusCode));
        }
        onRes(res).then((r) => done(resolve, r), (e) => done(reject, e));
      });
    } catch (e) {
      return done(reject, e);
    }
    req.setTimeout(45000, () => {
      req.destroy(new Error('连接超时'));
    });
    req.on('error', (e) => done(reject, e));
  });
}

function downloadModel(id, onProgress) {
  const m = MODELS.find((x) => x.id === id);
  const emit = (p) => {
    try {
      if (typeof onProgress === 'function') onProgress(p);
    } catch (_) {}
  };
  if (!m) return Promise.resolve({ ok: false, error: '未知的 Whisper 模型：' + id });
  if (modelInstalled(m.id)) return Promise.resolve({ ok: true, already: true, status: status() });
  if (activeDownloads[id]) return activeDownloads[id].promise;

  const dir = modelsDir();
  const finalPath = path.join(dir, m.file);
  const partPath = finalPath + '.part';
  const entry = { received: 0, total: m.bytes, percent: 0, error: '', promise: null };
  activeDownloads[id] = entry;

  const run = async () => {
    fs.mkdirSync(dir, { recursive: true });
    let lastErr = null;
    const MAX_ATTEMPTS = 6;
    for (const base of MODEL_MIRRORS) {
      const url = base + m.file;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        let start = 0;
        try { start = fs.statSync(partPath).size; } catch (_) { start = 0; }
        if (start >= m.bytes * 0.98) break;
        try {
          emit({ phase: 'downloading', model: id, received: start, total: m.bytes, percent: Math.round((start / m.bytes) * 100), source: base });
          await followGet(url, start > 0 ? { Range: 'bytes=' + start + '-' } : null, (res) => {
            return new Promise((resolve, reject) => {
              let received = start;
              let total = m.bytes;
              if (res.statusCode === 206) {
                const cr = String(res.headers['content-range'] || '');
                const mm = /\/(\d+)\s*$/.exec(cr);
                if (mm) total = Number(mm[1]);
                if (Number(res.headers['content-length'])) total = Math.max(total, start + Number(res.headers['content-length']));
              } else {
                // 服务器不支持 Range，从头下载
                received = 0;
                total = Number(res.headers['content-length']) || m.bytes;
              }
              entry.total = total;
              let lastEmit = 0;
              const out = fs.createWriteStream(partPath, { flags: received > 0 ? 'a' : 'w' });
              let failed = false;
              const fail = (e) => {
                if (failed) return;
                failed = true;
                try { res.destroy(); } catch (_) {}
                try { out.destroy(); } catch (_) {}
                reject(e);
              };
              res.setTimeout(30000, () => fail(new Error('下载停滞超时')));
              res.on('data', (chunk) => {
                received += chunk.length;
                entry.received = received;
                entry.percent = Math.min(100, Math.round((received / total) * 100));
                const now = Date.now();
                if (now - lastEmit > 350) {
                  lastEmit = now;
                  emit({ phase: 'downloading', model: id, received, total, percent: entry.percent, source: base });
                }
              });
              res.on('error', (e) => fail(e));
              res.on('aborted', () => fail(new Error('下载中断')));
              res.on('close', () => {
                if (!failed && !res.complete) fail(new Error('连接提前关闭'));
              });
              out.on('error', (e) => fail(e));
              out.on('finish', () => {
                if (failed) return;
                if (received < m.bytes * 0.98) return fail(new Error('文件不完整（' + received + '/' + m.bytes + '）'));
                try {
                  fs.renameSync(partPath, finalPath);
                } catch (e) {
                  return fail(e);
                }
                resolve({ ok: true });
              });
              res.pipe(out);
            });
          });
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          // 换下一个源之前稍微退避一下
          if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, 1200 * Math.min(attempt, 3)));
        }
      }
      if (!lastErr) break;
    }
    delete activeDownloads[id];
    if (!lastErr && modelInstalled(id)) {
      const s = status();
      emit({ phase: 'done', model: id, received: m.bytes, total: m.bytes, percent: 100, status: s });
      return { ok: true, status: s };
    }
    const msg = String((lastErr && lastErr.message) || lastErr || '下载失败');
    emit({ phase: 'error', model: id, error: msg });
    return { ok: false, error: '下载失败：' + msg };
  };
  entry.promise = run();
  return entry.promise;
}

// 首次使用前也可清掉某个模型
function removeModel(id) {
  const m = MODELS.find((x) => x.id === id);
  if (!m) return { ok: false, error: '未知模型' };
  try {
    if (fs.existsSync(path.join(modelsDir(), m.file))) fs.unlinkSync(path.join(modelsDir(), m.file));
  } catch (_) {}
  return { ok: true, status: status() };
}

/* ------------------------------ 安装 whisper.cpp 引擎 ------------------------------ */
function findBrew() {
  const cands = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'];
  for (const c of cands) {
    try {
      if (fs.existsSync(c)) return c;
    } catch (_) {}
  }
  try {
    const r = spawnSync('which', ['brew'], { encoding: 'utf8', timeout: 3000 });
    const p = String(r.stdout || '').trim();
    if (p && fs.existsSync(p)) return p;
  } catch (_) {}
  return '';
}

let installingEngine = false;
function installEngine(onProgress) {
  const emit = (p) => {
    try {
      if (typeof onProgress === 'function') onProgress(p);
    } catch (_) {}
  };
  if (findWhisperBin()) return Promise.resolve({ ok: true, already: true, status: status() });
  if (process.platform !== 'darwin') {
    return Promise.resolve({ ok: false, error: 'Whisper 引擎当前仅支持 macOS（Windows 请继续使用系统语音识别）。' });
  }
  const brew = findBrew();
  if (!brew) return Promise.resolve({ ok: false, error: '没有找到 Homebrew，请先安装 Homebrew，或在终端执行 brew install whisper.cpp。' });
  if (installingEngine) return Promise.resolve({ ok: false, error: '正在安装中，请稍候…' });
  installingEngine = true;
  return new Promise((resolve) => {
    emit({ phase: 'engine', msg: '正在通过 Homebrew 安装 whisper.cpp（首次可能需要一两分钟）…', percent: 0 });
    let child;
    try {
      child = spawn(brew, ['install', 'whisper.cpp'], {
        env: { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1', PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      installingEngine = false;
      return resolve({ ok: false, error: '无法启动 Homebrew：' + (e && e.message ? e.message : String(e)) });
    }
    let log = '';
    const onData = (d) => {
      const s = d.toString('utf8');
      log += s;
      const lines = s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      const lastLine = lines[lines.length - 1] || '';
      if (lastLine) emit({ phase: 'engine', msg: lastLine.slice(0, 120), percent: 50 });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => {
      installingEngine = false;
      resolve({ ok: false, error: 'Homebrew 执行失败：' + (e && e.message ? e.message : String(e)) });
    });
    child.on('close', (code) => {
      installingEngine = false;
      const s = status();
      if (s.bin.ok) {
        emit({ phase: 'engine', msg: 'Whisper 引擎已安装', percent: 100, status: s });
        resolve({ ok: true, status: s });
      } else {
        resolve({ ok: false, error: 'Homebrew 安装未成功（退出码 ' + code + '）：' + log.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 200) });
      }
    });
  });
}

module.exports = {
  MODELS,
  userDataDir,
  modelsDir,
  modelPath,
  modelInstalled,
  getSettings,
  setSettings,
  findWhisperBin,
  status,
  downloadModel,
  removeModel,
  installEngine,
  parseSizeLabel,
};