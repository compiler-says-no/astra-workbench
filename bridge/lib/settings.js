'use strict';

/**
 * Astra Bridge 配置与审计日志。
 * 配置文件：<ASTRA_DATA_DIR || repo/data>/bridge-config.json
 * 审计日志：<ASTRA_DATA_DIR || repo/data>/bridge-audit.log（JSON Lines）
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function dataDir() {
  const d = process.env.ASTRA_DATA_DIR || path.join(REPO_ROOT, 'data');
  try { fs.mkdirSync(d, { recursive: true }); } catch (_) {}
  return d;
}

function configPath() {
  return path.join(dataDir(), 'bridge-config.json');
}

function auditPath() {
  return path.join(dataDir(), 'bridge-audit.log');
}

const DEFAULT_CONFIG = {
  enabled: true,
  read_only: false,
  require_approval: false,
  host: '127.0.0.1',
  port: 18791,
  token: '',
  audit_max_mb: 5,
  tool_profile: 'full',
  require_physical_confirmation: false,
};

function readConfig() {
  let raw = {};
  try {
    if (fs.existsSync(configPath())) raw = JSON.parse(fs.readFileSync(configPath(), 'utf8')) || {};
  } catch (_) { raw = {}; }
  const cfg = { ...DEFAULT_CONFIG, ...raw };
  cfg.token = String(process.env.ASTRA_BRIDGE_TOKEN || cfg.token || '');
  cfg.read_only = Boolean(cfg.read_only);
  cfg.require_approval = Boolean(cfg.require_approval);
  cfg.enabled = cfg.enabled !== false;
  cfg.port = Number(cfg.port) || 18791;
  cfg.host = String(cfg.host || '127.0.0.1');
  cfg.tool_profile = cfg.tool_profile === 'core' ? 'core' : 'full';
  cfg.require_physical_confirmation = Boolean(cfg.require_physical_confirmation);
  return cfg;
}

function writeConfig(patch = {}) {
  let cur = {};
  try {
    if (fs.existsSync(configPath())) cur = JSON.parse(fs.readFileSync(configPath(), 'utf8')) || {};
  } catch (_) { cur = {}; }
  const next = { ...DEFAULT_CONFIG, ...cur };
  for (const k of ['enabled', 'read_only', 'require_approval', 'host', 'port', 'token', 'audit_max_mb', 'tool_profile', 'require_physical_confirmation']) {
    if (patch[k] !== undefined) next[k] = patch[k];
  }
  next.tool_profile = next.tool_profile === 'core' ? 'core' : 'full';
  next.require_physical_confirmation = Boolean(next.require_physical_confirmation);
  next.enabled = next.enabled !== false;
  next.read_only = Boolean(next.read_only);
  next.require_approval = Boolean(next.require_approval);
  next.port = Number(next.port) || 18791;
  next.host = String(next.host || '127.0.0.1');
  next.token = String(next.token || '');
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(next, null, 2), 'utf8');
  return { ...DEFAULT_CONFIG, ...next };
}

function rotateIfNeeded() {
  try {
    const cfg = readConfig();
    const maxBytes = Math.max(1, Number(cfg.audit_max_mb) || 5) * 1024 * 1024;
    const p = auditPath();
    if (fs.existsSync(p) && fs.statSync(p).size > maxBytes) {
      const old = p + '.1';
      try { if (fs.existsSync(old)) fs.unlinkSync(old); } catch (_) {}
      fs.renameSync(p, old);
    }
  } catch (_) {}
}

function appendAudit(record) {
  try {
    rotateIfNeeded();
    const entry = { at: new Date().toISOString(), ...record };
    fs.appendFileSync(auditPath(), JSON.stringify(entry) + '\n', 'utf8');
    return entry;
  } catch (_) { return null; }
}

function readAudit(limit = 50) {
  try {
    const p = auditPath();
    if (!fs.existsSync(p)) return [];
    const st = fs.statSync(p);
    const take = Math.min(st.size, 256 * 1024);
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(take);
    fs.readSync(fd, buf, 0, take, st.size - take);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    const out = [];
    for (const line of lines.slice(-Math.max(1, Math.min(500, limit)))) {
      try { out.push(JSON.parse(line)); } catch (_) {}
    }
    return out;
  } catch (_) { return []; }
}

module.exports = { dataDir, configPath, auditPath, readConfig, writeConfig, appendAudit, readAudit, DEFAULT_CONFIG };
