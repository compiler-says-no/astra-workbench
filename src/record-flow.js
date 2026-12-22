'use strict';

/**
 * 录制 → 技能导出闭环（确定性部分，纯函数可测）。
 *
 * 链路：
 *   录制事件流（鼠标/键盘/滚动/窗口切换/关键帧）
 *     → summarizeSteps 规范化步骤 + 抽取可变参数 + 提炼固定规则
 *     → buildBlocks 内容块（意图 / 步骤 / 参数 / 固定规则 / 预期结果 / 口播证据）
 *     → validateRecording 产物一致性校验（事件非空、音频与转写归属本次）
 *     → blocksToSkillDef 注册为注册表条目（流程索引，坐标不固化，界面操作交回操作通道）
 *
 * 诚实边界：
 *   - 录制坐标只作为参考快照，不承诺在另一台机器/另一个界面原样复现；
 *     技能 run 一律 fallback，由 Skydive 宏回放或模型按步骤执行。
 *   - 口播转写（narration）缺失时如实标注「缺口播证据」，不臆造意图。
 */

const fs = require('fs');
const path = require('path');

const MAX_STEPS = 40;
const FLOWS_FILE = () => {
  const dir = process.env.ASTRA_DATA_DIR || path.join(process.env.HOME || '/tmp', '.astra-workbench');
  return path.join(dir, 'recorded-flows.json');
};

function slugify(name) {
  const base = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'flow';
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, Number(n) || lo));
}

// 解析单个按键事件（与前端 demoKeyInfo 对齐）
function keyInfo(ev) {
  const mods = Array.isArray(ev.mods) ? ev.mods : [];
  const chars = String(ev.chars || '');
  const keyCode = Number(ev.keyCode);
  const combo = mods.filter((m) => ['cmd', 'ctrl', 'alt', 'shift'].includes(m));
  if (combo.length) {
    const key = combo.map((m) => (m === 'cmd' ? 'cmd' : m)).join('+') + '+' + (chars || 'key' + keyCode);
    return { shortcut: true, key };
  }
  if (chars === '\n' || ev.key === 'Enter') return { shortcut: false, key: 'Enter' };
  if (chars === '\t') return { shortcut: false, key: 'Tab' };
  if (chars === '' || ev.key === 'Escape') return { shortcut: false, key: 'Escape' };
  if (chars === '\b') return { shortcut: false, key: 'Backspace' };
  if (chars === ' ') return { shortcut: false, key: 'Space' };
  if (/^[a-z]$/i.test(chars)) return { shortcut: false, key: chars };
  return { shortcut: false, key: '' };
}

/** 事件流 → 规范化步骤 + 参数清单（纯函数）。 */
function summarizeSteps(events) {
  const steps = [];
  const params = [];
  const fixedRules = [];
  const windows = [];
  let typed = '';
  let paramSeq = 0;

  const flushTyped = () => {
    if (!typed) return;
    let text = typed;
    typed = '';
    if (text.length >= 3) {
      paramSeq += 1;
      const pname = 'input_' + paramSeq;
      params.push({ name: pname, label: '第 ' + paramSeq + ' 处输入', default: text });
      text = '{{' + pname + '}}';
    }
    steps.push({ action: 'type', text });
  };

  for (const ev of events || []) {
    const t = String(ev.type || '');
    if (t === 'record_start') continue;
    if (t === 'keyframe') continue;
    if (t === 'window_switch') {
      flushTyped();
      const app = String(ev.app || '').trim();
      if (app) {
        windows.push(app);
        fixedRules.push('切到应用：' + app);
        steps.push({ action: 'switch_app', app });
      }
      continue;
    }
    if (t === 'click' || t === 'right_click') {
      flushTyped();
      steps.push({
        action: t === 'right_click' ? 'right_click' : Number(ev.clicks) >= 2 ? 'double_click' : 'click',
        x: Math.round(Number(ev.x) || 0),
        y: Math.round(Number(ev.y) || 0),
        button: t === 'right_click' ? 'right' : 'left',
        count: Number(ev.clicks) >= 2 ? 2 : 1,
        note: '录制坐标为参考快照，复现时以当前界面元素为准',
      });
    } else if (t === 'scroll') {
      flushTyped();
      const dy = Number(ev.dy || 0);
      const dx = Number(ev.dx || 0);
      const dir = Math.abs(dy) >= Math.abs(dx) ? (dy >= 0 ? 'down' : 'up') : (dx >= 0 ? 'right' : 'left');
      const amount = clamp(Math.round(Math.abs(dy || dx) / 40) || 1, 1, 20);
      steps.push({ action: 'scroll', direction: dir, amount });
    } else if (t === 'key') {
      const info = keyInfo(ev);
      if (!info.key) continue;
      if (info.shortcut) {
        flushTyped();
        fixedRules.push('快捷键：' + info.key);
        steps.push({ action: 'key', keys: info.key });
      } else if (['Enter', 'Tab', 'Escape'].includes(info.key)) {
        flushTyped();
        steps.push({ action: 'key', keys: info.key });
      } else if (info.key === 'Backspace') {
        if (typed) typed = typed.slice(0, -1);
        else steps.push({ action: 'key', keys: 'Backspace' });
      } else if (info.key === 'Space') {
        typed += ' ';
      } else if (info.key.length === 1) {
        typed += info.key;
      }
    }
  }
  flushTyped();

  const truncated = steps.length > MAX_STEPS;
  return {
    steps: steps.slice(0, MAX_STEPS),
    params,
    fixedRules: Array.from(new Set(fixedRules)),
    windows: Array.from(new Set(windows)).slice(0, 12),
    truncated,
  };
}

