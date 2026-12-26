'use strict';

/**
 * 注册内置确定性技能。新增技能：在对应模块导出定义并加入下面数组即可。
 */

const core = require('./index');
const defs = [
  ...require('./web'),
  ...require('./system'),
  ...require('./media'),
  ...require('./apps'),
  ...require('./window'),
  ...require('./browser'),
  ...require('./info'),
  ...require('./reminder'),
  ...require('./clipboard'),
  ...require('./shot'),
  ...require('./keys'),
];

for (const def of defs) core.registerSkill(def);

// 重建此前录制保存的流程条目（坐标不固化，仅作流程索引；失败不影响内置技能）
try {
  const rf = require('../record-flow');
  for (const f of rf.loadFlows()) {
    if (f && Array.isArray(f.steps) && f.steps.length) {
      try { core.registerSkill(rf.blocksToSkillDef(f)); } catch (_) {}
    }
  }
} catch (_) {}

// 用户技能包目录加载（P2-8）：由 tools.js 在拿到 DATA_DIR 后调用 initUserSkills
const user = require('./user');
core.initUserSkills = (dataDir) => user.loadUserSkills(dataDir, core);
core.reloadUserSkills = (dataDir) => { user.unloadUserSkills(core); return user.loadUserSkills(dataDir, core); };
core.userSkills = user;

module.exports = core;