/* Astra Skydive 性能指标与需求目标验收（浏览器/Node 共用） */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AstraPerf = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const TARGETS = [
    { key: 'screenshot', metric: 'p95_ms', limit: 200, unit: 'ms' },
    { key: 'observe', metric: 'p95_ms', limit: 300, unit: 'ms' },
    { key: 'act', metric: 'p95_ms', limit: 800, unit: 'ms' },
    { key: 'plan', metric: 'p95_ms', limit: 5000, unit: 'ms' },
    { key: 'overlay', metric: 'p95_ms', limit: 100, unit: 'ms' },
    { key: 'task', metric: 'success_rate', limit: 85, unit: '%' },
    { key: 'mouse', metric: 'p95_ms', limit: 120, unit: 'ms' },
    { key: 'estop', metric: 'p95_ms', limit: 300, unit: 'ms' },
    { key: 'changedetect', metric: 'p95_ms', limit: 200, unit: 'ms' },
    { key: 'firstai', metric: 'p95_ms', limit: 5000, unit: 'ms' },
    { key: 'voicefirst', metric: 'p95_ms', limit: 1500, unit: 'ms' },
    { key: 'capturefps', metric: 'avg_value', limit: 15, higher: true, unit: 'fps' },
    { key: 'memory', metric: 'avg_value', limit: 768, unit: 'MB' },
    { key: 'cpu', metric: 'avg_value', limit: 85, unit: '%' },
    { key: 'queue', metric: 'avg_value', limit: 3, unit: 'n' },
    { key: 'modeltimeout', metric: 'count', limit: 0, unit: 'n' },
    { key: 'servicedown', metric: 'count', limit: 0, unit: 'n' },
    { key: 'realtask', metric: 'count', limit: 1, higher: true, unit: 'n' },
  ];

  function pct(arr, p) {
    if (!arr || !arr.length) return null;
    const a = arr.slice().sort((x, y) => x - y);
    return a[Math.min(a.length - 1, Math.max(0, Math.floor(a.length * p)))];
  }

  function createTracker() {
    return { samples: {}, tasks: { ok: 0, total: 0 }, startedAt: Date.now() };
  }

  function record(tracker, key, ms) {
    if (!tracker || !key) return;
    const v = Number(ms);
    if (!Number.isFinite(v) || v < 0) return;
    if (!Array.isArray(tracker.samples[key])) tracker.samples[key] = [];
    tracker.samples[key].push(Math.round(v));
    if (tracker.samples[key].length > 200) tracker.samples[key].shift();
  }

  function recordTask(tracker, ok) {
    if (!tracker) return;
    if (!tracker.tasks) tracker.tasks = { ok: 0, total: 0 };
    tracker.tasks.total += 1;
    if (ok) tracker.tasks.ok += 1;
  }

  function summaryFor(key, arr) {
    if (!arr || !arr.length) return { count: 0, p50_ms: null, p95_ms: null, avg_ms: null };
    return {
      count: arr.length,
      p50_ms: pct(arr, 0.5),
      p95_ms: pct(arr, 0.95),
      avg_ms: Math.round(arr.reduce((a, b) => a + b, 0) / arr.length),
      avg_value: Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10,
    };
  }

  function summarize(tracker) {
    const t = tracker || createTracker();
    const types = {};
    for (const [k, arr] of Object.entries(t.samples || {})) types[k] = summaryFor(k, arr);
    const tasks = t.tasks || { ok: 0, total: 0 };
    types.task = {
      count: tasks.total,
      ok: tasks.ok,
      success_rate: tasks.total ? Math.round((tasks.ok / tasks.total) * 100) : null,
      p50_ms: null,
      p95_ms: null,
      avg_ms: null,
    };
    return { types, startedAt: t.startedAt || 0, elapsed_ms: t.startedAt ? Date.now() - t.startedAt : 0 };
  }

  function evaluateTargets(tracker) {
    const sum = summarize(tracker);
    return TARGETS.map((target) => {
      const s = sum.types[target.key] || { count: 0 };
      let value = null;
      if (target.metric === 'success_rate') value = s.success_rate;
      else if (target.metric === 'count') value = s.count ? s.count : null;
      else if (typeof s[target.metric] === 'number') value = s[target.metric];
      let status = 'no-data';
      if (value !== null && value !== undefined) {
        const higher = target.higher || target.metric === 'success_rate';
        status = higher ? (value >= target.limit ? 'pass' : 'fail') : (value <= target.limit ? 'pass' : 'fail');
      }
      return { ...target, value, status, count: s.count || 0 };
    });
  }

  function formatValue(v, unit) {
    if (v === null || v === undefined) return '—';
    if (unit === '%' || unit === 'fps' || unit === 'MB') return v + unit;
    if (unit === 'n') return String(v);
    return v >= 1000 ? (v / 1000).toFixed(2) + 's' : v + 'ms';
  }

  return { TARGETS, createTracker, record, recordTask, summarize, evaluateTargets, pct, formatValue };
});