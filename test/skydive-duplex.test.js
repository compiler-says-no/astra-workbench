/* Skydive 实验性全双工核心单元测试（Node，无外部依赖） */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { DuplexEventBus, DuplexCoordinator } = require('../public/skydive-duplex.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (err) {
    console.error('  ✗ ' + name);
    throw err;
  }
}

function meta(plan, extra) {
  return Object.assign(
    {
      epoch: plan.epoch,
      planId: plan.planId,
      step: plan.step,
      observationVersion: plan.observationVersion,
      speculative: plan.speculative,
    },
    extra || {}
  );
}

(async () => {
  console.log('Skydive full-duplex core tests');

  await test('事件总线：on / once / off / 事件日志 / 监听异常隔离', async () => {
    const bus = new DuplexEventBus(50);
    const seen = [];
    const off = bus.on('tick', (p) => seen.push('a:' + p.n));
    bus.on('tick', () => {
      throw new Error('boom');
    });
    bus.once('tick', (p) => seen.push('once:' + p.n));
    bus.emit('tick', { n: 1 });
    off();
    bus.emit('tick', { n: 2 });
    assert.deepStrictEqual(seen, ['a:1', 'once:1']);
    assert.strictEqual(bus.log.length, 2);
    assert.ok(bus.log.every((e) => e.type === 'tick'));
  });

  await test('有界队列：最多预规划 maxAhead 个，Executor 取走一个后解除阻塞', async () => {
    const c = new DuplexCoordinator({ runId: 'r1', maxAhead: 3 });
    const plan = c.beginPlan({ step: 1 });
    assert.strictEqual(plan.speculative, false);
    for (let i = 1; i <= 3; i++) {
      const it = await c.enqueue({ action: 'click', x: i }, meta(plan));
      assert.ok(it && it.actionId);
      assert.strictEqual(it.epoch, plan.epoch);
      assert.strictEqual(it.observationVersion, plan.observationVersion);
    }
    assert.strictEqual(c.queue.length, 3);
    let fourthResolved = false;
    const p4 = c.enqueue({ action: 'click', x: 4 }, meta(plan)).then((r) => {
      fourthResolved = true;
      return r;
    });
    await sleep(25);
    assert.strictEqual(fourthResolved, false, '队列满时第 4 个动作应等待');
    const first = await c.takeNext();
    assert.strictEqual(first.action.x, 1);
    assert.strictEqual(c.executing.actionId, first.actionId);
    await sleep(15);
    assert.strictEqual(fourthResolved, true, '取走动作后应唤醒等待空位的 Planner');
    const four = await p4;
    assert.ok(four && four.actionId);
    assert.strictEqual(c.queue.length, 3);
    assert.strictEqual(c.stats.maxQueueSeen, 3);
  });

  await test('事件抢占：epoch 递增、清空未执行队列、保留当前执行项、旧计划入队被拒', async () => {
    const c = new DuplexCoordinator({ runId: 'r2', maxAhead: 3 });
    let preemptEvt = null;
    const c2 = new DuplexCoordinator({
      runId: 'r2b',
      onPreempt: (e) => {
        preemptEvt = e;
      },
    });
    const plan = c2.beginPlan({ step: 1 });
    await c2.enqueue({ action: 'wait', ms: 800 }, meta(plan));
    await c2.enqueue({ action: 'click', x: 10 }, meta(plan));
    await c2.enqueue({ action: 'click', x: 20 }, meta(plan));
    const cur = await c2.takeNext();
    assert.strictEqual(cur.action.action, 'wait');
    const oldEpoch = c2.epoch;
    const newEpoch = c2.preempt('用户插话', '改去打开浏览器', { priority: 'high' });
    assert.strictEqual(newEpoch, oldEpoch + 1);
    assert.strictEqual(c2.queue.length, 0, '未执行队列应被清空');
    assert.strictEqual(c2.executing.actionId, cur.actionId, '正在执行的动作不应被抢占掉');
    assert.ok(preemptEvt && preemptEvt.reason === '用户插话');
    assert.strictEqual(preemptEvt.dropped, 2);
    assert.strictEqual(preemptEvt.priority, 3);
    const rejected = await c2.enqueue({ action: 'click', x: 99 }, meta(plan));
    assert.strictEqual(rejected.stale, true);
    assert.strictEqual(rejected.reason, 'epoch');
    // 旧队列动作即便被误取到也应被 epoch 校验拒绝
    assert.strictEqual(c2.validateAction(cur).reason, 'epoch');
    // 新计划在新 epoch 下正常
    const plan2 = c2.beginPlan({ step: 2 });
    assert.strictEqual(plan2.epoch, newEpoch);
    const ok = await c2.enqueue({ action: 'click', x: 30 }, meta(plan2));
    assert.ok(ok && !ok.stale);
    assert.strictEqual(c2.validateAction(ok).ok, true);
  });

  await test('状态版本：非预测动作不受后续观察变化影响，预测动作版本过期会被丢弃', async () => {
    const c = new DuplexCoordinator({ runId: 'r3', maxAhead: 3 });
    const normalPlan = c.beginPlan({ step: 1 });
    const normal = await c.enqueue({ action: 'click', x: 1 }, meta(normalPlan));
    const specPlan = c.beginPlan({ step: 2, speculative: true });
    assert.strictEqual(specPlan.speculative, true);
    const spec = await c.enqueue({ action: 'click', x: 2 }, meta(specPlan));
    assert.strictEqual(spec.speculative, true);
    // 界面变化：版本推进
    const ev = c.bumpObservation('action-result', { source: 'test' });
    assert.strictEqual(ev.observationVersion, specPlan.observationVersion + 1);
    assert.strictEqual(c.stats.perceptionChanges, 1);
    // 同批非预测动作仍然允许（例如 click → type → key）
    assert.strictEqual(c.validateAction(normal).ok, true);
    // 预测动作基于旧版本，必须丢弃并报告 observation-version
    const v = c.validateAction(spec);
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.reason, 'observation-version');
    // 新入队的预测动作如果携带旧版本，入队当时就应判 stale
    const plan3 = c.beginPlan({ step: 3, speculative: true });
    const oldVersion = plan3.observationVersion;
    c.bumpObservation('perception', { source: 'test2' });
    const stale = await c.enqueue({ action: 'click', x: 3 }, Object.assign({}, meta(plan3), { observationVersion: oldVersion }));
    assert.strictEqual(stale.stale, true);
    assert.strictEqual(stale.reason, 'observation-version');
    assert.ok(c.stats.stale >= 1);
  });

  await test('预测性并发窗口：队列清空但仍有动作在执行时可启动下一轮预规划', async () => {
    const c = new DuplexCoordinator({ runId: 'r4', maxAhead: 3 });
    const p1 = c.beginPlan({ step: 1 });
    await c.enqueue({ action: 'wait', ms: 1000 }, meta(p1));
    // 有排队动作时 Planner 应等待
    let started = false;
    const waitP = c.waitUntilPlannable().then(() => {
      started = true;
    });
    await sleep(20);
    assert.strictEqual(started, false, '队列非空时不应启动下一轮');
    const cur = await c.takeNext();
    await waitP;
    assert.strictEqual(started, true, '队列清空（最后一个动作执行中）应立即允许预规划');
    assert.ok(c.executing, 'Executor 仍在执行');
    const p2 = c.beginPlan({ step: 2 });
    assert.strictEqual(p2.speculative, true, '上一动作仍在执行时启动的计划应标记为预测性');
  });

  await test('屏障：审批/提问期间阻塞 Planner，解除后恢复', async () => {
    const c = new DuplexCoordinator({ runId: 'r5' });
    c.setBarrier('approval', true);
    let ready = false;
    const waitP = c.waitUntilPlannable().then(() => {
      ready = true;
    });
    await sleep(20);
    assert.strictEqual(ready, false);
    assert.ok(c.barriers.has('approval'));
    c.setBarrier('approval', false);
    await waitP;
    assert.strictEqual(ready, true);
  });

  await test('停止：等待中的 Executor / Planner 收到 null / false，不再卡死', async () => {
    const c = new DuplexCoordinator({ runId: 'r6' });
    const takeP = c.takeNext();
    c.stop();
    assert.strictEqual(await takeP, null);
    assert.strictEqual(await c.waitUntilPlannable(), false);
    assert.strictEqual(await c.enqueue({ action: 'click' }, {}), null);
    assert.strictEqual(c.preempt('after-stop'), c.epoch);
  });

  await test('静态集成：开关默认关闭、脚本顺序正确、默认半双工路径保留', async () => {
    const root = path.resolve(__dirname, '..');
    const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
    const js = fs.readFileSync(path.join(root, 'public/skydive.js'), 'utf8');
    const dup = fs.readFileSync(path.join(root, 'public/skydive-duplex.js'), 'utf8');
    const sw = fs.readFileSync(path.join(root, 'public/sw.js'), 'utf8');
    const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
    assert.ok(html.includes('id="sdFullDuplexChk"'), '缺少实验性全双工开关');
    assert.ok(!/id="sdFullDuplexChk"[^>]*checked/.test(html), '实验性全双工开关必须默认关闭');
    assert.ok(html.includes('实验性全双工'));
    const iDup = html.indexOf('/skydive-duplex.js');
    const iSky = html.indexOf('/skydive.js');
    assert.ok(iDup > 0 && iSky > iDup, 'skydive-duplex.js 必须在 skydive.js 之前加载');
    assert.ok(js.includes("optChecked('sdFullDuplexChk', false)"), '运行时应按默认关闭读取开关');
    assert.ok(js.includes('async function runDuplexPlanner'), '缺少 Planner 角色');
    assert.ok(js.includes('async function runDuplexExecutor'), '缺少 Executor 角色');
    assert.ok(js.includes('async function runDuplexPerception'), '缺少 Perception 角色');
    assert.ok(js.includes('async function runFullDuplex'), '缺少全双工入口');
    assert.ok(js.includes('if (state.fullDuplex) await runFullDuplex();'), '全双工必须由开关控制，默认仍走 loop()');
    assert.ok(js.includes('async function loop()'), '默认半双工 loop() 必须保留');
    assert.ok(js.includes('duplexObserverCheck'), '缺少可选轻量视觉/决策复核');
    assert.ok(dup.includes('class DuplexCoordinator') && dup.includes('class DuplexEventBus'));
    assert.ok(sw.includes("'/skydive-duplex.js'"), 'Service Worker 应缓存全双工脚本');
    assert.ok(server.includes("'skydive-full-duplex'"), '/api/info features 应声明 skydive-full-duplex');
  });

  console.log(`\n${passed} 项全双工测试全部通过`);
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});