'use strict';

/**
 * 零依赖 NTLMv2 客户端实现（仅用于 HTTP 代理 407 认证，不做签名/密封）。
 * 参考 MS-NLMP：type1 协商 → type2 挑战 → type3 应答（NTLMv2）。
 * MD4 用纯 JS 实现（OpenSSL 3 默认禁用 md4，crypto.createHash('md4') 不可靠）。
 */

const crypto = require('crypto');

/* ------------------------------ MD4 (RFC 1320) ------------------------------ */

function md4(input) {
  const msg = Buffer.isBuffer(input) ? input : Buffer.from(String(input));
  const origLen = msg.length;
  const padLen = (56 - ((origLen + 1) % 64) + 64) % 64;
  const total = origLen + 1 + padLen + 8;
  const buf = Buffer.alloc(total);
  msg.copy(buf);
  buf[origLen] = 0x80;
  buf.writeBigUInt64LE(BigInt(origLen) * 8n, total - 8);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;
  const F = (x, y, z) => ((x & y) | (~x & z)) >>> 0;
  const G = (x, y, z) => ((x & y) | (x & z) | (y & z)) >>> 0;
  const H = (x, y, z) => (x ^ y ^ z) >>> 0;

  for (let i = 0; i < total; i += 64) {
    const X = [];
    for (let j = 0; j < 16; j++) X.push(buf.readUInt32LE(i + j * 4));
    let a = a0, b = b0, c = c0, d = d0;
    const r1 = (a, b, c, d, k, s) => rotl((a + F(b, c, d) + X[k]) >>> 0, s);
    a = r1(a, b, c, d, 0, 3); d = r1(d, a, b, c, 1, 7); c = r1(c, d, a, b, 2, 11); b = r1(b, c, d, a, 3, 19);
    a = r1(a, b, c, d, 4, 3); d = r1(d, a, b, c, 5, 7); c = r1(c, d, a, b, 6, 11); b = r1(b, c, d, a, 7, 19);
    a = r1(a, b, c, d, 8, 3); d = r1(d, a, b, c, 9, 7); c = r1(c, d, a, b, 10, 11); b = r1(b, c, d, a, 11, 19);
    a = r1(a, b, c, d, 12, 3); d = r1(d, a, b, c, 13, 7); c = r1(c, d, a, b, 14, 11); b = r1(b, c, d, a, 15, 19);
    const r2 = (a, b, c, d, k, s) => rotl((a + G(b, c, d) + X[k] + 0x5a827999) >>> 0, s);
    a = r2(a, b, c, d, 0, 3); d = r2(d, a, b, c, 4, 5); c = r2(c, d, a, b, 8, 9); b = r2(b, c, d, a, 12, 13);
    a = r2(a, b, c, d, 1, 3); d = r2(d, a, b, c, 5, 5); c = r2(c, d, a, b, 9, 9); b = r2(b, c, d, a, 13, 13);
    a = r2(a, b, c, d, 2, 3); d = r2(d, a, b, c, 6, 5); c = r2(c, d, a, b, 10, 9); b = r2(b, c, d, a, 14, 13);
    a = r2(a, b, c, d, 3, 3); d = r2(d, a, b, c, 7, 5); c = r2(c, d, a, b, 11, 9); b = r2(b, c, d, a, 15, 13);
    const r3 = (a, b, c, d, k, s) => rotl((a + H(b, c, d) + X[k] + 0x6ed9eba1) >>> 0, s);
    a = r3(a, b, c, d, 0, 3); d = r3(d, a, b, c, 8, 9); c = r3(c, d, a, b, 4, 11); b = r3(b, c, d, a, 12, 15);
    a = r3(a, b, c, d, 2, 3); d = r3(d, a, b, c, 10, 9); c = r3(c, d, a, b, 6, 11); b = r3(b, c, d, a, 14, 15);
    a = r3(a, b, c, d, 1, 3); d = r3(d, a, b, c, 9, 9); c = r3(c, d, a, b, 5, 11); b = r3(b, c, d, a, 13, 15);
    a = r3(a, b, c, d, 3, 3); d = r3(d, a, b, c, 11, 9); c = r3(c, d, a, b, 7, 11); b = r3(b, c, d, a, 15, 15);
    a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
  }
  const out = Buffer.alloc(16);
  out.writeUInt32LE(a0, 0); out.writeUInt32LE(b0, 4); out.writeUInt32LE(c0, 8); out.writeUInt32LE(d0, 12);
  return out;
}

