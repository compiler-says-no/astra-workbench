(function (root, factory) { const api = factory(); if (typeof module === 'object' && module.exports) module.exports = api; root.AstraRuntimeMonitor = api; })(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const root = typeof globalThis !== 'undefined' ? globalThis : this;
  const tr = (k, v) => (root.AstraI18n && root.AstraI18n.t) ? root.AstraI18n.t(k, v) : k;
  let timer = null, running = false, failures = 0, lastAlertAt = 0, lastTimeouts = 0;
  const state = { latest: null, alerts: [] };
  function thresholds(d) { const a = []; if (!d) return a; if (d.resources && d.resources.rssMb > 768) a.push({ code: 'HIGH_MEMORY', args: { mem: d.resources.rssMb }, text: tr('alert_HIGH_MEMORY', { mem: d.resources.rssMb }) }); if (d.runtime && d.runtime.loadavg && d.runtime.loadavg[0] > d.runtime.cpus * 2) a.push({ code: 'HIGH_LOAD', args: { load: d.runtime.loadavg[0].toFixed(1) }, text: tr('alert_HIGH_LOAD', { load: d.runtime.loadavg[0].toFixed(1) }) }); if (d.resources && d.resources.cpuPercent > 85) a.push({ code: 'HIGH_CPU', args: { cpu: d.resources.cpuPercent }, text: tr('alert_HIGH_CPU', { cpu: d.resources.cpuPercent }) }); if (d.models && d.models.queued > 3) a.push({ code: 'MODEL_QUEUE', args: { n: d.models.queued }, text: tr('alert_MODEL_QUEUE', { n: d.models.queued }) }); if (failures >= 3) a.push({ code: 'SERVICE_UNAVAILABLE', args: {}, text: tr('alert_SERVICE_UNAVAILABLE') }); return a; }
  async function sample() {
    if (running || typeof fetch !== 'function') return state;
    running = true;
    try {
      const r = await fetch('/api/diagnostics?light=1', { cache: 'no-store' }); const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`);
      failures = 0; state.latest = d;
      if (root.AstraPerf && root.AstraPerf.tracker) { root.AstraPerf.tracker.record('memory', d.resources.rssMb, { unit: 'MB' }); root.AstraPerf.tracker.record('load', d.runtime.loadavg[0]); root.AstraPerf.tracker.record('cpu', d.resources.cpuPercent); root.AstraPerf.tracker.record('queue', d.models.queued); const t = Number(d.models.timeouts) || 0; if (t > lastTimeouts) root.AstraPerf.tracker.record('modeltimeout', t - lastTimeouts); lastTimeouts = t; }
    } catch (_) { failures++; if (root.AstraPerf && root.AstraPerf.tracker) root.AstraPerf.tracker.record('servicedown', 1); }
    state.alerts = thresholds(state.latest); running = false;
    if (state.alerts.length && Date.now() - lastAlertAt > 120000 && typeof root.toast === 'function') { root.toast(state.alerts[0].text, 'warn'); lastAlertAt = Date.now(); }
    if (typeof root.dispatchEvent === 'function' && typeof CustomEvent === 'function') root.dispatchEvent(new CustomEvent('astra:runtime-sample', { detail: state }));
    return state;
  }
  function start(ms) { if (timer) return; sample(); timer = setInterval(sample, Math.max(5000, ms || 15000)); }
  function stop() { if (timer) clearInterval(timer); timer = null; }
  return { state, sample, start, stop, thresholds };
});
