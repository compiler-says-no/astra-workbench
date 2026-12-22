/* Astra Skydive · 长期流程挖掘（浏览器 / Node 共用）
 * 把每次运行的目标文本与动作序列抽象为特征，按“目标相似度 + 动作序列相似度”聚类，
 * 同一流程反复出现（默认 ≥2 次）时生成自动化建议；数据只保存在本机。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AstraWorkflowMiner = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const KEY = 'astra.workflow_miner.v1';
  const DEFAULTS = { goalThreshold: 0.5, seqThreshold: 0.7, minCount: 2, maxClusters: 60 };
  const STOP = new Set(['这个', '那个', '一下', '帮我', '请', '把', '的', '了', '在', '里', '中', '到', '和', '与', '然后', '接着', '一个', '电脑', '屏幕', '当前']);

  function normText(v) {
    return String(v == null ? '' : v).toLowerCase().replace(/[\s\u3000]+/g, ' ').replace(/[，。,.!！?？;；:："'“”‘’()（）\[\]【】{}<>《》]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function tokens(text) {
    const s = normText(text);
    const out = new Set();
    const latin = s.match(/[a-z0-9_]{2,}/g) || [];
    for (const w of latin) out.add(w);
    const cjk = s.replace(/[a-z0-9_]+/g, ' ').match(/[\u4e00-\u9fff]+/g) || [];
    for (const seg of cjk) {
      if (seg.length === 1) { out.add(seg); continue; }
      for (let i = 0; i < seg.length - 1; i++) {
        const bg = seg.slice(i, i + 2);
        if (!STOP.has(bg)) out.add(bg);
      }
    }
    return out;
  }

  function jaccard(a, b) {
    if (!a.size || !b.size) return 0;
    let inter = 0;
    for (const x of a) if (b.has(x)) inter += 1;
    return inter / (a.size + b.size - inter);
  }

  function normalizeAction(a) {
    if (a == null) return '';
    if (typeof a === 'string') return normText(a).slice(0, 60);
    if (typeof a !== 'object') return String(a);
    const name = normText(a.action || a.type || a.name || a.kind || '');
    const bits = [];
    for (const k of ['text', 'title', 'target', 'target_text', 'name', 'app', 'keys', 'key', 'direction', 'query', 'summary']) {
      if (a[k] != null && String(a[k]).trim()) bits.push(normText(a[k]).slice(0, 30));
    }
    return (name + (bits.length ? ':' + bits.join('|') : '')).slice(0, 72);
  }

  function actionSeq(actions) {
    if (!Array.isArray(actions)) return [];
    return actions.map(normalizeAction).filter(Boolean).slice(0, 40);
  }

  function lcsLen(a, b) {
    if (!a.length || !b.length) return 0;
    let prev = new Array(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
      const cur = new Array(b.length + 1).fill(0);
      for (let j = 1; j <= b.length; j++) {
        cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
      }
      prev = cur;
    }
    return prev[b.length];
  }

  function seqSimilarity(a, b) {
    if (!a.length || !b.length) return 0;
    const lcs = lcsLen(a, b);
    const ratio = (2 * lcs) / (a.length + b.length);
    // 关键动作是否相似（忽略坐标差异）
    const setA = new Set(a.map((x) => x.split(':')[0]));
    const setB = new Set(b.map((x) => x.split(':')[0]));
    return Math.max(ratio, jaccard(setA, setB) * 0.8);
  }

  function emptyStore() {
    return { version: 1, clusters: [], updatedAt: 0 };
  }

  function normalizeStore(store) {
    if (!store || typeof store !== 'object' || !Array.isArray(store.clusters)) return emptyStore();
    return store;
  }

  function similarRun(run, cluster, opts) {
    if (!cluster || !cluster.goalTokens) return 0;
    const g = jaccard(run.goalTokens, new Set(cluster.goalTokens));
    const s = seqSimilarity(run.seq, Array.isArray(cluster.seq) ? cluster.seq : []);
    run._debug = { goalSim: g, seqSim: s };
    const goalHit = g >= opts.goalThreshold;
    const seqHit = run.seq.length >= 2 && s >= opts.seqThreshold;
    if (!goalHit && !seqHit) return 0;
    return Math.max(g, s * 0.95);
  }

  function recordRun(store, rawRun, options) {
    const opts = { ...DEFAULTS, ...(options || {}) };
    const st = normalizeStore(store);
    const now = Number(rawRun && rawRun.at) || Date.now();
    const goal = String((rawRun && rawRun.goal) || '').trim();
    const seq = actionSeq(rawRun && rawRun.actions);
    const run = {
      goal,
      goalText: normText(goal),
      goalTokens: tokens(goal),
      seq,
      apps: Array.isArray(rawRun && rawRun.apps) ? rawRun.apps.slice(0, 8) : [],
      macroActions: Array.isArray(rawRun && rawRun.macroActions) ? rawRun.macroActions.slice(0, 40) : [],
      ok: rawRun && rawRun.ok !== false,
      at: now,
    };
    if (!run.goalText && !run.seq.length) return { store: st, cluster: null, matched: false };

    let best = null;
    let bestCluster = null;
    for (const c of st.clusters) {
      const score = similarRun(run, c, opts);
      if (score > best) { best = score; bestCluster = c; }
    }

    if (bestCluster && best >= 0.45) {
      bestCluster.count = (bestCluster.count || 0) + 1;
      if (run.ok) bestCluster.ok = (bestCluster.ok || 0) + 1;
      bestCluster.lastAt = now;
      bestCluster.score = Math.round((Number(bestCluster.score || 0) * 0.7 + best * 0.3) * 100) / 100;
      bestCluster.samples = Array.isArray(bestCluster.samples) ? bestCluster.samples : [];
      bestCluster.samples.push({ goal: goal.slice(0, 120), at: now, ok: run.ok });
      if (bestCluster.samples.length > 12) bestCluster.samples.shift();
      if (goal) bestCluster.goal = goal.slice(0, 120);
      if (run.macroActions.length) {
        bestCluster.macroActions = run.macroActions;
        bestCluster.actionCount = run.macroActions.length;
      }
      if (run.seq.length) bestCluster.seq = run.seq;
      // 合并新出现的目标词，提升下次不同说法命中率
      const merged = new Set([...(bestCluster.goalTokens || []), ...run.goalTokens]);
      bestCluster.goalTokens = Array.from(merged).slice(0, 80);
      bestCluster.lastBestSimilarity = Math.round(best * 100) / 100;
      st.updatedAt = now;
      return { store: st, cluster: bestCluster, matched: true, similarity: Math.round(best * 100) / 100 };
    }

    const cluster = {
      id: 'wf_' + now.toString(36) + '_' + Math.random().toString(36).slice(2, 7),
      goal: goal.slice(0, 120),
      goalTokens: Array.from(run.goalTokens).slice(0, 80),
      seq: run.seq,
      apps: run.apps,
      macroActions: run.macroActions,
      actionCount: run.macroActions.length,
      count: 1,
      ok: run.ok ? 1 : 0,
      score: 1,
      createdAt: now,
      lastAt: now,
      dismissed: false,
      saved: false,
      samples: [{ goal: goal.slice(0, 120), at: now, ok: run.ok }],
    };
    st.clusters.push(cluster);
    if (st.clusters.length > opts.maxClusters) {
      st.clusters.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
      st.clusters = st.clusters.slice(0, opts.maxClusters);
    }
    st.updatedAt = now;
    return { store: st, cluster, matched: false, similarity: 0 };
  }

  function suggestions(store, options) {
    const opts = { ...DEFAULTS, ...(options || {}) };
    const st = normalizeStore(store);
    return st.clusters
      .filter((c) => (c.count || 0) >= opts.minCount && !c.dismissed && !c.saved)
      .map((c) => ({
        id: c.id,
        goal: c.goal,
        count: c.count || 0,
        okCount: c.ok || 0,
        actionCount: c.actionCount || (Array.isArray(c.macroActions) ? c.macroActions.length : 0),
        canSaveMacro: Array.isArray(c.macroActions) && c.macroActions.length > 0,
        score: Math.round(((c.count || 0) * (0.6 + Number(c.score || 0) * 0.4)) * 100) / 100,
        lastAt: c.lastAt || 0,
        samples: c.samples || [],
      }))
      .sort((a, b) => b.score - a.score || b.lastAt - a.lastAt);
  }

  function dismiss(store, id) {
    const st = normalizeStore(store);
    const c = st.clusters.find((x) => x.id === id);
    if (c) { c.dismissed = true; st.updatedAt = Date.now(); }
    return st;
  }

  function markSaved(store, id) {
    const st = normalizeStore(store);
    const c = st.clusters.find((x) => x.id === id);
    if (c) { c.saved = true; st.updatedAt = Date.now(); }
    return st;
  }

  function load(storage, key) {
    try {
      const raw = storage && storage.getItem(key || KEY);
      if (!raw) return emptyStore();
      return normalizeStore(JSON.parse(raw));
    } catch (_) {
      return emptyStore();
    }
  }

  function save(storage, store, key) {
    try {
      if (storage) storage.setItem(key || KEY, JSON.stringify(normalizeStore(store)));
      return true;
    } catch (_) {
      return false;
    }
  }

  return {
    KEY, DEFAULTS, normText, tokens, jaccard, normalizeAction, actionSeq, seqSimilarity,
    createStore: emptyStore, recordRun, suggestions, dismiss, markSaved, load, save,
  };
});