/* ------------------------------ NTLM 基础 ------------------------------ */

const FLAGS = {
  NEGOTIATE_UNICODE: 0x00000001,
  NEGOTIATE_OEM: 0x00000002,
  REQUEST_TARGET: 0x00000004,
  NEGOTIATE_SIGN: 0x00000010,
  NEGOTIATE_SEAL: 0x00000020,
  NEGOTIATE_NTLM: 0x00000200,
  NEGOTIATE_ALWAYS_SIGN: 0x00008000,
  NEGOTIATE_EXTENDED_SESSIONSECURITY: 0x00080000,
  NEGOTIATE_TARGET_INFO: 0x00800000,
  NEGOTIATE_VERSION: 0x02000000,
  NEGOTIATE_128: 0x20000000,
  NEGOTIATE_56: 0x80000000,
};

const DEFAULT_FLAGS =
  FLAGS.NEGOTIATE_UNICODE | FLAGS.REQUEST_TARGET | FLAGS.NEGOTIATE_NTLM |
  FLAGS.NEGOTIATE_EXTENDED_SESSIONSECURITY | FLAGS.NEGOTIATE_TARGET_INFO;

function hmacMd5(key, data) {
  return crypto.createHmac('md5', key).update(data).digest();
}

function utf16(s) {
  return Buffer.from(String(s || ''), 'utf16le');
}

// NTOWFv1：MD4(UTF16LE(password))
function ntowfv1(password) {
  return md4(utf16(password));
}

/**
 * NTLMv2 应答。返回 { ntChallengeResponse, sessionBaseKey }。
 * serverChallenge: Buffer(8)；targetInfo: Buffer（type2 的 AvPairs，可为空）；
 * clientChallenge: Buffer(8)；timestamp: BigInt（Windows FILETIME，100ns 自 1601）。
 */
function ntlmv2Response(opts) {
  const user = String(opts.user || '');
  const domain = String(opts.domain || '');
  const responseKey = hmacMd5(ntowfv1(opts.password || ''), utf16(user.toUpperCase() + domain));
  const clientChallenge = opts.clientChallenge || crypto.randomBytes(8);
  const timestamp = opts.timestamp != null ? opts.timestamp : windowsFiletimeNow();
  const targetInfo = opts.targetInfo && opts.targetInfo.length ? opts.targetInfo : Buffer.alloc(0);

  // temp = Responserversion(1) HiResponserversion(1) Reserved(6) Time(8) ClientChallenge(8) Reserved(4) ServerName(n) Reserved(4)
  const temp = Buffer.alloc(28 + targetInfo.length + 4);
  temp[0] = 1; temp[1] = 1;
  temp.writeBigUInt64LE(BigInt(timestamp), 8);
  clientChallenge.copy(temp, 16);
  targetInfo.copy(temp, 28);
  const ntProofStr = hmacMd5(responseKey, Buffer.concat([opts.serverChallenge, temp]));
  return {
    ntChallengeResponse: Buffer.concat([ntProofStr, temp]),
    sessionBaseKey: hmacMd5(responseKey, ntProofStr),
  };
}

function windowsFiletimeNow() {
  // Unix ms → Windows FILETIME（100ns 间隔，1601-01-01 起）
  return BigInt(Date.now()) * 10000n + 116444736000000000n;
}

/* ------------------------------ 消息构造/解析 ------------------------------ */

function writeFields(buf, pos, len, offset) {
  buf.writeUInt16LE(len, pos);
  buf.writeUInt16LE(len, pos + 2);
  buf.writeUInt32LE(offset, pos + 4);
}

function readFields(buf, pos) {
  return { len: buf.readUInt16LE(pos), offset: buf.readUInt32LE(pos + 4) };
}

// type1：协商消息（域名/工作站留空，Unicode）
function createType1(flags) {
  const buf = Buffer.alloc(32);
  buf.write('NTLMSSP\0', 0, 'binary');
  buf.writeUInt32LE(1, 8);
  buf.writeUInt32LE((flags != null ? flags : DEFAULT_FLAGS) >>> 0, 12);
  writeFields(buf, 16, 0, 32); // DomainNameFields
  writeFields(buf, 24, 0, 32); // WorkstationFields
  return buf;
}

