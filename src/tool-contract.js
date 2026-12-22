'use strict';

const ERROR_CODES = Object.freeze({ INVALID_ARGUMENT: 'INVALID_ARGUMENT', CONFIRMATION_REQUIRED: 'CONFIRMATION_REQUIRED', PERMISSION_DENIED: 'PERMISSION_DENIED', NOT_FOUND: 'NOT_FOUND', UNSUPPORTED: 'UNSUPPORTED', TIMEOUT: 'TIMEOUT', RUNTIME_LOCKED: 'RUNTIME_LOCKED', EXECUTION_FAILED: 'EXECUTION_FAILED', MODEL_ERROR: 'MODEL_ERROR' });
const ALIASES = Object.freeze({ ls: 'list_dir', dir: 'list_dir', list_directory: 'list_dir', cat: 'read_file', open_file: 'read_file', project_overview: 'project_analyze', analyze_project: 'project_analyze', shell: 'run_command', terminal: 'run_command', exec: 'run_command', click: 'mouse_click', capture_screen: 'screenshot', keypress: 'key_press' });
const RISK = Object.freeze({ project_analyze: 'read', list_dir: 'read', search_files: 'read', read_file: 'read', working_context: 'read', open_url: 'read', run_command: 'confirm', write_file: 'confirm', delete_file: 'high', click: 'confirm', key_press: 'confirm', transfer_data: 'high' });
function normalizeToolName(name) { const n = String(name || '').trim(); return ALIASES[n] || n; }
function riskLevel(name, args) { const n = normalizeToolName(name); if (/^mcp__/.test(n)) return 'high'; return RISK[n] || (/^(click|mouse_|double|right|drag|type|key|hotkey|browser_|scrcpy_)/.test(n) ? 'confirm' : 'read'); }
function ok(result, extra) { return Object.assign({ ok: true, schemaVersion: 1, result: result == null ? '' : result }, extra || {}); }
function fail(code, message, details) { return { ok: false, schemaVersion: 1, code: code || ERROR_CODES.EXECUTION_FAILED, error: String(message || '工具执行失败'), details: details || null }; }
function normalizeResult(value) { if (!value || typeof value !== 'object') return ok(value); if (value.error) return Object.assign(fail(value.code || ERROR_CODES.EXECUTION_FAILED, value.error, value.details), value); return Object.assign(ok(value.result == null ? value : value.result), value); }
function decorateSchema(tool) { return Object.assign({}, tool, { schemaVersion: 1, riskLevel: riskLevel(tool.name), resultContract: { type: 'object', required: ['schemaVersion'], properties: { ok: { type: 'boolean' }, result: {}, error: { type: 'string' }, code: { type: 'string', enum: Object.values(ERROR_CODES) } } } }); }
module.exports = { ERROR_CODES, ALIASES, normalizeToolName, riskLevel, ok, fail, normalizeResult, decorateSchema };