/** 从口播文本推断意图（仅做关键词归整，不做大模型理解）。 */
function inferGoal(narration, fallbackName) {
  const t = String(narration || '').trim();
  if (!t) return String(fallbackName || '演示流程').trim().slice(0, 60) || '演示流程';
  const cleaned = t.replace(/^(帮我|给我|我要|我想|麻烦|请|你|来|一下|这个|那个)/g, '').replace(/[。！？!?.\s]+$/g, '').trim();
  return (cleaned || t).slice(0, 60);
}

/**
 * 事件流 + 可选口播转写 → 内容块。
 * @param {Array} events 录制事件
 * @param {{name?:string, narration?:string, durationMs?:number}} opts
 */
function buildBlocks(events, opts = {}) {
  const { steps, params, fixedRules, windows, truncated } = summarizeSteps(events);
  const narrationText = String(opts.narration || '').trim();
  const goal = inferGoal(narrationText, opts.name);
  return {
    id: 'record.' + slugify(goal) + '-' + Date.now().toString(36),
    name: goal,
    description: narrationText ? '口播：' + narrationText.slice(0, 120) : '由演示录制生成的可复用流程',
    steps,
    params,
    fixedRules,
    windows,
    expected: narrationText ? '按口播完成「' + goal + '」' : '未在演示/口播中说明预期结果',
    narration: {
      text: narrationText,
      has: Boolean(narrationText),
      source: narrationText ? 'asr' : 'none',
    },
    durationMs: Number(opts.durationMs) || 0,
    truncated,
    recordedAt: Date.now(),
    source: 'demonstration',
  };
}

/**
 * 录制产物一致性校验。
 * @param {{events:Array, wavPath?:string, asrJsonl?:string, narration?:string}} artifact
 * 返回 { ok, issues:[], events, hasAudio, asrAttached }
 */
function validateRecording(artifact = {}) {
  const issues = [];
  const events = Array.isArray(artifact.events) ? artifact.events : [];
  const actionable = events.filter((e) => ['click', 'right_click', 'scroll', 'key', 'window_switch'].includes(String(e.type || '')));
  if (!actionable.length) issues.push('没有录到可执行操作（点击/输入/滚动/切换）');

  let hasAudio = false;
  if (artifact.wavPath) {
    try {
      const st = fs.statSync(artifact.wavPath);
      if (!st.isFile()) issues.push('音频路径不是普通文件');
      else if (st.size <= 44) issues.push('音频文件过小（≤44 字节），视为无效录音');
      else hasAudio = true;
    } catch (_) {
      issues.push('音频文件不存在：' + artifact.wavPath);
    }
  }

  let asrAttached = false;
  if (artifact.asrJsonl) {
    try {
      const st = fs.statSync(artifact.asrJsonl);
      if (st.isFile() && st.size > 0) asrAttached = true;
      else issues.push('ASR 转写文件为空或不存在');
    } catch (_) {
      issues.push('ASR 转写文件不存在：' + artifact.asrJsonl);
    }
  }

  if (hasAudio && !asrAttached && !artifact.narration) {
    issues.push('有录音但未取得口播转写：流程将缺少口播证据（可继续，不伪造文本）');
  }

  return { ok: issues.length === 0 || issues.some((i) => i.includes('口播证据')), issues, events, hasAudio, asrAttached };
}

/**
 * 内容块 → 注册表技能定义。
 * 注意：run 不固化坐标回放，一律 fallback 交回宏/模型；条目用于流程索引与语音检索。
 */
