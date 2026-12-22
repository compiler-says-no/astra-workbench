/* Astra Skydive 性能指标与需求目标验收（浏览器/Node 共用） */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AstraPerf = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const TARGETS = [
    { key: 'screenshot', label: '截图耗时', metric: 'p95_ms', limit: 200, unit: 'ms', note: '文档目标 <200ms（理想 50ms）' },
    { key: 'observe', label: '感知 / 控件读取', metric: 'p95_ms', limit: 300, unit: 'ms', note: '文档目标 屏幕变化响应 <200ms（含轮询放宽至 300ms）' },
    { key: 'act', label: '单步动作', metric: 'p95_ms', limit: 800, unit: 'ms', note: '鼠标/键盘动作 + 本地校验' },
    { key: 'plan', label: '模型规划响应', metric: 'p95_ms', limit: 5000, unit: 'ms', note: '文档目标 首次响应 <5s（理想 <1s）' },
    { key: 'overlay', label: 'Overlay 标注', metric: 'p95_ms', limit: 100, unit: 'ms', note: '标注显示延迟' },
    { key: 'task', label: '任务成功率', metric: 'success_rate', limit: 85, unit: '%', note: '文档目标 ≥85%（理想 95%）' },
    { key: 'mouse', label: '鼠标操作延迟', metric: 'p95_ms', limit: 120, unit: 'ms', note: '鼠标移动/点击端到端延迟' },
    { key: 'estop', label: '急停响应', metric: 'p95_ms', limit: 300, unit: 'ms', note: '急停触发到动作停止' },
    { key: 'changedetect', label: '屏幕变化检测', metric: 'p95_ms', limit: 200, unit: 'ms', note: '变化帧检测延迟' },
    { key: 'firstai', label: '首次 AI 响应', metric: 'p95_ms', limit: 5000, unit: 'ms', note: '文档目标 首次响应 <5s（理想 <1s）' },
    { key: 'voicefirst', label: '语音首响', metric: 'p95_ms', limit: 1500, unit: 'ms', note: '语音输入到开始识别/响应' },
    { key: 'capturefps', label: '采集 FPS', metric: 'avg_value', limit: 15, higher: true, unit: 'fps', note: '自适应持续采集目标 15–30 FPS' },
    { key: 'memory', label: '主服务内存', metric: 'avg_value', limit: 768, unit: 'MB', note: '持续采样；超过 768 MB 告警' },
    { key: 'cpu', label: '主服务 CPU', metric: 'avg_value', limit: 85, unit: '%', note: '持续采样；超过 85% 告警' },
    { key: 'queue', label: '模型队列堆积', metric: 'avg_value', limit: 3, unit: '个', note: '超过 3 个等待请求告警' },
    { key: 'modeltimeout', label: '模型超时次数', metric: 'count', limit: 0, unit: '次', note: '模型请求超时累计次数' },
    { key: 'servicedown', label: '本地服务失败', metric: 'count', limit: 0, unit: '次', note: '连续读取诊断服务失败' },
    { key: 'realtask', label: '真实任务数', metric: 'count', limit: 1, higher: true, unit: '个', note: '真实运行的 Skydive 任务样本' },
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
    if (unit === '%' || unit === 'fps' || unit === '个' || unit === 'MB' || unit === '次') return v + unit;
    return v >= 1000 ? (v / 1000).toFixed(2) + 's' : v + 'ms';
  }

  return { TARGETS, createTracker, record, recordTask, summarize, evaluateTargets, pct, formatValue };
});