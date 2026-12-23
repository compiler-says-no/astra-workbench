'use strict';

/**
 * 本机邮件 / 日历专用工具（确定性、不依赖大模型看屏幕）。
 * - 邮件 compose：macOS 直接由 Mail.app 建草稿（不自动发送）；其他平台走系统默认邮件客户端 mailto。
 * - 日历 create：macOS 由 Calendar.app 新建事件；其他平台无统一原生日历通道，降级为复制摘要到剪贴板并打开日历应用，并如实说明。
 * 不主动发送邮件、不删除事件；发送动作需要用户在客户端内显式确认。
 */

const { spawn } = require('child_process');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

function runFile(file, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let out = '';
    let err = '';
    if (child.stdout) child.stdout.on('data', (d) => (out += d.toString('utf8')));
    if (child.stderr) child.stderr.on('data', (d) => (err += d.toString('utf8')));
    const timer = setTimeout(() => { child.kill(); resolve({ code: -1, stdout: out, stderr: err || '超时' }); }, opts.timeout || 15000);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -2, stdout: out, stderr: e.message }); });
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code: code == null ? -3 : code, stdout: out, stderr: err }); });
  });
}

function escApple(s) {
  return '"' + String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n') + '"';
}

function escMailList(s) {
  return String(s == null ? '' : '').split(/[,，;；\s]+/).map((x) => x.trim()).filter(Boolean);
}

function mailtoUrl({ to, cc, subject, body }) {
  const params = [];
  if (cc) params.push('cc=' + encodeURIComponent(cc));
  if (subject) params.push('subject=' + encodeURIComponent(subject));
  if (body) params.push('body=' + encodeURIComponent(body));
  return 'mailto:' + encodeURIComponent(to || '') + (params.length ? '?' + params.join('&') : '');
}

async function openMailto(url) {
  if (IS_MAC) {
    return runFile('open', [url], { timeout: 8000 });
  }
  if (IS_WIN) {
    return runFile('cmd', ['/c', 'start', '', url], { detached: true, timeout: 8000 });
  }
  return runFile('xdg-open', [url], { timeout: 8000 });
}

/** 规整日期为 AppleScript 友好的 `YYYY/MM/DD HH:MM`；无法解析时返回 null。 */
function toApplescriptDate(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw) return null;
  const iso = raw.replace(/^[A-Za-z]+,?\s*/, '');
  const m = iso.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const y = m[1];
  const mo = String(m[2]).padStart(2, '0');
  const d = String(m[3]).padStart(2, '0');
  const hh = m[4] ? String(m[4]).padStart(2, '0') : '09';
  const mm = m[5] || '00';
  return `${y}/${mo}/${d} ${hh}:${mm}`;
}

