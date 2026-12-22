'use strict';
const { normalizeToolName } = require('./tool-contract');

const HIGH_COMMAND = /(?:^|[;&|]\s*|\s)(?:rm\s+-[a-z]*r[a-z]*|del\s+\/[sq]|erase\s+\/|remove-item|move-item|mv\s+|git\s+push|npm\s+publish|pnpm\s+publish|yarn\s+npm\s+publish|gh\s+release\s+(?:create|upload)|docker\s+(?:rm|rmi|system\s+prune)|format\s+|diskpart|shutdown|reboot|sc\s+delete|reg\s+delete)\b/i;
const HIGH_TEXT = /删除|移除|清空|永久|发送|提交|发布|支付|付款|转账|购买|确认订单|delete|remove|send|submit|publish|pay|purchase|transfer/i;
function commandRisk(command) { return HIGH_COMMAND.test(String(command || '')) ? 'high' : 'confirm'; }
function semanticRisk(name, args, context) {
  const n = normalizeToolName(name);
  const a = args && typeof args === 'object' ? args : {};
  const label = [a.text, a.target, a.label, a.name, a.path, a.from, a.to, a.url].filter(Boolean).join(' ');
  if (n === 'run_command' && commandRisk(a.command) === 'high') return { level: 'high', reason: '命令包含删除、移动、推送或发布等不可逆/外部影响操作' };
  if (/^(write_file|transfer_data|move_file|delete_file)$/.test(n)) return { level: n === 'write_file' ? 'confirm' : 'high', reason: '文件修改、移动或外部数据提交' };
  if (/^mcp__/.test(n) && HIGH_TEXT.test(label)) return { level: 'high', reason: '外部 MCP 操作包含发送、删除、支付或发布语义' };
  if (n === 'key_press') {
    const keys = String(a.keys || a.key || '').toLowerCase();
    if (/(?:ctrl|control|cmd|command|meta|win)\s*\+\s*(?:d|delete|backspace)|shift\s*\+\s*delete|^delete$|^backspace$/.test(keys)) return { level: 'high', reason: '快捷键可能删除当前内容或文件' };
  }
  if (/^(click|double_click|right_click|browser_click|browser_act|ax_press)$/.test(n) && HIGH_TEXT.test(label)) return { level: 'high', reason: '目标控件文字包含高风险操作' };
  if (n === 'system_control') return { level: 'confirm', reason: '系统开关状态变更（蓝牙/Wi-Fi），需确认后执行' };
  if (n === 'run_skill') return { level: 'confirm', reason: '确定性技能会直接操作本机（开关/音量/退出应用/打开网页等），需确认后执行' };
  // 录制/导出属于 human-initiated 工序：模型不得自行持久化技能或删除录制，必须人工确认。
  if (n === 'record_flow_save') return { level: 'high', reason: '保存录制为技能会写入本机持久文件，需人工确认' };
  if (n === 'record_flow_remove') return { level: 'high', reason: '删除已录制技能是不可逆操作，需人工确认' };
  if (context && context.systemDialog && /^(click|key_press)$/.test(n)) return { level: 'high', reason: '当前动作发生在系统确认弹窗中' };
  return { level: 'normal', reason: '' };
}
module.exports = { semanticRisk, commandRisk };
