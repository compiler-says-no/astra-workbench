'use strict';

/**
 * Skydive 确定性技能注册表。
 *
 * 目标：常规语音指令（打开/退出应用、打开网站、搜索、系统开关、外观、音量、媒体、锁屏）
 * 走「文本 → 规则解析 → 平台确定性执行 → 读回状态复核」的通道，不依赖大模型看图操作；
 * 未命中或技能显式 fallback 时，才交给大模型 Computer Use 兜底。
 *
 * 技能契约（defineSkill）：
 *   name        唯一标识，如 'system.toggle'
 *   title       展示名，如 '蓝牙 / Wi-Fi 开关'
 *   description 说明
 *   platforms   支持的 process.platform 列表，默认 ['darwin', 'win32']
 *   risk        'confirm' | 'read'，用于工具风险说明
 *   priority    匹配优先级，数值越大越先尝试（默认 50）
 *   match(text) 返回参数对象表示命中；返回 null/false 表示不匹配
 *   run(params, ctx) 返回 { ok, summary, verified, fallback?, data? }
 *        ok:       是否成功完成
 *        summary:  面向用户的结论（成功或失败都给人话）
 *        verified: 是否已读回状态复核
 *        fallback: true 表示不归我管/做不了，请交给下一层（旧快速通道或大模型）
 */

const registry = [];
let seq = 0;

function normalizeText(text) {
  return String(text || '').trim().replace(/^[，。！？、；：\s]+|[，。！？、；：\s]+$/g, '').replace(/\s+/g, ' ');
}

/** 强连接词：出现即视为多步骤复合指令，确定性技能不接管，交模型编排。 */
const CONNECTOR_RE = /(然后|接着|再然后|之后|另外|第二步|再来|然后再|先把|先去)/;

/** 动作动词：用于判断逗号/分号分隔的两段是否各是一个独立动作。 */
const ACTION_VERB_RE = /(打开|关掉|关闭|退出|切到|切换|输入|键入|打字|点击|搜索|粘贴|复制|剪切|滚动|播放|暂停|停止|下一首|上一首|发送|新建|添加|浏览|访问|进入|调成|调到|设为|收起|最大化|最小化|还原|分屏|刷新|全选|撤销|重做|保存|回车|退格|放大|缩小|显示桌面|提醒|打开文件夹|打开目录)/;

/**
 * 判断是否为多步骤复合指令。
 * 规则保守：显式连接词直接判定；逗号/分号分隔出两段及以上、且命中两个及以上动作动词才判定。
 * 单一动作指令（含参数里带逗号的搜索词）不会被误挡。
 */
function isCompoundCommand(text) {
  const t = String(text || '');
  if (CONNECTOR_RE.test(t)) return true;
  const parts = t.split(/[，,；;]/).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return false;
  const verbParts = parts.filter((p) => ACTION_VERB_RE.test(p));
  return verbParts.length >= 2;
}

function platformSupported(skill) {
  if (!skill.platforms || !skill.platforms.length) return true;
  return skill.platforms.includes(process.platform);
}

function defineSkill(def) {
  if (!def || typeof def !== 'object') throw new Error('skill 定义必须是对象');
  if (!def.name || !/^[a-z][a-z0-9_.-]*$/i.test(def.name)) throw new Error('skill 需要合法的 name（字母开头，可含 . _ -）');
  if (typeof def.match !== 'function' || typeof def.run !== 'function') throw new Error(`skill ${def.name} 需要 match() 与 run()`);
  return Object.assign(
    { title: def.name, description: '', platforms: ['darwin', 'win32'], risk: 'confirm', priority: 50 },
    def,
    { _seq: def._seq || ++seq }
  );
}

function registerSkill(def) {
  const skill = defineSkill(def);
  const i = registry.findIndex((s) => s.name === skill.name);
  if (i >= 0) {
    skill._seq = registry[i]._seq;
    registry[i] = skill;
  } else {
    registry.push(skill);
  }
  registry.sort((a, b) => (b.priority - a.priority) || (a._seq - b._seq));
  return skill;
}

function getSkill(name) {
  return registry.find((s) => s.name === name) || null;
}

function unregisterSkill(name) {
  const i = registry.findIndex((s) => s.name === name);
  if (i >= 0) registry.splice(i, 1);
  return i >= 0;
}

