'use strict';

/**
 * 用户技能包目录加载器（P2-8）。
 *
 * 设计边界（安全优先）：
 *  - 不加载/执行任意用户脚本，只解析声明式 manifest.json；
 *  - action 类型走白名单：open_url（固定 http(s) 地址）、note（纯说明，不执行系统动作）；
 *  - 不开放 shell / 命令 / 脚本执行；
 *  - 禁用名单持久化在 <DATA_DIR>/user_skills_enabled.json，键为技能名，false=禁用。
 *
 * manifest.json 字段：
 *   name        唯一标识（建议 user.xxx；非 user. 前缀会自动补）
 *   title       展示名
 *   description 说明（note 动作时作为结论返回）
 *   platforms   可选，['darwin','win32','linux']
 *   risk        可选 'read' | 'confirm'
 *   priority    可选，匹配优先级
 *   keywords    字符串数组，任一在指令文本中包含即命中（大小写不敏感）
 *   action      { type: 'open_url'|'note', url?: 'https://...' }
 */

const fs = require('fs');
const path = require('path');
const { spawnDetached } = require('./util');

const ENABLED_FILE = 'user_skills_enabled.json';
const ACTION_TYPES = ['open_url', 'note'];

function readJsonSafe(p) {
  try {
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    return null;
  }
}

function readDisabledMap(baseDir) {
  const j = readJsonSafe(path.join(baseDir, ENABLED_FILE));
  return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
}

function writeDisabledMap(baseDir, map) {
  try {
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(path.join(baseDir, ENABLED_FILE), JSON.stringify(map, null, 2));
    return true;
  } catch (_) {
    return false;
  }
}

function normalizeName(name) {
  let n = String(name || '').trim();
  if (!/^[a-z][a-z0-9_.-]*$/i.test(n)) return '';
  if (!n.startsWith('user.')) n = 'user.' + n;
  return n.toLowerCase();
}

function validUrl(u) {
  return typeof u === 'string' && /^https?:\/\/[^\s]+$/i.test(u.trim());
}

/** 把 manifest 转成注册表技能定义；非法时返回 { error }。 */
function buildSkillDef(manifest) {
  if (!manifest || typeof manifest !== 'object') return { error: 'manifest 不是对象' };
  const name = normalizeName(manifest.name);
  if (!name) return { error: 'name 缺失或非法（字母开头，可含 . _ -）' };
  const title = String(manifest.title || name).trim();
  const description = String(manifest.description || '').trim();
  const keywords = Array.isArray(manifest.keywords)
    ? manifest.keywords.map((k) => String(k || '').trim()).filter(Boolean)
    : [];
  if (!keywords.length) return { error: `${name} 缺少 keywords` };

  const action = manifest.action && typeof manifest.action === 'object' ? manifest.action : {};
  const atype = String(action.type || '').trim();
  if (!ACTION_TYPES.includes(atype)) return { error: `${name} action.type 不被支持（仅 ${ACTION_TYPES.join('/')}）` };
  if (atype === 'open_url' && !validUrl(action.url)) return { error: `${name} open_url 需要合法 http(s) url` };

  const platforms = Array.isArray(manifest.platforms) && manifest.platforms.length
    ? manifest.platforms.map(String)
    : ['darwin', 'win32', 'linux'];
  const risk = manifest.risk === 'read' ? 'read' : 'confirm';
  const priority = Number.isFinite(Number(manifest.priority)) ? Number(manifest.priority) : 40;

  const kwLower = keywords.map((k) => k.toLowerCase());

  const def = {
    name,
    title,
    description,
    platforms,
    risk,
    priority,
    _userSkill: true,
    match(text) {
      const t = String(text || '').toLowerCase();
      if (!t) return null;
      for (let i = 0; i < kwLower.length; i++) {
        if (t.includes(kwLower[i])) return { keyword: keywords[i] };
      }
      return null;
    },
    async run(params) {
      if (atype === 'note') {
        return { ok: true, summary: description || title, verified: false, data: { skill: name } };
      }
      // open_url
      const r = spawnDetached(
        process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open',
        process.platform === 'win32' ? ['/c', 'start', '', action.url] : [action.url]
      );
      if (r && r.error) return { ok: false, fallback: true, summary: '打开链接失败：' + r.error };
      return { ok: true, summary: `已请求在默认浏览器打开：${action.url}（未复核）`, verified: false, data: { url: action.url } };
    },
  };
  return { def };
}

let loadedNames = [];

/**
 * 扫描 baseDir/user_skills 下各子目录的 manifest.json 并注册。
 * @param {string} baseDir 数据目录（DATA_DIR）
 * @param {object} core   skills/index.js 导出的注册表接口
 * @returns {{ loaded: number, skipped: number, errors: string[] }}
 */
function loadUserSkills(baseDir, core) {
  const errors = [];
  const disabled = readDisabledMap(baseDir);
  const skillsRoot = path.join(baseDir, 'user_skills');
  loadedNames = [];

  if (!fs.existsSync(skillsRoot)) return { loaded: 0, skipped: 0, errors: [] };

  let entries = [];
  try {
    entries = fs.readdirSync(skillsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (e) {
    return { loaded: 0, skipped: 0, errors: [e.message] };
  }

  let loaded = 0;
  let skipped = 0;
  for (const dir of entries) {
    const manifestPath = path.join(skillsRoot, dir, 'manifest.json');
    const manifest = readJsonSafe(manifestPath);
    if (!manifest) { errors.push(`${dir}: 缺少或解析失败 manifest.json`); continue; }
    const built = buildSkillDef(manifest);
    if (built.error) { errors.push(`${dir}: ${built.error}`); continue; }
    const name = built.def.name;
    if (disabled[name] === false) { skipped++; continue; }
    try {
      core.registerSkill(built.def);
      loadedNames.push(name);
      loaded++;
    } catch (e) {
      errors.push(`${dir}: 注册失败 ${e.message}`);
    }
  }
  return { loaded, skipped, errors };
}

/** 卸载全部已加载的用户技能。 */
function unloadUserSkills(core) {
  for (const n of loadedNames) {
    try { core.unregisterSkill(n); } catch (_) {}
  }
  loadedNames = [];
}

/** 当前已注册的用户技能名。 */
function listLoadedNames() {
  return loadedNames.slice();
}

/** 启用/禁用某个用户技能；持久化并即时注册/卸载。 */
function setEnabled(baseDir, core, name, enabled) {
  const disabled = readDisabledMap(baseDir);
  disabled[name] = enabled !== false;
  writeDisabledMap(baseDir, disabled);
  if (enabled === false) {
    core.unregisterSkill(name);
    loadedNames = loadedNames.filter((n) => n !== name);
  } else {
    // 从目录 manifest 重新构建并注册
    const skillsRoot = path.join(baseDir, 'user_skills');
    if (!fs.existsSync(skillsRoot)) return { ok: false, error: '用户技能目录不存在' };
    let found = null;
    for (const dir of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const manifest = readJsonSafe(path.join(skillsRoot, dir.name, 'manifest.json'));
      if (manifest && normalizeName(manifest.name) === name) { found = manifest; break; }
    }
    if (!found) return { ok: false, error: '未找到该技能包目录' };
    const built = buildSkillDef(found);
    if (built.error) return { ok: false, error: built.error };
    core.registerSkill(built.def);
    if (!loadedNames.includes(name)) loadedNames.push(name);
  }
  return { ok: true };
}

module.exports = {
  loadUserSkills,
  unloadUserSkills,
  listLoadedNames,
  setEnabled,
  buildSkillDef,
  readDisabledMap,
};
