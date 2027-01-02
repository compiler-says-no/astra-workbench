/**
 * agent-core.test.js — Agent 决策核心纯函数单测（DOM 外）
 * 覆盖：工具错误分类、瞬时错误、可重试工具、无新信息连击、
 *       拒答/征求确认/规划空话判定、产物落盘判定。
 */
const assert = require('assert');
const AgentCore = require('../public/agent-core');

let passed = 0;
let failed = 0;
function ok(cond, name) {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}`);
  }
}

/* ---------------- 工具错误分类 ---------------- */
ok(AgentCore.classifyToolError('权限不足，无法读取该文件') === 'permission', 'classifyToolError：权限');
ok(AgentCore.classifyToolError('EACCES: permission denied') === 'permission', 'classifyToolError：denied');
ok(AgentCore.classifyToolError('参数 query 不能为空') === 'args', 'classifyToolError：参数缺失');
ok(AgentCore.classifyToolError('ENOENT: no such file or directory') === 'args', 'classifyToolError：文件不存在');
ok(AgentCore.classifyToolError('429 Too Many Requests, retry later') === 'busy', 'classifyToolError：限流');
ok(AgentCore.classifyToolError('操作超时 timed out after 30s') === 'timeout', 'classifyToolError：超时');
ok(AgentCore.classifyToolError('莫名其妙的问题') === 'unknown', 'classifyToolError：未知');
ok(AgentCore.classifyToolError('') === 'unknown', 'classifyToolError：空串');
ok(AgentCore.classifyToolError(null) === 'unknown', 'classifyToolError：null');

/* ---------------- 瞬时错误与可重试工具 ---------------- */
ok(AgentCore.isTransientError('timeout') && AgentCore.isTransientError('busy'), 'isTransientError：timeout/busy 可重试');
ok(!AgentCore.isTransientError('permission') && !AgentCore.isTransientError('args'), 'isTransientError：权限/参数不可重试');
ok(!AgentCore.isTransientError('unknown'), 'isTransientError：未知不可重试');
ok(AgentCore.isRetryableTool('web_search') && AgentCore.isRetryableTool('read_file'), 'isRetryableTool：只读工具可重试');
ok(!AgentCore.isRetryableTool('create_document'), 'isRetryableTool：写文档不盲目重试');
ok(!AgentCore.isRetryableTool('click') && !AgentCore.isRetryableTool('run_command'), 'isRetryableTool：屏幕控制/命令不重试');
ok(!AgentCore.isRetryableTool(''), 'isRetryableTool：空名不可重试');

/* ---------------- 无新信息连击 ---------------- */
{
  const stats = { lastResultSig: '', noInfoStreak: 0 };
  const msgA = { status: 'done', content: '同样的搜索结果内容，没有任何新的线索出现' };
  const r1 = AgentCore.noInfoStreak(stats, msgA, 3);
  ok(r1.streak === 0 && !r1.pause, 'noInfoStreak：首次出现不计数');
  const r2 = AgentCore.noInfoStreak(stats, msgA, 3);
  const r3 = AgentCore.noInfoStreak(stats, msgA, 3);
  ok(r2.streak === 1 && r3.streak === 2 && !r3.pause, 'noInfoStreak：相同结果连击递增');
  const r4 = AgentCore.noInfoStreak(stats, msgA, 3);
  ok(r4.streak === 3 && r4.pause === true, 'noInfoStreak：达到阈值判定暂停');
  // 状态不同（error）不算无新信息
  const r5 = AgentCore.noInfoStreak(stats, { status: 'error', content: '同样的搜索结果内容，没有任何新的线索出现' }, 3);
  ok(r5.streak === 0 && !r5.pause, 'noInfoStreak：error 结果清零连击');
  // 内容变化清零
  const r6 = AgentCore.noInfoStreak(stats, { status: 'done', content: '完全不同的新内容，带来了关键线索' }, 3);
  ok(r6.streak === 0, 'noInfoStreak：内容变化清零');
  // 签名稳定性：700 字符内相同、总长度相同、其后内容不同 → 视为同一签名（截断生效）
  const long1 = { status: 'done', content: 'x'.repeat(700) + 'aaaa' };
  const long2 = { status: 'done', content: 'x'.repeat(700) + 'bbbb' };
  ok(AgentCore.toolResultSignature(long1) === AgentCore.toolResultSignature(long2), 'toolResultSignature：700 字符后截断');
  ok(AgentCore.toolResultSignature(long1) !== AgentCore.toolResultSignature({ status: 'done', content: 'x'.repeat(699) + 'y' }), 'toolResultSignature：700 字符内差异可区分');
  ok(typeof AgentCore.toolResultSignature(null) === 'string', 'toolResultSignature：null 不崩溃');
}

/* ---------------- 拒答判定 ---------------- */
ok(AgentCore.isRefusalText('抱歉，这超出了我的能力范围') === true, 'isRefusalText：中文拒答');
ok(AgentCore.isRefusalText("I'm sorry, I cannot assist with that.") === true, 'isRefusalText：英文拒答');
ok(AgentCore.isRefusalText('') === true, 'isRefusalText：空文本视为拒答');
ok(AgentCore.isRefusalText('   \n  ') === true, 'isRefusalText：空白文本视为拒答');
ok(AgentCore.isRefusalText('已经完成检索，共找到 3 个匹配文件：\n- a.ts\n- b.ts') === false, 'isRefusalText：正常结构化内容不是拒答');
{
  // 拒答话术 + 结构化长内容：不算拒答（结构化豁免）
  const structured = '# 结果\n\n- 第一步已完成\n- 第二步已完成\n- 第三步已完成\n\n抱歉给您带来困扰，以上是本次执行结果。';
  ok(AgentCore.isRefusalText(structured) === false, 'isRefusalText：结构化长文豁免');
}

/* ---------------- 征求确认 / 规划空话 ---------------- */
ok(AgentCore.isAskConfirm('文档已生成，是否需要我调整标题？') === true, 'isAskConfirm：请求确认');
ok(AgentCore.isAskConfirm('请确认文件名') === true, 'isAskConfirm：请确认');
ok(AgentCore.isAskConfirm('已完成全部步骤并落盘。') === false, 'isAskConfirm：正常陈述');
{
  const planOnly = '我将首先检索相关文件，然后分析代码结构，最后生成分析报告。您希望我重点看哪个模块？';
  ok(AgentCore.isPlanText(planOnly) === true, 'isPlanText：纯规划+反问');
  ok(AgentCore.isPlanText('我计划明天开始。') === true, 'isPlanText：计划叙述无交付');
  ok(AgentCore.isPlanText('') === false, 'isPlanText：空文本');
  const realDelivery = '## 执行结果\n\n- 已检索 12 个文件，定位到 3 处相关实现\n- 已修改 utils.js 第 42 行的类型转换逻辑\n- 已补充对应单元测试并通过\n\n任务完成，产物位于 /tmp/out.md。';
  ok(AgentCore.isPlanText(realDelivery) === false, 'isPlanText：实质交付不是规划空话');
}

/* ---------------- 产物落盘判定 ---------------- */
ok(AgentCore.documentArtifactSaved({}, { tools: [{ name: 'create_document', ok: true }] }) === true, 'documentArtifactSaved：本轮成功落盘');
ok(AgentCore.documentArtifactSaved({}, { tools: [{ name: 'create_document', ok: true, fallback: true }] }) === false, 'documentArtifactSaved：兜底产物不算已落盘');
ok(AgentCore.documentArtifactSaved({ _artifactPaths: ['/tmp/a.md'] }, { tools: [] }) === true, 'documentArtifactSaved：历史字符串路径计入');
ok(AgentCore.documentArtifactSaved({ _artifactPaths: [{ path: '/tmp/a.md' }] }, { tools: [] }) === true, 'documentArtifactSaved：对象路径计入');
ok(AgentCore.documentArtifactSaved({ _artifactPaths: [{ path: '/tmp/a.md', fallback: true }] }, { tools: [] }) === false, 'documentArtifactSaved：兜底对象路径不计入');
ok(AgentCore.documentArtifactSaved(null, null) === false, 'documentArtifactSaved：空入参不崩溃');

/* ---------------- 上下文压缩阈值自适应 ---------------- */
ok(AgentCore.compressThreshold(undefined, 'gemini-2.5-pro', true) === 250000, 'compressThreshold：gemini 大窗口自适应 25 万字符');
ok(AgentCore.compressThreshold(60000, 'gpt-5.3-codex', true) === 60000, 'compressThreshold：gpt-5/codex 窗口减半被 60000 下限钳制');
ok(AgentCore.compressThreshold(60000, 'claude-sonnet-4', true) === 60000, 'compressThreshold：claude 同上');
ok(AgentCore.compressThreshold(60000, 'deepseek-chat', true) === 60000, 'compressThreshold：deepseek 保守下限 60000');
ok(AgentCore.compressThreshold(60000, 'unknown-model-x', true) === 60000, 'compressThreshold：未知模型保守 60000');
ok(AgentCore.compressThreshold(120000, 'deepseek-chat', false) === 120000, 'compressThreshold：用户显式设置优先');
ok(AgentCore.compressThreshold(8000, 'gpt-5', false) === 8000, 'compressThreshold：显式小值尊重（下限 8000）');
ok(AgentCore.compressThreshold(999999, 'gpt-5', false) === 500000, 'compressThreshold：显式大值钳制 50 万');

console.log(`\nagent-core: ${passed} 项通过, ${failed} 项失败`);
process.exit(failed ? 1 : 0);
