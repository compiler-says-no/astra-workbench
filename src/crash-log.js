/**
 * crash-log.js — 进程级异常兜底
 *
 * 捕获 uncaughtException / unhandledRejection，追加写入本地日志文件并输出到控制台，
 * 不中断进程（桌面常驻服务崩溃代价高：用户会话与后台任务都会丢失）。
 * 相同错误 60 秒内只记录一次，防止异常风暴刷爆日志。
 */
const fs = require('fs');
const path = require('path');

function install(dataDir, label) {
  const logPath = path.join(dataDir, 'crash.log');
  const lastLogged = new Map(); // message -> ts

  function log(kind, err) {
    try {
      const msg = String((err && err.stack) || (err && err.message) || err || 'unknown');
      // 限流键用 message（堆栈每次抛出位置不同会变，message 才标识同一错误）
      const key = String((err && err.message) || err || 'unknown');
      const now = Date.now();
      const prev = lastLogged.get(key) || 0;
      if (now - prev < 60000) return; // 同一错误限流
      lastLogged.set(key, now);
      if (lastLogged.size > 200) lastLogged.clear();
      const line = `[${new Date().toISOString()}] [${label}] ${kind}: ${msg}\n\n`;
      fs.appendFileSync(logPath, line);
      console.error(`[${label}] ${kind}:`, (err && err.message) || err);
    } catch (_) {
      // 日志写入失败时至少打到 stderr
      console.error(`[${label}] ${kind} (log write failed):`, err);
    }
  }

  process.on('uncaughtException', (err) => log('uncaughtException', err));
  process.on('unhandledRejection', (reason) => log('unhandledRejection', reason));
  return { logPath };
}

module.exports = { install };