// type2：解析挑战消息
function parseType2(buf) {
  if (!buf || buf.length < 32 || buf.toString('binary', 0, 8) !== 'NTLMSSP\0' || buf.readUInt32LE(8) !== 2) {
    throw new Error('无效的 NTLM type2 消息');
  }
  const flags = buf.readUInt32LE(20);
  const challenge = buf.slice(24, 32);
  let targetInfo = Buffer.alloc(0);
  let targetName = '';
  const tn = readFields(buf, 12);
  if (tn.len > 0 && tn.offset + tn.len <= buf.length) {
    targetName = buf.slice(tn.offset, tn.offset + tn.len).toString(flags & FLAGS.NEGOTIATE_UNICODE ? 'utf16le' : 'latin1');
  }
  if (buf.length >= 48) {
    const ti = readFields(buf, 40);
    if (ti.len > 0 && ti.offset + ti.len <= buf.length) targetInfo = buf.slice(ti.offset, ti.offset + ti.len);
  }
  return { flags, challenge, targetInfo, targetName };
}

// type3：应答消息（NTLMv2，空 LM/会话密钥，不带 MIC/Version）
function createType3(opts) {
  const domain = utf16(opts.domain || '');
  const user = utf16(opts.user || '');
  const workstation = utf16(opts.workstation || '');
  const nt = opts.ntChallengeResponse || Buffer.alloc(0);
  const lm = Buffer.alloc(0);
  const sessionKey = Buffer.alloc(0);
  const flags = (opts.flags != null ? opts.flags : DEFAULT_FLAGS) >>> 0;

  const base = 64; // sig8 + type4 + 6×fields8 + flags4
  let off = base;
  const payloads = [domain, user, workstation, lm, nt, sessionKey];
  const offsets = payloads.map((p) => { const o = off; off += p.length; return o; });
  const buf = Buffer.alloc(off);
  buf.write('NTLMSSP\0', 0, 'binary');
  buf.writeUInt32LE(3, 8);
  writeFields(buf, 12, lm.length, offsets[3]);        // LmChallengeResponse
  writeFields(buf, 20, nt.length, offsets[4]);        // NtChallengeResponse
  writeFields(buf, 28, domain.length, offsets[0]);    // DomainName
  writeFields(buf, 36, user.length, offsets[1]);      // UserName
  writeFields(buf, 44, workstation.length, offsets[2]); // Workstation
  writeFields(buf, 52, sessionKey.length, offsets[5]);  // EncryptedRandomSessionKey
  buf.writeUInt32LE(flags, 60);
  payloads.forEach((p, i) => p.copy(buf, offsets[i]));
  return buf;
}

/**
 * 一步生成 type3：给定 type2 原始字节与凭据。
 * creds: { user, domain, password, workstation? }；可选注入 clientChallenge/timestamp 供测试。
 */
function respondToChallenge(type2Buf, creds, inject) {
  const t2 = parseType2(type2Buf);
  const user = String(creds.user || '');
  const domain = String(creds.domain || '');
  const v2 = ntlmv2Response({
    user, domain,
    password: creds.password || '',
    serverChallenge: t2.challenge,
    targetInfo: t2.targetInfo,
    clientChallenge: inject && inject.clientChallenge,
    timestamp: inject && inject.timestamp,
  });
  return createType3({
    domain, user,
    workstation: (inject && inject.workstation) || creds.workstation || '',
    ntChallengeResponse: v2.ntChallengeResponse,
    flags: DEFAULT_FLAGS,
  });
}

// 从 "DOMAIN\user" 或 "user@domain" 拆分凭据
function splitUser(raw) {
  const s = String(raw || '').trim();
  if (s.includes('\\')) {
    const i = s.indexOf('\\');
    return { domain: s.slice(0, i), user: s.slice(i + 1) };
  }
  if (s.includes('@')) {
    const i = s.indexOf('@');
    return { user: s.slice(0, i), domain: s.slice(i + 1) };
  }
  return { domain: '', user: s };
}

module.exports = {
  md4, ntowfv1, ntlmv2Response, windowsFiletimeNow,
  createType1, parseType2, createType3, respondToChallenge, splitUser,
  FLAGS, DEFAULT_FLAGS,
};