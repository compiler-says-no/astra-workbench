'use strict';

/**
 * 操作电脑规范层（对齐豆包 computer-operator 的工程约定，纯逻辑可测）：
 *  - 句柄复用：同一应用/窗口跨动作复用绑定，不每步重新枚举；过期/失焦标记后重绑
 *  - AX 树缓存：短 TTL 内复用控件树，签名（应用 + 窗口矩形 + 元素数）变化即失效
 *  - 坐标归一：0–1000 归一坐标与物理像素互转，避免不同分辨率下坐标漂移
 *  - 错误恢复表：把失败归类为可恢复策略，明确哪些重试、哪些交用户选择、哪些不重试
 *
 * 边界：本模块只保管句柄/缓存/坐标与策略，不直接操作系统；真正激活/点击仍走 screen.js 通道。
 */

const HANDLE_TTL_MS = 5 * 60 * 1000; // 句柄 5 分钟未用视为过期
const AX_TTL_MS = 1500; // 控件树 1.5s 内复用

/* ------------------------------ 句柄存储 ------------------------------ */

const handles = new Map();

function normKey(key) {
  return String(key || '').trim().toLowerCase();
}

/** 绑定应用/窗口句柄。meta: { app, windowId, followModal, title } */
function bindHandle(key, meta = {}) {
  const k = normKey(key);
  if (!k) throw new Error('句柄 key 不能为空');
  const now = Date.now();
  const existing = handles.get(k);
  const handle = {
    key: k,
    app: meta.app || '',
    windowId: meta.windowId || null,
    title: meta.title || '',
    followModal: meta.followModal !== false,
    modalFrom: meta.modalFrom !== undefined ? meta.modalFrom : (existing ? existing.modalFrom : null),
    boundAt: existing ? existing.boundAt : now,
    lastUsedAt: now,
    stale: false,
  };
  handles.set(k, handle);
  return handle;
}

function getHandle(key) {
  const h = handles.get(normKey(key));
  if (!h || h.stale) return null;
  if (Date.now() - h.lastUsedAt > HANDLE_TTL_MS) {
    h.stale = true;
    return null;
  }
  h.lastUsedAt = Date.now();
  return h;
}

function touchHandle(key) {
  const h = handles.get(normKey(key));
  if (h) h.lastUsedAt = Date.now();
  return h || null;
}

function markHandleStale(key, reason) {
  const h = handles.get(normKey(key));
  if (h) { h.stale = true; h.staleReason = reason || ''; }
  return h || null;
}

function releaseHandle(key) {
  return handles.delete(normKey(key));
}

function listHandles() {
  return Array.from(handles.values()).map((h) => ({ ...h }));
}

function clearHandles() {
  handles.clear();
}

/* ------------------------------ AX 树缓存 ------------------------------ */

const axCache = new Map();

function axSignature(tree) {
  if (!tree || typeof tree !== 'object') return '';
  const win = tree.window || {};
  return [
    tree.app || '',
    Math.round(win.x || 0), Math.round(win.y || 0), Math.round(win.w || 0), Math.round(win.h || 0),
    Array.isArray(tree.elements) ? tree.elements.length : 0,
  ].join('|');
}

function cacheAx(key, tree, ttlMs = AX_TTL_MS) {
  const k = normKey(key);
  if (!k || !tree) return;
  axCache.set(k, { tree, signature: axSignature(tree), savedAt: Date.now(), ttlMs });
}

function getCachedAx(key) {
  const k = normKey(key);
  const hit = axCache.get(k);
  if (!hit) return null;
  if (Date.now() - hit.savedAt > hit.ttlMs) { axCache.delete(k); return null; }
  return hit.tree;
}

function invalidateAx(key) {
  if (key == null) axCache.clear();
  else axCache.delete(normKey(key));
}

/* ------------------------------ 坐标归一（0–1000） ------------------------------ */

function clamp01(n) { return Math.max(0, Math.min(1, Number(n) || 0)); }

function toNormalized(x, y, screenW, screenH) {
  const w = Number(screenW) || 1;
  const h = Number(screenH) || 1;
  return { nx: Math.round(clamp01(x / w) * 1000), ny: Math.round(clamp01(y / h) * 1000) };
}

function fromNormalized(nx, ny, screenW, screenH) {
  const w = Number(screenW) || 1;
  const h = Number(screenH) || 1;
  return {
    x: Math.round(clamp01(Number(nx) / 1000) * w),
    y: Math.round(clamp01(Number(ny) / 1000) * h),
  };
}

/* ------------------------------ 错误恢复策略表 ------------------------------ */

