(function (root, factory) { const api = factory(); if (typeof module === 'object' && module.exports) module.exports = api; root.AstraTaskContext = api; })(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const KEY = 'astra.task_context.v1';
  const MAX = 40;
  function storage() { try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch (_) { return null; } }
  function load() { const s = storage(); if (!s) return { tasks: [] }; try { const j = JSON.parse(s.getItem(KEY) || '{}'); return { tasks: Array.isArray(j.tasks) ? j.tasks : [] }; } catch (_) { return { tasks: [] }; } }
  function save(data) { const s = storage(); if (s) try { s.setItem(KEY, JSON.stringify({ tasks: data.tasks.slice(-MAX) })); } catch (_) {} return data; }
  function begin(input) { const d = load(); const task = { id: input.id || 'task_' + Date.now().toString(36), goal: String(input.goal || '').slice(0, 2000), mode: input.mode || 'main', status: 'running', startedAt: Date.now(), updatedAt: Date.now(), actions: [], artifacts: [], summary: '', parentId: input.parentId || null }; d.tasks.push(task); save(d); return task; }
  function update(id, patch) { const d = load(); const t = d.tasks.find((x) => x.id === id); if (!t) return null; Object.assign(t, patch || {}, { updatedAt: Date.now() }); save(d); return t; }
  function action(id, entry) { const d = load(); const t = d.tasks.find((x) => x.id === id); if (!t) return; t.actions.push({ at: Date.now(), ...entry }); if (t.actions.length > 60) t.actions = t.actions.slice(-60); t.updatedAt = Date.now(); save(d); }
  function finish(id, patch) { return update(id, { ...patch, status: (patch && patch.status) || 'done', finishedAt: Date.now() }); }
  function latest() { const d = load(); return d.tasks[d.tasks.length - 1] || null; }
  function hint(exceptId) { const d = load(); const t = [...d.tasks].reverse().find((x) => x.id !== exceptId && x.summary); if (!t) return ''; const acts = (t.actions || []).slice(-8).map((a) => `${a.ok === false ? '失败' : '完成'} ${a.name || a.type || ''} ${a.detail || ''}`).join('；'); return `另一执行模式的最近任务：${t.goal}\n结果：${t.summary}\n最近动作：${acts}`.slice(0, 3500); }
  return { KEY, load, save, begin, update, action, finish, latest, hint };
});