function blocksToSkillDef(blocks) {
  if (!blocks || !Array.isArray(blocks.steps) || !blocks.steps.length) {
    throw new Error('流程至少需要 1 个步骤才能注册为技能');
  }
  const suffix = String(blocks.id || '').split('-').pop() || Date.now().toString(36);
  const name = 'record.' + slugify(blocks.name) + '-' + suffix;
  const goal = String(blocks.name || '').trim();
  const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, '');
  const aliases = [goal, blocks.description].filter(Boolean).map(norm);

  return {
    name,
    title: goal,
    description: blocks.description || '演示录制流程',
    platforms: ['darwin', 'win32'],
    risk: 'confirm',
    priority: 45,
    match(text) {
      const t = norm(text);
      if (!t || !goal) return null;
      if (aliases.some((a) => a && (t === a || t.includes(a)))) return { flow: name, name: goal };
      return null;
    },
    run() {
      return {
        ok: false,
        fallback: true,
        verified: false,
        summary: '流程「' + goal + '」已登记，界面操作交由 Skydive 按步骤执行（坐标为参考快照，不固化复现）',
        data: { steps: blocks.steps, params: blocks.params || [], fixedRules: blocks.fixedRules || [] },
      };
    },
  };
}

/* ------------------------------ 持久化（userData/data/recorded-flows.json） ------------------------------ */

function readFlowsFile() {
  try {
    const raw = fs.readFileSync(FLOWS_FILE(), 'utf8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

function writeFlowsFile(list) {
  try {
    fs.mkdirSync(path.dirname(FLOWS_FILE()), { recursive: true });
    fs.writeFileSync(FLOWS_FILE(), JSON.stringify(list.slice(0, 30), null, 2), 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

function saveFlow(blocks) {
  const list = readFlowsFile().filter((f) => f.name !== blocks.name);
  list.unshift(blocks);
  writeFlowsFile(list);
  return blocks;
}

function loadFlows() {
  return readFlowsFile();
}

function removeFlow(name) {
  const list = readFlowsFile().filter((f) => f.name !== name);
  writeFlowsFile(list);
  return true;
}

/** 流程 → SKILL.md 文本（导出/存档用）。 */
function flowToSkillMarkdown(blocks) {
  const lines = [];
  lines.push('---');
  lines.push('name: ' + blocks.name);
  lines.push('description: ' + (blocks.description || '由演示录制生成的电脑操作流程'));
  lines.push('source: demonstration');
  lines.push('---', '');
  lines.push('# ' + blocks.name, '');
  if (blocks.narration && blocks.narration.has) lines.push('口播说明：' + blocks.narration.text, '');
  if (blocks.params && blocks.params.length) {
    lines.push('## 参数', '');
    blocks.params.forEach((p) => lines.push('- `' + p.name + '`：' + (p.label || p.name) + '（演示默认值：`' + String(p.default || '').replace(/`/g, '') + '`）'));
    lines.push('');
  }
  if (blocks.fixedRules && blocks.fixedRules.length) {
    lines.push('## 固定规则', '');
    blocks.fixedRules.forEach((r) => lines.push('- ' + r));
    lines.push('');
  }
  lines.push('## 操作步骤', '');
  (blocks.steps || []).forEach((a, i) => {
    const act = String(a.action || '');
    if (act === 'click' || act === 'double_click' || act === 'right_click') lines.push((i + 1) + '. ' + act + ' 参考位置 (' + Math.round(a.x) + ', ' + Math.round(a.y) + ')，以当前界面元素为准');
    else if (act === 'type') lines.push((i + 1) + '. 输入文字：`' + String(a.text || '') + '`');
    else if (act === 'key') lines.push((i + 1) + '. 按快捷键：`' + String(a.keys || '') + '`');
    else if (act === 'scroll') lines.push((i + 1) + '. 向' + (a.direction || 'down') + '滚动 ' + (a.amount || 1) + ' 格');
    else if (act === 'switch_app') lines.push((i + 1) + '. 切到应用：' + (a.app || ''));
    else lines.push((i + 1) + '. `' + JSON.stringify(a) + '`');
  });
  lines.push('', '> 录制坐标为参考快照，不保证在其他界面原样复现；实际执行由 Skydive 按步骤操作。');
  return lines.join('\n');
}

module.exports = {
  slugify,
  summarizeSteps,
  buildBlocks,
  validateRecording,
  blocksToSkillDef,
  flowToSkillMarkdown,
  saveFlow,
  loadFlows,
  removeFlow,
  FLOWS_FILE,
  MAX_STEPS,
};
