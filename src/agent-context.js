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

function reset() {
  handles.clear();
  axCache.clear();
}

module.exports = {
  bindHandle, getHandle, touchHandle, markHandleStale, releaseHandle, listHandles, clearHandles,
  cacheAx, getCachedAx, invalidateAx, axSignature,
  toNormalized, fromNormalized,
  RECOVERY, classifyError, recoveryFor,
  HANDLE_TTL_MS, AX_TTL_MS,
  reset,
};
