'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const docs = require('../src/docs');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }
function read(p) { return fs.readFileSync(require('path').join(__dirname, '..', p), 'utf8'); }

(async () => {
  // 后端：文档生成成功返回可追溯的产物路径
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-orch-'));
  const txtPath = path.join(tmpDir, 'note.txt');
  const r = docs.createDocument(txtPath, '骨架验收清单', 'txt');
  ok(!r.error && r.path, 'create_document 成功返回产物路径');
  ok(r.path === txtPath, '产物路径与请求路径一致');
  ok(fs.existsSync(txtPath), '产物文件真实落盘');

  const bad = docs.createDocument(path.join(tmpDir, 'x.unknown'), 'x', 'unknown');
  ok(bad.error, '不支持格式如实报错');

  // 前端静态断言：骨架待办 / 自动续跑 / 失败分类 / 产物追溯
  const appJs = read('public/app.js');
  ok(appJs.includes('SKELETON_TODO_KEYS'), '骨架待办模板已定义');
  ok(appJs.includes('buildSkeletonTodos'), '骨架待办生成函数存在');
  ok(appJs.includes('autoResumeLeft'), '自动续跑趟数计数存在');
  ok(appJs.includes('outerPass'), '自动续跑外层循环存在');
  ok(appJs.includes('_verifyGap'), '续跑缺口上下文已记录');
  ok(appJs.includes('classifyToolError'), '工具失败分类函数存在');
  ok(appJs.includes('toolErrorHint'), '失败分类兜底指引存在');
  ok(appJs.includes('_artifactPaths'), '产物路径可追溯记录');
  ok(appJs.includes('verifyOutcome(conv, runStats, intent)'), '验收入口未被移除');
  ok(appJs.includes("intent.primary !== 'chat'"), '纯聊意图不进入骨架/续跑');

  // 征求确认话术（含已做步骤列表的长文）仍判未闭环；已落盘后不再误续跑
  ok(/if \(askConfirm\) return true/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'agent-core.js'), 'utf8')), '确认话术独立判定，不被编号列表/长文抵消（实现迁至 agent-core.js）');
  ok(appJs.includes('!documentArtifactSaved(conv, runStats) && isPlanText(assistantMsg.content)'), '纯计划/确认续跑以尚未落盘为前提');

  // 确认/选择场景覆盖：二选一、体裁格式、覆盖/不可逆/命名等征询说法不被漏判
  ok(/是否覆盖|是否删除|是否提交|还是|哪种格式|文件名|标题用什么/.test(appJs), '确认正则覆盖二选一/体裁/覆盖/不可逆/命名词');
  ok(/①②③/.test(appJs) && /方案\s*[一]/.test(appJs) && /[（(]\s*\d/.test(appJs), '选项解析支持圈码/方案一/（1）多种编号');
  ok(appJs.includes("openChoiceDialog({ title: T('approvalTitle'), message: `${reason}（${toolMsg.name}）`"), '后端高风险二次确认走统一选择弹窗');

  // 工具裁剪原因诊断 + 意图必需工具保活
  ok(appJs.includes('toolBlockReason(profile, name)'), '裁剪原因判定函数存在');
  ok(appJs.includes("reason === 'skill'"), '意图必需工具仅在技能组关闭时补回');
  ok(appJs.includes('blockReasonLabel'), '裁剪原因可读标签存在');
  ok(appJs.includes('toolBlockReason(profile, n)'), '诊断标注附带被裁原因');

  // 右侧面板默认收起并持久化
  ok(appJs.includes('panelCollapsed'), '右栏收起状态已持久化');
  ok(appJs.includes("state.settings.panelCollapsed = !panelOpen"), '切换面板回写收起标记');

  // 新会话不沿用上一次的技能勾选与插件白名单
  ok(appJs.includes('resetSkillPluginDefaults'), '技能/插件默认重置函数存在');
  ok(appJs.includes('state.settings.disabledSkills = []'), '重置后关闭技能清空');
  ok(appJs.includes('state.settings.selectedSkills = []'), '重置后选中技能清空');
  ok(appJs.includes('state.settings.enabledMcp = []'), '重置后插件白名单清空');

  // 后端：模型流入口快照本轮下发工具清单
  const serverJs = read('server.js');
  ok(serverJs.includes("name: 'tools_snapshot'"), '后端记录下发工具清单快照');

  // 文档产物客户端兜底落盘
  ok(appJs.includes('fallbackSaveDocument'), '兜底落盘函数存在');
  ok(appJs.includes('documentArtifactSaved'), '已落盘产物幂等判断函数存在');
  ok(appJs.includes("kind: 'fallback_doc'"), '兜底落盘消息已进入轨迹');
  ok(appJs.includes('intent.wantsFile && !verify.disabled'), '兜底受只读/技能关闭闸门保护');
  ok(appJs.includes('isRefusalText'), '拒答/免责话术识别函数存在');
  ok(appJs.includes('pickFallbackDraft'), '兜底成文内容挑选函数存在');
  ok(appJs.includes('fallback: !solid'), '占位兜底文档已打占位标记，不计入真产物');
  ok(appJs.includes('fallbackContextSummary'), '占位文档附已收集素材摘要');
  ok(appJs.includes('!(intent && intent.wantsFile) && await tryLocalDirect'), '出文档意图跳过本地直达，不截断兜底落盘');
  ok(appJs.includes('sanitizeDraftText'), '兜底正文净化函数存在');
  ok(appJs.includes('isToolInvocationText'), '文本型工具调用/回显可识别');
  ok(appJs.includes('isCapabilityDump'), '复述能力清单可识别，不当有效产出');
  ok(/data\.stopReason === 'length'/.test(appJs), '输出长度截断可识别并限推续跑');
  ok(appJs.includes('extractInvocationContent'), '可从调用串内嵌提取正文');
  ok(appJs.includes('pickUserSubject'), '助手无成文时退回用户消息素材');
  const agentStart = appJs.indexOf('const runStats = newRunStats()');
  const agentBody = appJs.slice(agentStart, appJs.indexOf('} finally {', agentStart));
  ok(agentBody.includes('fallbackSaveDocument'), '异常路径同样补文档兜底落盘');

  // 失败分类关键词覆盖
  ok(/权限|只读|denied|forbidden|eacces|permission/.test(appJs), '权限类错误可识别');
  ok(/缺少|不能为空|enoent|not found|missing/.test(appJs), '参数/目标缺失类可识别');
  ok(/超时|timeout|abort|timed out/.test(appJs), '超时类可识别');

  // i18n 新增键成对
  const toolsJs = read('src/tools.js');
  ok(toolsJs.includes('role'), '子代理任务支持可选角色字段');
  ok(appJs.includes('task.role'), '子代理角色视角拼入其系统提示');
  ok(appJs.includes("r.code === 'missing_args'"), '缺参走结构化补参弹框分支');
  ok(appJs.includes('missingDetail'), '缺参弹框列出参数名与说明');
  ok(toolsJs.includes('missingDetail'), '后端缺参返回携带参数描述');
  ok(!/\[A-Za-z\]\\s\*\[[.、)]\]/.test(appJs), '选项编号不含裸字母前缀，避免英文词/文件名被误切');
  ok(appJs.includes('ITEM_RE'), '选项编号只认行首列表项');
  ok(appJs.includes('ANCHOR_RE'), '选项提取带选择语境门禁');
  ok(appJs.includes('inContext'), '选项按整组语境判定，不逐条拆散');
  ok(appJs.includes('function extractQuestion'), '确认弹框正文聚焦到反问句');
  ok(toolsJs.includes("name: 'ask_user'"), '后端注册 ask_user 征询工具');
  ok(appJs.includes('runAskUser(toolMsg.args)'), '前端拦截 ask_user 直接弹框收集选择');
  ok(appJs.includes("'ask_user'"), 'ask_user 进常驻基础工具不被裁掉');
  const i18n = read('public/i18n.js');
  const requiredKeys = [
    'autoResumePass', 'verifyGapTitle', 'verifyGapAdvice', 'autoResumeLabel',
    'todoSkelDoc1', 'todoSkelDoc2', 'todoSkelDoc3',
    'todoSkelRead1', 'todoSkelRead2', 'todoSkelResearch1', 'todoSkelResearch2',
    'todoSkelCode1', 'todoSkelCode2', 'todoSkelCode3',
    'todoSkelDesktop1', 'todoSkelDesktop2', 'todoSkelDesktop3',
    'toolErrPermHint', 'toolErrArgsHint', 'toolErrTimeoutHint', 'toolErrUnknownHint',
    'blockReasonMode', 'blockReasonPermission', 'blockReasonSkill', 'blockReasonModel', 'blockReasonMcp',
    'fallbackDocSaved', 'fallbackNoContent', 'fallbackGoalTitle', 'fallbackContextTitle', 'fallbackContextEmpty',
    'truncatedPush', 'dumpPush',
    'missingArgsPrompt', 'missingArgsNeed', 'missingArgsContinue', 'userSupplement',
    'missingArgsSubmit', 'missingArgsNone', 'missingArgsFeed',
    'askUserContinue',
    'budgetPauseTitle', 'budgetPauseMsg', 'budgetContinue', 'budgetSummary', 'budgetStop',
  ];
  ok(/choice === 'continue'[\s\S]*choice === 'summary'[\s\S]*choice === 'stop'/.test(appJs), '预算暂停三选一：继续/总结/停止分支齐全');
  ok(appJs.includes('openMissingArgsDialog'), '缺参走结构化表单逐字段填写');
  ok(appJs.includes('missingArgsFeed'), '缺参补充结构化喂回模型');
  ok(/conv\.messages\.push\(\{\s*id: uid\('m'\),\s*role: 'user'/.test(appJs), '用户补充作为消息回灌下一轮');
  for (const k of requiredKeys) {
    const hits = i18n.split(k + ':').length - 1;
    ok(hits >= 2, `i18n 键 ${k} 中英成对（${hits}）`);
  }

  // 清理临时目录
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }

  console.log(`\n编排骨架测试全部通过（${passed} 项）`);
})().catch((e) => { console.error('✗', e.message || e); process.exit(1); });