const RECOVERY = {
  'stale-tree': { retry: 1, action: 'refresh-ax', note: '控件树已过期，刷新控件树后重试一次' },
  'lost-focus': { retry: 1, action: 'refocus', note: '目标失焦，重新激活前台窗口后重试' },
  'ambiguous-app': { retry: 0, action: 'list-candidates', note: '存在多个同名进程，列出候选交用户/模型选择，不猜测' },
  'missing-handle': { retry: 1, action: 'rebind', note: '句柄失效，重新枚举并绑定后重试' },
  'permission': { retry: 0, action: 'request-permission', note: '权限不足，提示授权，不自动重试' },
  'not-found': { retry: 0, action: 'fallback-coordinate', note: '控件未在树中命中，回退截图坐标点击' },
  unknown: { retry: 0, action: 'abort', note: '未归类错误，停止并如实反馈' },
};

function classifyError(err, ctx = {}) {
  const msg = String((err && (err.message || err.error)) || err || '').toLowerCase();
  if (/permission|授权|辅助功能|accessibility|no_speech|mic/i.test(msg)) return 'permission';
  if (/失焦|focus|not focused|foreground/i.test(msg)) return 'lost-focus';
  if (/多个|歧义|ambiguous|multiple/i.test(msg)) return 'ambiguous-app';
  if (/句柄|handle|绑定|rebind/i.test(msg)) return 'missing-handle';
  if (/过期|stale|changed|界面已变/i.test(msg)) return 'stale-tree';
  if (/找不到|未命中|not found|no-candidate/i.test(msg)) return 'not-found';
  if (ctx && ctx.stale) return 'stale-tree';
  return 'unknown';
}

function recoveryFor(kind) {
  return RECOVERY[kind] || RECOVERY.unknown;
}

/* ------------------------------ 模态弹窗主动跟随 ------------------------------ */

const MODAL_ROLES = ['AXDialog', 'AXSheet', 'dialog', 'sheet', 'modal', 'alert'];

/**
 * 模态弹窗主动跟随：绑定了 followModal 的句柄，在窗口列表里发现同应用的模态
 * 窗口时自动把绑定切过去；关闭后自动切回主窗口。
 * windows: [{ id, title, app, role, isModal, focused, x, y, w, h }]（按前台层级排列，越靠前越顶层）
 * 返回 { followed, windowId, title, previousWindowId, reason? } 或 { followed:false }
 */
function followModal(key, windows) {
  const h = handles.get(normKey(key));
  if (!h || h.stale) return { followed: false, reason: 'handle-missing' };
  if (!h.followModal) return { followed: false, reason: 'follow-disabled' };
  const list = Array.isArray(windows) ? windows : [];
  const own = list.filter((w) => w && (!h.app || normKey(w.app) === normKey(h.app)));
  const modals = own.filter((w) => w.isModal || MODAL_ROLES.includes(String(w.role || '').toLowerCase()));
  if (modals.length) {
    // 焦点优先，其次取最顶层（列表靠前）
    const target = modals.find((w) => w.focused) || modals[0];
    const prev = h.windowId;
    if (String(target.id) === String(prev)) {
      h.lastUsedAt = Date.now();
      return { followed: false, reason: 'already-on-modal', windowId: prev };
    }
    const next = bindHandle(h.key, { app: h.app, windowId: target.id, title: target.title || '', followModal: true, modalFrom: prev });
    return { followed: true, windowId: target.id, title: target.title || '', previousWindowId: prev, reason: 'modal-opened' };
  }
  // 没有模态了：如果当前还挂在模态上，切回主窗口
  if (h.modalFrom != null) {
    const main = own.find((w) => String(w.id) === String(h.modalFrom));
    const prev = h.windowId;
    if (main) {
      const next = bindHandle(h.key, { app: h.app, windowId: main.id, title: main.title || '', followModal: true, modalFrom: null });
      return { followed: true, windowId: main.id, title: main.title || '', previousWindowId: prev, reason: 'modal-closed' };
    }
    markHandleStale(h.key, 'modal-gone');
    return { followed: false, reason: 'modal-gone', stale: true, previousWindowId: prev };
  }
  // 没有模态、也不在模态上：绑定的窗口从列表里消失（被关掉）时如实标记
  if (h.windowId != null && own.length && !own.some((w) => String(w.id) === String(h.windowId))) {
    markHandleStale(h.key, 'window-gone');
    return { followed: false, reason: 'window-gone', stale: true, previousWindowId: h.windowId };
  }
  return { followed: false, reason: 'no-modal' };
}

/* ------------------------------ 多桌面 / 跨显示器句柄迁移 ------------------------------ */

/** 点落在哪个显示器（按中心点判断，找不到给主屏/第一个） */
function displayOfPoint(displays, x, y) {
  const list = Array.isArray(displays) ? displays : [];
  if (!list.length) return null;
  const px = Number(x) || 0;
  const py = Number(y) || 0;
  const hit = list.find((d) => px >= d.x && px < d.x + d.w && py >= d.y && py < d.y + d.h);
  if (hit) return hit;
  return list.find((d) => d.primary) || list[0];
}