function addHour(dateStr, hours) {
  const base = new Date(dateStr.replace(/\//g, '-').replace(' ', 'T'));
  if (Number.isNaN(base.getTime())) return null;
  base.setHours(base.getHours() + hours);
  const p = (n) => String(n).padStart(2, '0');
  return `${base.getFullYear()}/${p(base.getMonth() + 1)}/${p(base.getDate())} ${p(base.getHours())}:${p(base.getMinutes())}`;
}

async function composeMail(args) {
  const to = escMailList(args.to || args.recipients || args.toAddress).join(', ');
  const cc = escMailList(args.cc || args.ccAddress).join(', ');
  const subject = String(args.subject || args.title || '');
  const body = String(args.body || args.content || args.text || '');
  if (!to && !subject && !body) return { error: '缺少邮件内容（to / subject / body 至少提供一项）' };

  if (IS_MAC) {
    const toRecipients = escMailList(args.to || args.recipients || args.toAddress)
      .map((addr) => `make new to recipient at end of to recipients with properties {address:${escApple(addr)}}`)
      .join(' ');
    const ccRecipients = escMailList(args.cc || args.ccAddress)
      .map((addr) => `make new cc recipient at end of cc recipients with properties {address:${escApple(addr)}}`)
      .join(' ');
    const script = [
      'tell application "Mail"',
      `set m to make new outgoing message with properties {visible:true, subject:${escApple(subject)}, content:${escApple(body)}}`,
      'tell m',
      toRecipients,
      ccRecipients,
      'end tell',
      'activate',
      'end tell',
    ].join('\n');
    const r = await runFile('osascript', ['-e', script], { timeout: 10000 });
    if (r.code === 0) return { result: `已在 Mail 中新建邮件草稿（收件人：${to || '未填'}，主题：${subject || '未填'}）；未自动发送，请在客户端内确认后发送` };
    // Mail 未安装或未登录时，降级为系统默认邮件客户端
    const fallback = await openMailto(mailtoUrl({ to, cc, subject, body }));
    if (fallback.code === 0) return { result: `已由系统默认邮件客户端打开草稿（收件人：${to || '未填'}）；未自动发送` };
    return { error: '打开邮件草稿失败：' + (r.stderr || fallback.stderr || '未知错误').slice(0, 200) };
  }

  const r = await openMailto(mailtoUrl({ to, cc, subject, body }));
  if (r.code === 0) return { result: `已由系统默认邮件客户端打开草稿（收件人：${to || '未填'}）；未自动发送，请在客户端内确认后发送` };
  return { error: '打开邮件客户端失败：' + (r.stderr || '未知错误').slice(0, 200) };
}

async function createCalendar(args) {
  const title = String(args.title || args.summary || args.name || '').trim();
  const startRaw = String(args.start || args.startTime || args.when || '').trim();
  const endRaw = String(args.end || args.endTime || '').trim();
  const location = String(args.location || args.place || '').trim();
  const notes = String(args.notes || args.description || args.body || '').trim();
  if (!title) return { error: '缺少日程标题（title）' };

  if (IS_MAC) {
    const start = toApplescriptDate(startRaw);
    if (!start) return { error: '开始时间无法解析（建议格式：YYYY-MM-DD HH:MM）：' + startRaw };
    const end = endRaw ? toApplescriptDate(endRaw) : addHour(start, 1);
    const script = [
      'tell application "Calendar"',
      `set ev to make new event at end of calendars with properties {summary:${escApple(title)}, start date:date ${escApple(start)}, end date:date ${escApple(end || start)}`,
      location ? `, location:${escApple(location)}` : '',
      notes ? `, description:${escApple(notes)}` : '',
      '}',
      'end tell',
    ].join('');
    const r = await runFile('osascript', ['-e', script], { timeout: 10000 });
    if (r.code === 0) return { result: `已在「日历」新建日程：${title}（${start}${end ? ' – ' + end : ''}${location ? '，地点：' + location : ''}）` };
    return { error: '新建日历事件失败：' + (r.stderr || '未知错误').slice(0, 200) + '（请确认日历已登录账户）' };
  }

  // Windows / Linux 无统一原生日历创建通道：把摘要写到剪贴板，便于粘贴，再如实说明
  const summary = [
    `日程：${title}`,
    `时间：${startRaw || '未填'}${endRaw ? ' – ' + endRaw : ''}`,
    location ? `地点：${location}` : '',
    notes ? `备注：${notes}` : '',
  ].filter(Boolean).join('\n');
  let clipNote = '';
  if (IS_WIN) {
    const b64 = Buffer.from(summary, 'utf8').toString('base64');
    const script = `Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))`;
    await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 6000 });
    await runFile('cmd', ['/c', 'start', '', 'ms-cx:'], { detached: true, timeout: 6000 });
    clipNote = '已把日程摘要复制到剪贴板并尝试打开日历应用，请在日历内手动新建。';
  } else {
    clipNote = '当前系统未提供原生日历创建通道，日程摘要已整理如下，请在日历应用内手动新建。';
  }
  return { result: `${clipNote}\n${summary}` };
}

module.exports = { composeMail, createCalendar, toApplescriptDate, addHour };
