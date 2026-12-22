'use strict';
const os = require('os');
const screen = require('./screen');
const runtimeLock = require('./runtime-lock');

const state = { timer: null, latest: null, deep: null, deepAt: 0, runningDeep: null, samples: [], cpuLast: null };
function basic() {
  const mem = process.memoryUsage();
  const now = Date.now();
  const usage = process.cpuUsage();
  let cpuPercent = 0;
  if (state.cpuLast) cpuPercent = Math.round(((usage.user - state.cpuLast.usage.user + usage.system - state.cpuLast.usage.system) / Math.max(1, (now - state.cpuLast.at) * 1000)) * 1000) / 10;
  state.cpuLast = { at: now, usage };
  const models = global.__astraRuntimeMetrics || { active: 0, queued: 0, timeouts: 0, total: 0 };
  return { at: now, ok: true, runtime: { platform: process.platform, arch: process.arch, osRelease: os.release(), hostname: os.hostname(), node: process.version, pid: process.pid, uptimeSec: Math.round(process.uptime()), cpus: os.cpus().length, loadavg: os.loadavg(), freeMemMb: Math.round(os.freemem() / 1048576), totalMemMb: Math.round(os.totalmem() / 1048576) }, resources: { rssMb: Math.round(mem.rss / 1048576), heapUsedMb: Math.round(mem.heapUsed / 1048576), heapTotalMb: Math.round(mem.heapTotal / 1048576), externalMb: Math.round(mem.external / 1048576), cpuPercent }, models: { active: Number(models.active) || 0, queued: Number(models.queued) || 0, timeouts: Number(models.timeouts) || 0, total: Number(models.total) || 0 }, services: { runtimeLocked: runtimeLock.status().locked } };
}
function refreshLight() {
  state.latest = basic();
  state.samples.push({ at: state.latest.at, rssMb: state.latest.resources.rssMb, heapUsedMb: state.latest.resources.heapUsedMb, load1: state.latest.runtime.loadavg[0] });
  if (state.samples.length > 240) state.samples.splice(0, state.samples.length - 240);
  return state.latest;
}
async function deepChecks() {
  const out = { screenSize: null, screenshot: null, pointer: null, accessibility: null, ocr: null, speech: null, browserChannel: null };
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    for (const key of Object.keys(out)) out[key] = { ok: true, skipped: true, reason: '当前平台无桌面交互能力，跳过真实桌面检查' };
    out.speech.engine = 'unsupported';
    out.browserChannel = { ok: true, skipped: true, reason: '当前平台无浏览器页面内通道' };
    return out;
  }
  try { out.screenSize = { ok: true, value: await screen.screenSize() }; } catch (e) { out.screenSize = { ok: false, error: e.message }; }
  try { out.pointer = { ok: true, value: await screen.mousePosition() }; } catch (e) { out.pointer = { ok: false, error: e.message }; }
  if (process.platform === 'darwin') {
    try { const ax = await screen.getAxTree(30); out.accessibility = { ok: !ax.error, trusted: ax.trusted, count: ax.elements && ax.elements.length, error: ax.error || '' }; } catch (e) { out.accessibility = { ok: false, error: e.message }; }
  } else out.accessibility = { ok: true, skipped: true, reason: 'Windows UIA 由 windows-smoke.ps1 单独实测' };
  try {
    const shot = await screen.screenshot({ maxWidth: 480 });
    const image = shot && shot.images && shot.images[0];
    out.screenshot = { ok: Boolean(image && image.data), bytes: image && image.data ? image.data.length : 0, error: shot && shot.error };
  } catch (e) { out.screenshot = { ok: false, error: e.message }; }
  out.speech = { ok: true, platform: process.platform, engine: process.platform === 'darwin' ? 'Apple / Whisper' : 'Windows System.Speech / WinRT', note: '识别准确率与麦克风输入需通过交互式冒烟验证' };
  try { out.browserChannel = await screen.checkBrowserChannel(); } catch (e) { out.browserChannel = { ok: false, reason: e.message, guide: screen.SAFARI_JS_GUIDE }; }
  return out;
}
async function diagnostics(deep) {
  const light = refreshLight();
  let checks = state.deep;
  if (deep) {
    if (state.runningDeep) checks = await state.runningDeep;
    else {
      state.runningDeep = deepChecks();
      try { checks = await state.runningDeep; state.deep = checks; state.deepAt = Date.now(); } finally { state.runningDeep = null; }
    }
  }
  const warnings = [];
  if (light.resources.rssMb > 768) warnings.push({ level: 'warn', code: 'HIGH_MEMORY', text: `主服务内存 ${light.resources.rssMb} MB` });
  if (light.runtime.loadavg[0] > light.runtime.cpus * 2) warnings.push({ level: 'warn', code: 'HIGH_LOAD', text: `系统负载 ${light.runtime.loadavg[0].toFixed(1)}` });
  if (light.resources.cpuPercent > 85) warnings.push({ level: 'warn', code: 'HIGH_CPU', text: `主服务 CPU ${light.resources.cpuPercent}%` });
  if (light.models.queued > 3) warnings.push({ level: 'warn', code: 'MODEL_QUEUE', text: `模型队列 ${light.models.queued} 个等待请求` });
  if (light.models.timeouts > 0) warnings.push({ level: 'warn', code: 'MODEL_TIMEOUT', text: `模型超时累计 ${light.models.timeouts} 次` });
  return { ...light, checks, deepAt: state.deepAt, warnings, samples: state.samples.slice(-60) };
}
function start() { if (!state.timer) { refreshLight(); state.timer = setInterval(refreshLight, 15000); state.timer.unref(); } }
function stop() { if (state.timer) clearInterval(state.timer); state.timer = null; }
module.exports = { diagnostics, refreshLight, start, stop };
