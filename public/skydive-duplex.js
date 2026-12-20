/* Astra 工作台 · Skydive 实验性全双工核心
 * 作用：提供 Planner / Executor / Perception 三角色共享的事件总线、状态版本协调器、
 * 有界动作队列、抢占重规划与预规划过期校验。不依赖 DOM，可在浏览器与 Node 测试中复用。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SkydiveDuplex = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PRIORITY = { low: 1, normal: 2, high: 3, critical: 4 };

  class DuplexEventBus {
    constructor(logLimit) {
      this.listeners = new Map();
      this.log = [];
      this.logLimit = logLimit || 120;
    }

    on(type, fn) {
      if (typeof fn !== 'function') return function () {};
      const set = this.listeners.get(type) || new Set();
      set.add(fn);
      this.listeners.set(type, set);
      return () => {
        const cur = this.listeners.get(type);
        if (cur) {
          cur.delete(fn);
          if (!cur.size) this.listeners.delete(type);
        }
      };
    }

    once(type, fn) {
      const off = this.on(type, (payload) => {
        off();
        fn(payload);
      });
      return off;
    }

    emit(type, payload) {
      const evt = { type, at: Date.now(), payload: payload || {} };
      this.log.push(evt);
      if (this.log.length > this.logLimit) this.log.shift();
      const set = this.listeners.get(type);
      if (set) {
        for (const fn of Array.from(set)) {
          try {
            fn(evt.payload, evt);
          } catch (_) {
            /* 单个监听者异常不影响工作流 */
          }
        }
      }
      const all = this.listeners.get('*');
      if (all) {
        for (const fn of Array.from(all)) {
          try {
            fn(evt.payload, evt);
          } catch (_) {
            /* ignore */
          }
        }
      }
      return evt;
    }
  }

  class DuplexCoordinator {
    constructor(opts) {
      const o = opts || {};
      this.runId = String(o.runId || 'run');
      this.maxAhead = Math.max(1, Math.min(8, Number(o.maxAhead) || 3));
      this.bus = new DuplexEventBus();
      this.onPreempt = typeof o.onPreempt === 'function' ? o.onPreempt : function () {};
      this.epoch = 1;
      this.observationVersion = 1;
      this.actionSeq = 0;
      this.planSeq = 0;
      this.queue = [];
      this.executing = null;
      this.stopped = false;
      this.barriers = new Set();
      this._takeWaiters = [];
      this._spaceWaiters = [];
      this._barrierWaiters = [];
      this._plannableWaiters = [];
      this.stats = {
        plans: 0,
        queued: 0,
        completed: 0,
        preempts: 0,
        dropped: 0,
        stale: 0,
        perceptionChanges: 0,
        maxQueueSeen: 0,
      };
      this.eventLog = [];
      this._emit = (type, payload) => {
        this.eventLog.push({ type, at: Date.now(), payload: payload || {} });
        if (this.eventLog.length > 120) this.eventLog.shift();
        this.bus.emit(type, payload);
      };
    }

    get pendingCount() {
      return this.queue.length;
    }

    get busy() {
      return Boolean(this.executing);
    }

    beginPlan(opts) {
      const o = opts || {};
      this.planSeq += 1;
      this.stats.plans += 1;
      const plan = {
        runId: this.runId,
        planId: `${this.runId}:p${this.planSeq}`,
        step: Number(o.step) || this.planSeq,
        epoch: this.epoch,
        observationVersion: this.observationVersion,
        // 在上一轮动作还在执行时启动的规划属于“预测性预规划”，执行前必须通过版本校验
        speculative: Boolean(o.speculative || this.executing),
      };
      this._emit('plan:start', plan);
      return plan;
    }

    bumpObservation(source, detail) {
      this.observationVersion += 1;
      this.stats.perceptionChanges += 1;
      const evt = {
        runId: this.runId,
        epoch: this.epoch,
        observationVersion: this.observationVersion,
        source: String(source || 'unknown'),
        detail: detail || {},
        at: Date.now(),
      };
      this._emit('perception:change', evt);
      return evt;
    }

    _wakeSpaceWaiters() {
      const list = this._spaceWaiters.splice(0);
      for (const w of list) w();
    }

    _wakePlannableWaiters() {
      const list = this._plannableWaiters.splice(0);
      for (const w of list) w();
    }

    _wakeBarrierWaiters() {
      const list = this._barrierWaiters.splice(0);
      for (const w of list) w();
    }

    _wakeTakeWaiters() {
      while (this._takeWaiters.length && (this.queue.length || this.stopped)) {
        const w = this._takeWaiters.shift();
        w(this._dequeue());
      }
    }

    _dequeue() {
      if (this.stopped) return null;
      if (!this.queue.length) return null;
      const item = this.queue.shift();
      this.executing = item;
      this._wakeSpaceWaiters();
      // 队列已清空但 Executor 仍在执行最后一个动作：这是启动预测性预规划的并发窗口
      if (this.queue.length === 0) this._wakePlannableWaiters();
      this._emit('action:start', item);
      return item;
    }

    async waitForSpace(signal) {
      for (;;) {
        if (signal && signal.aborted) throw makeAbortError();
        if (this.stopped) return false;
        if (this.queue.length < this.maxAhead) return true;
        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            if (signal) signal.removeEventListener('abort', finish);
            resolve();
          };
          this._spaceWaiters.push(finish);
          if (signal) signal.addEventListener('abort', finish, { once: true });
        });
      }
    }

    _stale(action, m, reason) {
      if (reason === 'observation-version') this.stats.stale += 1;
      const stale = {
        stale: true,
        runId: this.runId,
        action: action || null,
        reason,
        actionObservationVersion: m.observationVersion !== undefined ? m.observationVersion : this.observationVersion,
        currentObservationVersion: this.observationVersion,
        planId: m.planId || '',
        epoch: this.epoch,
      };
      this._emit('action:stale', stale);
      return stale;
    }

    async enqueue(action, meta, signal) {
      const m = meta || {};
      if (this.stopped) return null;
      if (m.epoch !== undefined && m.epoch !== this.epoch) return { stale: true, reason: 'epoch' };
      // 预测性计划在等待队列空位之前就先做一次版本校验：界面一变就不再排队，立即触发重规划
      if (m.speculative && m.observationVersion !== undefined && m.observationVersion !== this.observationVersion) {
        return this._stale(action, m, 'observation-version');
      }
      const hasSpace = await this.waitForSpace(signal);
      if (!hasSpace || this.stopped) return null;
      if (m.epoch !== undefined && m.epoch !== this.epoch) return { stale: true, reason: 'epoch' };
      const observationVersion = m.observationVersion !== undefined ? m.observationVersion : this.observationVersion;
      if (m.speculative && observationVersion !== this.observationVersion) {
        return this._stale(action, m, 'observation-version');
      }
      this.stats.queued += 1;
      this.actionSeq += 1;
      const item = {
        runId: this.runId,
        actionId: `${this.runId}:a${this.actionSeq}`,
        epoch: m.epoch !== undefined ? m.epoch : this.epoch,
        planId: m.planId || '',
        step: m.step || 0,
        observationVersion,
        speculative: Boolean(m.speculative),
        action: action || {},
        snapshot: m.snapshot || null,
        terminal: Boolean(m.terminal),
        final: Boolean(m.final),
        progress: Boolean(m.progress),
        queuedAt: Date.now(),
      };
      this.queue.push(item);
      this.stats.maxQueueSeen = Math.max(this.stats.maxQueueSeen, this.queue.length);
      this._emit('action:queued', item);
      this._wakeTakeWaiters();
      this._wakePlannableWaiters();
      return item;
    }

    takeNext() {
      if (this.stopped) return Promise.resolve(null);
      if (this.queue.length) return Promise.resolve(this._dequeue());
      return new Promise((resolve) => {
        this._takeWaiters.push(resolve);
        this._emit('executor:wait', { runId: this.runId, epoch: this.epoch });
      });
    }

    finishExecuting(item, result) {
      if (this.executing === item) this.executing = null;
      this.stats.completed += 1;
      const payload = { item, result: result || { ok: true }, at: Date.now() };
      this._emit('action:result', payload);
      this._wakePlannableWaiters();
      this._wakeSpaceWaiters();
      return payload;
    }

    isEpochCurrent(epoch) {
      return epoch === this.epoch && !this.stopped;
    }

    validateAction(item) {
      if (!item) return { ok: false, reason: 'empty' };
      if (this.stopped) return { ok: false, reason: 'stopped' };
      if (item.epoch !== this.epoch) return { ok: false, reason: 'epoch', epoch: this.epoch };
      if (item.speculative && item.observationVersion !== this.observationVersion) {
        return {
          ok: false,
          reason: 'observation-version',
          actionObservationVersion: item.observationVersion,
          currentObservationVersion: this.observationVersion,
        };
      }
      return { ok: true };
    }

    /**
     * 抢占当前规划与预生成队列：
     * - epoch +1，使旧 Planner 流与旧队列全部失效；
     * - 清空尚未执行的队列（正在执行的动作由 Executor 自行收尾）；
     * - 唤醒等待中的 Planner/Executor；通过 onPreempt 通知上层 abort 模型流。
     */
    preempt(reason, detail, opts) {
      const o = opts || {};
      if (this.stopped) return this.epoch;
      const priority = PRIORITY[o.priority] || PRIORITY.normal;
      if (o.minPriority && priority < (PRIORITY[o.minPriority] || 0)) return this.epoch;
      const dropped = this.queue.length;
      this.queue = [];
      this.epoch += 1;
      this.stats.preempts += 1;
      this.stats.dropped += dropped;
      const evt = {
        runId: this.runId,
        epoch: this.epoch,
        previousEpoch: this.epoch - 1,
        reason: String(reason || 'preempt'),
        detail: detail || '',
        priority: priority,
        dropped,
        executing: this.executing ? this.executing.actionId : null,
        at: Date.now(),
      };
      this._emit('preempt', evt);
      try {
        this.onPreempt(evt);
      } catch (_) {
        /* ignore */
      }
      this._wakeSpaceWaiters();
      this._wakePlannableWaiters();
      this._wakeBarrierWaiters();
      return this.epoch;
    }

    setBarrier(name, on) {
      const key = String(name || 'barrier');
      if (on) this.barriers.add(key);
      else this.barriers.delete(key);
      this._emit(on ? 'barrier:on' : 'barrier:off', { name: key, barriers: Array.from(this.barriers) });
      if (!on) this._wakeBarrierWaiters();
      this._wakePlannableWaiters();
      return this;
    }

    /**
     * Planner 启动新一轮的条件：
     * - 没有等待中的审批/提问等屏障；
     * - 当前队列为空（可以把“最后一个动作仍在执行”的窗口留给预测性预规划）。
     */
    async waitUntilPlannable(signal) {
      for (;;) {
        if (signal && signal.aborted) throw makeAbortError();
        if (this.stopped) return false;
        if (!this.barriers.size && this.queue.length === 0) return true;
        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            if (signal) signal.removeEventListener('abort', finish);
            resolve();
          };
          this._plannableWaiters.push(finish);
          if (signal) signal.addEventListener('abort', finish, { once: true });
        });
      }
    }

    // 供测试/诊断使用：主线程将事件总线上的关键事件记录到可读队列
    summarize() {
      return {
        runId: this.runId,
        epoch: this.epoch,
        observationVersion: this.observationVersion,
        pending: this.queue.length,
        executing: this.executing ? this.executing.actionId : null,
        stats: Object.assign({}, this.stats),
      };
    }

    stop() {
      if (this.stopped) return;
      this.stopped = true;
      const dropped = this.queue.length;
      this.queue = [];
      this.stats.dropped += dropped;
      const waiters = this._takeWaiters.splice(0);
      for (const w of waiters) w(null);
      this._wakeSpaceWaiters();
      this._wakePlannableWaiters();
      this._wakeBarrierWaiters();
      this._emit('stop', { runId: this.runId, dropped });
    }
  }

  function makeAbortError() {
    const e = new Error('Aborted');
    e.name = 'AbortError';
    return e;
  }

  return { DuplexEventBus, DuplexCoordinator, PRIORITY };
});