'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const skills = require('../src/skills/builtin');
const core = require('../src/skills/index');
const userSkillsMod = require('../src/skills/user');
const { listTools, executeTool } = require('../src/tools');
const contract = require('../src/tool-contract');
const policy = require('../src/tool-policy');
const skillUtil = require('../src/skills/util');

// 桌面专属技能（打开应用/窗口/系统开关/快捷键/剪贴板/截图等）只在 darwin/win32 注册；
// Linux CI 上 matchSkill 会按平台过滤，相关解析断言在此跳过，纯跨平台技能（web 打开/搜索）照常验证。
const DESKTOP = ['darwin', 'win32'].includes(process.platform);

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }

function matchOf(text) {
  const m = skills.matchSkill(text);
  return m ? { name: m.skill.name, params: m.params } : null;
}

(async () => {
  /* ---------- 注册表核心契约 ---------- */
  ok(typeof core.defineSkill === 'function' && typeof core.registerSkill === 'function' && typeof core.matchSkill === 'function' && typeof core.runSkill === 'function', '注册表导出 define/register/match/run');
  assert.throws(() => core.defineSkill({ name: 'Bad Name', match() {}, run() {} }), /name/);
  assert.throws(() => core.defineSkill({ name: 'no.run', match() {} }), /match/);
  ok(true, '非法技能定义被拒绝（name 格式与 match/run 必填）');

  const builtinNames = skills.listSkills().map((s) => s.name);
  const expectedFirst = ['web.open', 'web.search', 'system.toggle', 'system.appearance', 'system.volume', 'media.control', 'system.power', 'app.open', 'app.quit'];
  const expectedSecond = ['browser.tabs', 'window.manage', 'window.tile', 'app.switch', 'file.folder', 'reminder.create', 'clipboard.read', 'clipboard.write', 'screenshot.capture', 'system.info', 'nav.quickkeys', 'input.type', 'scroll.pane'];
  ok([...expectedFirst, ...expectedSecond].every((n) => builtinNames.includes(n)), '第一批 9 个 + 第二批 13 个确定性技能全部注册');
  ok(skills.listSkills().every((s) => ['confirm', 'read'].includes(s.risk) && s.title && s.description), '每个技能都有标题/说明/风险级（confirm / read）');

  // 优先级：打开百度 → web.open（跨平台）；计算器/蓝牙/窗口为桌面技能
  ok(matchOf('打开百度').name === 'web.open', '技能优先级：站点先于应用，百度落到 web.open');
  ok(matchOf('浏览器打开百度').name === 'web.open' && matchOf('浏览器打开百度').params.url === 'https://www.baidu.com', 'web.open 兼容「浏览器/网页 打开站点」前缀说法');
  ok(matchOf('浏览器打开百度,然后搜索钢琴') === null, '带然后的复合指令不被 web.open 接管，交后续通道');
  // 统一复合守卫：多步骤指令确定性技能一律不接管
  ok(core.isCompoundCommand('打开百度,然后搜索钢琴') === true, '守卫：显式连接词判定为复合指令');
  ok(core.isCompoundCommand('关闭蓝牙,然后打开Wi-Fi') === true, '守卫：逗号分隔两个动作动词判定为复合指令');
  ok(core.isCompoundCommand('搜索西安,洛阳天气') === false, '守卫：搜索词并列地名不误判为复合指令');
  ok(matchOf('搜索钢琴,然后打开浏览器') === null, 'web.search 不吞后半句复合指令');
  ok(matchOf('搜索西安天气,对比一下') === null, 'web.search 不吞补充动作（对比/看看）');
  ok(matchOf('输入你好,然后按回车') === null, 'input.type 不吞后半句复合指令');
  ok(matchOf('提醒我买牛奶,晚上提醒') === null, 'reminder 不吞后半句复合指令');
  if (DESKTOP) {
    ok(matchOf('打开计算器').name === 'app.open', '技能优先级：计算器落到 app.open');
    ok(matchOf('关闭蓝牙').name === 'system.toggle' && matchOf('关闭窗口').name === 'window.manage', '技能优先级：关闭蓝牙走系统开关，关闭窗口走窗口管理而非退出应用');
  }

  // 合成技能：验证 runSkill 的成功 / 失败 / fallback 归一
  let ran = 0;
  core.registerSkill({
    name: 'test.echo', title: '测试回显', priority: 999, platforms: [process.platform],
    match: (t) => (t === '测试回显' ? { value: 'ok' } : null),
    run: async (p) => { ran += 1; return { ok: true, summary: '回显 ' + p.value, verified: true }; },
  });
  core.registerSkill({
    name: 'test.fallback', title: '测试回退', priority: 998, platforms: [process.platform],
    match: (t) => (t === '测试回退' ? {} : null),
    run: async () => ({ ok: false, fallback: true, summary: '做不了，请走模型' }),
  });
  core.registerSkill({
    name: 'test.throw', title: '测试异常', priority: 997, platforms: [process.platform],
    match: (t) => (t === '测试异常' ? {} : null),
    run: async () => { throw new Error('boom'); },
  });
  const echo = await skills.runSkill('测试回显');
  ok(echo.ok && echo.matched && echo.verified && echo.result === '回显 ok' && echo.fallback === false && ran === 1, 'runSkill 命中技能并归一成功结果');
  const fb = await skills.runSkill('测试回退');
  ok(!fb.ok && fb.matched && fb.fallback === true && fb.summary.includes('请走模型'), '技能显式 fallback 原样透传给调用方');
  const thrown = await skills.runSkill('测试异常');
  ok(!thrown.ok && thrown.fallback === true && thrown.summary.includes('boom'), '技能抛异常被捕获并标记回退，不炸主流程');
  const miss = await skills.runSkill('今天天气怎么样');
  ok(!miss.ok && miss.matched === false && miss.fallback === true, '未命中返回 matched=false + fallback=true');
  ok(skills.toToolResult(miss).fallback === true && skills.toToolResult(echo).result === '回显 ok' && skills.toToolResult(fb).fallback === true, 'toToolResult 保持工具契约形状');
  const byName = await skills.runSkill({ skill: 'test.echo', params: { value: 'direct' } });
  ok(byName.ok && byName.result === '回显 direct', '支持按技能名直接执行');
  ok(skills.unregisterSkill('test.echo') && skills.unregisterSkill('test.fallback') && skills.unregisterSkill('test.throw'), '测试技能可卸载');

  /* ---------- 解析：系统开关 / 外观 / 音量 / 媒体 / 电源（桌面专属） ---------- */
  if (DESKTOP) {
  const st1 = matchOf('在系统设置里面关闭蓝牙');
  const st2 = matchOf('打开Wi-Fi');
  const st3 = matchOf('切换蓝牙');
  const st4 = matchOf('把无线局域网关了');
  const st5 = matchOf('蓝牙打开');
  ok(st1.name === 'system.toggle' && st1.params.target === 'bluetooth' && st1.params.action === 'off', '系统开关：关闭蓝牙 → bluetooth/off');
  ok(st2.name === 'system.toggle' && st2.params.target === 'wifi' && st2.params.action === 'on', '系统开关：打开Wi-Fi → wifi/on');
  ok(st3.name === 'system.toggle' && st3.params.action === 'toggle' && st4.name === 'system.toggle' && st4.params.target === 'wifi' && st4.params.action === 'off' && st5.params.action === 'on', '系统开关：切换 / 把…关了 / 蓝牙打开 均正确');
  ok(matchOf('蓝牙是什么') === null && matchOf('讲个蓝牙的笑话') === null, '非指令句不会误触发系统开关');

  /* ---------- 解析：深色 / 浅色模式 ---------- */
  const ap1 = matchOf('打开深色模式');
  const ap2 = matchOf('切换深色模式');
  const ap3 = matchOf('关闭深色模式');
  const ap4 = matchOf('浅色模式打开');
  const ap5 = matchOf('深色模式');
  const ap6 = matchOf('把深色模式关了');
  ok(ap1.name === 'system.appearance' && ap1.params.want === 'dark', '外观：打开深色模式 → want=dark');
  ok(ap2.params.want === 'toggle' && ap3.params.want === 'light' && ap4.params.want === 'light' && ap5.params.want === 'dark' && ap6.params.want === 'light', '外观：切换 / 关闭深色 / 浅色打开 / 裸模式 / 把…关了 解析正确');
  ok(matchOf('深色模式是什么意思') === null, '外观：非指令句不误触发');

  /* ---------- 解析：音量 ---------- */
  const v1 = matchOf('音量调到50');
  const v2 = matchOf('把音量调到 80%');
  const v3 = matchOf('静音');
  const v4 = matchOf('取消静音');
  const v5 = matchOf('音量调大一点');
  const v6 = matchOf('把音量调小');
  const v7 = matchOf('最大声');
  ok(v1.name === 'system.volume' && v1.params.action === 'set' && v1.params.value === 50 && v2.params.value === 80, '音量：调到指定百分比');
  ok(v3.params.action === 'mute' && v4.params.action === 'unmute' && v7.params.action === 'set' && v7.params.value === 100, '音量：静音 / 取消静音 / 最大声');
  ok(v5.params.action === 'step' && v5.params.delta === 10 && v6.params.action === 'step' && v6.params.delta === -10, '音量：调大/调小步进');
  ok(matchOf('音量键在哪里') === null, '音量：非指令句不误触发');

  /* ---------- 解析：媒体 / 电源 ---------- */
  const md1 = matchOf('暂停');
  const md2 = matchOf('下一首');
  const md3 = matchOf('上一首');
  const md4 = matchOf('停止播放');
  ok(md1.name === 'media.control' && md1.params.action === 'playpause' && md2.params.action === 'next' && md3.params.action === 'prev' && md4.params.action === 'stop', '媒体：暂停 / 下一首 / 上一首 / 停止播放');
  ok(matchOf('暂停一下明天的会议') === null, '媒体：长句不误触发');
  const pw1 = matchOf('锁屏');
  const pw2 = matchOf('让电脑睡眠');
  ok(pw1.name === 'system.power' && pw1.params.action === 'lock' && pw2.params.action === 'sleep', '电源：锁屏 / 睡眠');
  }

  /* ---------- 解析：网站与搜索 ---------- */
  const w1 = matchOf('打开百度');
  const w2 = matchOf('打开 github.com');
  const w3 = matchOf('打开 https://example.com/a');
  ok(w1.name === 'web.open' && w1.params.url === 'https://www.baidu.com', '网站：别名 → 百度首页');
  ok(w2.name === 'web.open' && w2.params.url === 'https://github.com' && w3.params.url === 'https://example.com/a', '网站：域名与完整网址正确归一');
  if (DESKTOP) ok(matchOf('打开奇怪的东西abcxyz').name === 'app.open', '网站：非站点/域名不抢跑，交给 app.open（打不开再回退）');
  const s1 = matchOf('百度一下 西安天气');
  const s2 = matchOf('用谷歌搜索 天气');
  const s3 = matchOf('搜索一下 西安到成都的高铁');
  ok(s1.name === 'web.search' && s1.params.engine === '百度' && s1.params.url.includes('wd=' + encodeURIComponent('西安天气')), '搜索：百度一下 关键词');
  ok(s2.name === 'web.search' && s2.params.engine === '谷歌' && s2.params.url.includes('google.com/search') && s2.params.query === '天气', '搜索：指定谷歌引擎');
  ok(s3.name === 'web.search' && s3.params.engine === '百度' && s3.params.url.includes(encodeURIComponent('西安到成都的高铁')), '搜索：默认搜索引擎为百度');

  /* ---------- 解析：应用 / 窗口 / 标签 / 剪贴板 / 截图 / 快捷键 / 信息 / 目录 / 提醒（桌面专属） ---------- */
  if (DESKTOP) {
  const a1 = matchOf('打开计算器');
  const a2 = matchOf('打开 Safari');
  const a3 = matchOf('打开设置');
  const a4 = matchOf('退出微信');
  const a5 = matchOf('关闭窗口');
  ok(a1.name === 'app.open' && a1.params.name === '计算器' && a2.name === 'app.open' && a2.params.name === 'Safari', '应用：打开计算器 / 打开 Safari');
  ok(a3.name === 'app.open' && a3.params.name === '系统设置', '应用：「打开设置」归一为系统设置');
  ok(a4.name === 'app.quit' && a4.params.name === '微信', '应用：退出微信');
  ok(a5.name === 'window.manage' && a5.params.action === 'close', '应用：关闭窗口归窗口管理，不误判为退出应用');
  ok(matchOf('退出 Astra 工作台') === null && matchOf('结束进程') === null, '应用：退出工作台 / 空目标不误触发');
  ok(matchOf('打开备忘录然后输入你好') === null, '应用：复合指令（然后/输入）交给后续通道，不抢跑');

  /* ---------- 解析：第二批 · 窗口 / 浏览器标签 ---------- */
  const wm1 = matchOf('最小化窗口');
  const wm2 = matchOf('最大化窗口');
  const wm3 = matchOf('关闭窗口');
  ok(wm1.name === 'window.manage' && wm1.params.action === 'minimize' && wm2.params.action === 'maximize' && wm3.params.action === 'close', '窗口：最小化 / 最大化 / 关闭');
  const wt1 = matchOf('左半屏');
  const wt2 = matchOf('右半屏');
  ok(wt1.name === 'window.tile' && wt1.params.position === 'left' && wt2.params.position === 'right', '窗口：左/右半屏布局');
  const bt1 = matchOf('列出标签页');
  const bt2 = matchOf('新建标签页');
  const bt3 = matchOf('下一个标签页');
  const bt4 = matchOf('上个标签页');
  const bt5 = matchOf('关闭当前标签页');
  ok(bt1.name === 'browser.tabs' && bt1.params.action === 'list' && bt2.params.action === 'new' && bt3.params.action === 'next' && bt4.params.action === 'prev' && bt5.params.action === 'close', '浏览器：列出 / 新建 / 上下切换 / 关闭标签');

  /* ---------- 解析：第二批 · 剪贴板 / 截图 / 输入 / 滚动 ---------- */
  const cr = matchOf('剪贴板里是什么');
  const cw = matchOf('把「明天开会」复制到剪贴板');
  ok(cr.name === 'clipboard.read' && cw.name === 'clipboard.write' && cw.params.text === '明天开会', '剪贴板：读取 / 写入指定文字');
  ok(matchOf('复制').name === 'nav.quickkeys' && matchOf('复制').params.action === 'copy', '剪贴板：裸「复制」走快捷键复制，不抢写入');
  const sc = matchOf('截个图');
  ok(sc.name === 'screenshot.capture', '截图：截屏指令');
  const q1 = matchOf('粘贴');
  const q2 = matchOf('全选');
  const q3 = matchOf('撤销');
  const q4 = matchOf('切换应用');
  ok(q1.name === 'nav.quickkeys' && q1.params.action === 'paste' && q2.params.action === 'select_all' && q3.params.action === 'undo' && q4.params.action === 'switch_app', '快捷键：粘贴 / 全选 / 撤销 / 切换应用');
  const ty = matchOf('输入你好世界');
  ok(ty.name === 'input.type' && ty.params.text === '你好世界', '输入：纯文字输入');
  ok(matchOf('输入打开计算器') === null, '输入：带应用/窗口词不抢跑');
  const scrl = matchOf('向下滚动3格');
  ok(scrl.name === 'scroll.pane' && scrl.params.direction === 'down' && scrl.params.amount === 3, '滚动：方向与格数');

  /* ---------- 解析：第二批 · 应用切换 / 系统信息 / 目录 / 提醒 ---------- */
  const sw = matchOf('切到微信');
  ok(sw.name === 'app.switch' && sw.params.name === '微信', '切换：切到已运行应用');
  const i1 = matchOf('现在几点');
  const i2 = matchOf('电量多少');
  const i3 = matchOf('连的什么Wi-Fi');
  const i4 = matchOf('在听什么歌');
  ok(i1.name === 'system.info' && i1.params.action === 'time' && i2.params.action === 'battery' && i3.params.action === 'wifi' && i4.params.action === 'track', '信息：时间 / 电量 / Wi-Fi / 曲目');
  const f1 = matchOf('打开下载文件夹');
  const f2 = matchOf('打开桌面');
  ok(f1.name === 'file.folder' && f1.params.dir === 'Downloads' && f2.name === 'file.folder' && f2.params.dir === 'Desktop', '目录：下载 / 桌面优先于打开应用');
  const rm = matchOf('提醒我买牛奶');
  ok(rm.name === 'reminder.create' && rm.params.title === '买牛奶', '提醒：新建提醒事项');
  ok(matchOf('提醒我蓝牙是什么') === null, '提醒：疑问句式不误触发');
  }

  /* ---------- 工具接入 ---------- */
  const toolNames = listTools().map((t) => t.name);
  ok(toolNames.includes('run_skill') && contract.normalizeToolName('skill') === 'run_skill' && contract.riskLevel('run_skill') === 'confirm' && policy.semanticRisk('run_skill', { text: '' }).level === 'confirm', 'run_skill 工具已注册且为确认级风险');
  const missTool = await executeTool('run_skill', { text: '帮我分析一下这个项目' }, process.cwd());
  ok(missTool && missTool.matched === false && missTool.fallback === true && missTool.error, 'executeTool run_skill 未命中返回 fallback，不产生副作用');
  const badSkill = await executeTool('run_skill', { skill: 'no.such.skill' }, process.cwd());
  ok(badSkill && badSkill.matched === false && badSkill.fallback === true && /未注册/.test(badSkill.error || ''), 'executeTool run_skill 支持按技能名调用，未注册技能如实回退');

  /* ---------- 浏览器定位器通道 ---------- */
  const actTool = listTools().find((t) => t.name === 'browser_act');
  ok(Boolean(actTool) && contract.riskLevel('browser_act') === 'confirm' && ['click', 'type', 'select', 'read'].every((x) => actTool.parameters.properties.action.enum.includes(x)), 'browser_act 工具已注册、确认级风险，动作枚举完整');
  const badAct = await executeTool('browser_act', { action: 'bogus' }, process.cwd());
  ok(badAct && badAct.error && /action 必须是/.test(badAct.error || ''), 'browser_act 非法动作直接报错，不产生副作用');
  const readAct = await executeTool('browser_act', { action: 'read' }, process.cwd());
  ok(readAct && typeof readAct.result === 'string', 'browser_act read 读取前台浏览器页面清单（无浏览器时如实回空）');

  /* ---------- 前台自身判断 ---------- */
  ok(skillUtil.isSelfForeground('Astra 工作台') && skillUtil.isSelfForeground('Electron') && skillUtil.isSelfForeground('astra-helper'), '自身进程名识别为前台自身');
  ok(!skillUtil.isSelfForeground('Safari') && !skillUtil.isSelfForeground('微信') && !skillUtil.isSelfForeground(''), '外部应用与空前台不误判为自身');

  /* ---------- 用户技能包目录加载（P2-8） ---------- */
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-skill-test-'));
    const mk = (dir, obj) => {
      fs.mkdirSync(path.join(tmp, 'user_skills', dir), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'user_skills', dir, 'manifest.json'), JSON.stringify(obj));
    };
    mk('demo', { name: 'demo', title: '演示包甲', description: '打开示例', keywords: ['演示包甲'], action: { type: 'open_url', url: 'https://example.com' } });
    mk('bad', { name: 'bad', keywords: ['badkw'], action: { type: 'shell', cmd: 'rm -rf /' } });
    const r = userSkillsMod.loadUserSkills(tmp, core);
    ok(r.loaded === 1 && r.errors.length === 1, '用户技能包：合法包加载，shell 动作被拒并记错误');
    const m = core.matchSkill('用一下演示包甲');
    ok(m && m.skill.name === 'user.demo', '用户技能包：关键词命中注册技能');
    const off = userSkillsMod.setEnabled(tmp, core, 'user.demo', false);
    ok(off.ok && core.matchSkill('演示包甲') === null, '用户技能包：停用后不再命中');
    const on = userSkillsMod.setEnabled(tmp, core, 'user.demo', true);
    ok(on.ok && core.matchSkill('演示包甲') !== null, '用户技能包：重新启用后恢复命中');
    const bad = userSkillsMod.buildSkillDef({ name: 'x', keywords: ['k'], action: { type: 'open_url', url: 'ftp://no' } });
    ok(bad.error && /url/.test(bad.error), '用户技能包：非 http(s) 链接被拒');
    userSkillsMod.unloadUserSkills(core);
  }

  console.log(`\n${passed} 项技能注册表测试全部通过`);
})().catch((e) => { console.error(e); process.exit(1); });