function listSkills() {
  return registry.map((s) => ({
    name: s.name,
    title: s.title,
    description: s.description,
    platforms: s.platforms.slice(),
    risk: s.risk,
    priority: s.priority,
  }));
}

/** 按注册顺序（priority 降序）返回第一个命中且当前平台支持的技能。 */
function matchSkill(text) {
  const t = normalizeText(text);
  if (!t) return null;
  if (isCompoundCommand(t)) return null;
  for (const skill of registry) {
    if (!platformSupported(skill)) continue;
    let params = null;
    try { params = skill.match(t); } catch (_) { params = null; }
    if (params) return { skill, params, text: t };
  }
  return null;
}

/**
 * 执行入口。input 可以是：
 *   - 字符串：按文本匹配技能
 *   - { text }：同上
 *   - { skill, params }：直接指定技能
 * 统一返回 { ok, matched, skill, title, params, summary, result, verified, fallback, error }。
 */
async function runSkill(input, ctx) {
  const o = ctx && typeof ctx === 'object' ? ctx : {};
  let skill = null;
  let params = null;
  let text = '';

  if (typeof input === 'string') {
    text = normalizeText(input);
    const m = matchSkill(text);
    if (!m) return { ok: false, matched: false, fallback: true, summary: '没有匹配到确定性技能', error: '没有匹配到确定性技能' };
    skill = m.skill;
    params = m.params;
  } else if (input && typeof input === 'object') {
    if (input.skill) {
      skill = getSkill(String(input.skill));
      if (!skill) {
        return { ok: false, matched: false, fallback: true, summary: `未注册的技能：${input.skill}`, error: `未注册的技能：${input.skill}` };
      }
      if (!platformSupported(skill)) {
        const msg = `技能「${skill.title}」不支持当前系统（${process.platform}）`;
        return { ok: false, matched: true, skill: skill.name, title: skill.title, fallback: true, summary: msg, error: msg };
      }
      params = input.params && typeof input.params === 'object' ? input.params : {};
    } else {
      text = normalizeText(input.text);
      const m = matchSkill(text);
      if (!m) return { ok: false, matched: false, fallback: true, summary: '没有匹配到确定性技能', error: '没有匹配到确定性技能' };
      skill = m.skill;
      params = m.params;
    }
  } else {
    return { ok: false, matched: false, fallback: true, summary: '缺少技能文本或名称', error: '缺少技能文本或名称' };
  }

  let raw;
  try {
    raw = await skill.run(params, o);
  } catch (err) {
    raw = { ok: false, fallback: true, summary: `技能执行异常：${err && err.message ? err.message : String(err)}` };
  }
  raw = raw && typeof raw === 'object' ? raw : { ok: true, summary: String(raw || '') };

  const errorText = raw.error ? String(raw.error) : (raw.ok === false ? String(raw.summary || '技能执行失败') : '');
  const ok = raw.ok !== false && !errorText;
  const summary = String(raw.summary || raw.result || (ok ? '已完成' : errorText));
  const out = {
    ok,
    matched: true,
    skill: skill.name,
    title: skill.title,
    params,
    summary,
    verified: raw.verified === true,
    fallback: raw.fallback === true,
  };
  if (ok) out.result = summary;
  else out.error = summary || errorText;
  if (raw.data !== undefined) out.data = raw.data;
  return out;
}

/** 转成 Astra 工具契约的返回形状（{ result } 或 { error }，附带 matched/fallback/verified 便于调用方判断）。 */
function toToolResult(r) {
  if (!r || !r.matched) {
    return { error: (r && r.error) || '没有匹配到确定性技能', matched: false, fallback: true };
  }
  if (r.ok) {
    return { result: r.result || r.summary, skill: r.skill, title: r.title, matched: true, verified: r.verified === true, fallback: false };
  }
  return { error: r.error || r.summary, skill: r.skill, title: r.title, matched: true, verified: false, fallback: r.fallback === true };
}

/** 重置注册表（仅供测试使用）。 */
function resetSkills() {
  registry.length = 0;
  seq = 0;
}

module.exports = { defineSkill, registerSkill, unregisterSkill, getSkill, listSkills, matchSkill, runSkill, toToolResult, normalizeText, resetSkills, isCompoundCommand };