/**
 * 跨显示器迁移：窗口矩形中心点落到了别的显示器时，迁移句柄的 display 绑定，
 * 并给出归一坐标应改用的目标屏尺寸。
 * rect: { x, y, w, h }（窗口当前矩形）；displays: [{ id, x, y, w, h, primary }]
 * 返回 { migrated, displayId, previousDisplayId, display, reason? }
 */
function migrateDisplay(key, displays, rect) {
  const h = handles.get(normKey(key));
  if (!h || h.stale) return { migrated: false, reason: 'handle-missing' };
  const r = rect && Number.isFinite(Number(rect.x)) ? rect : null;
  if (!r) return { migrated: false, reason: 'rect-missing' };
  const cx = Number(r.x) + Number(r.w || 0) / 2;
  const cy = Number(r.y) + Number(r.h || 0) / 2;
  const d = displayOfPoint(displays, cx, cy);
  if (!d) return { migrated: false, reason: 'no-display' };
  const prev = h.displayId != null ? h.displayId : null;
  h.displayId = d.id != null ? d.id : h.displayId;
  h.display = { x: d.x, y: d.y, w: d.w, h: d.h };
  if (prev != null && String(prev) === String(h.displayId)) {
    return { migrated: false, displayId: h.displayId, display: h.display, reason: 'same-display' };
  }
  h.previousDisplayId = prev;
  h.migratedAt = Date.now();
  touchHandle(h.key);
  return { migrated: prev != null, displayId: h.displayId, previousDisplayId: prev, display: h.display, reason: prev != null ? 'cross-display' : 'first-bind' };
}

/* ------------------------------ 恢复表执行闭环 ------------------------------ */

/**
 * 按恢复表自动重试的执行闭环：taskFn 抛错/返回 {error} 后自动分类，
 * 按恢复表执行对应 hook（刷新控件树/重新聚焦/重绑句柄）再重试；
 * 不可重试的归类如实终止：list-candidates 交回候选不猜测，
 * permission/fallback-coordinate/abort 也不再重试。
 * opts: { classify?, ctx?, maxRetry?, hooks: { 'refresh-ax', refocus, rebind, 'list-candidates', 'fallback-coordinate' } }
 * 返回 { ok, result, attempts } 或 { ok:false, kind, action, note, error, attempts, candidates?, needsChoice? }
 */
async function runWithRecovery(taskFn, opts = {}) {
  const hooks = opts.hooks || {};
  const classify = opts.classify || ((e, c) => classifyError(e, c));
  const maxRetry = Number.isFinite(opts.maxRetry) ? opts.maxRetry : null;
  const ictx = opts.ctx || {};
  let attempts = 0;
  let lastErr = null;
  for (;;) {
    let r;
    try {
      r = await taskFn(attempts);
    } catch (e) {
      r = { error: (e && e.message) || String(e) };
    }
    attempts++;
    if (r && !r.error) return { ok: true, result: r, attempts };
    lastErr = r && r.error ? r.error : r;
    const kind = classify(lastErr, ictx);
    const rec = recoveryFor(kind);
    const retryCap = maxRetry != null ? maxRetry : rec.retry;
    const canRetry = attempts <= retryCap && retryCap > 0;
    if (canRetry && rec.action === 'refresh-ax' && typeof hooks['refresh-ax'] === 'function') {
      await hooks['refresh-ax'](lastErr, ictx);
      continue;
    }
    if (canRetry && rec.action === 'refocus' && typeof hooks.refocus === 'function') {
      await hooks.refocus(lastErr, ictx);
      continue;
    }
    if (canRetry && rec.action === 'rebind' && typeof hooks.rebind === 'function') {
      await hooks.rebind(lastErr, ictx);
      continue;
    }
    if (rec.action === 'list-candidates' && typeof hooks['list-candidates'] === 'function') {
      const candidates = await hooks['list-candidates'](lastErr, ictx);
      return { ok: false, kind, action: 'list-candidates', note: rec.note, candidates: candidates || [], needsChoice: true, error: lastErr, attempts };
    }
    return { ok: false, kind, action: rec.action, note: rec.note, error: lastErr, attempts, allowCoordinateFallback: rec.action === 'fallback-coordinate' };
  }
}

function reset() {
  handles.clear();
  axCache.clear();
}

module.exports = {
  bindHandle, getHandle, touchHandle, markHandleStale, releaseHandle, listHandles, clearHandles,
  cacheAx, getCachedAx, invalidateAx, axSignature,
  toNormalized, fromNormalized,
  RECOVERY, classifyError, recoveryFor,
  followModal, migrateDisplay, displayOfPoint, runWithRecovery, MODAL_ROLES,
  HANDLE_TTL_MS, AX_TTL_MS,
  reset,
};
