'use strict';

/**
 * NTLMv2 零依赖实现测试：
 * - MD4 已知向量（RFC 1320 + MS-NLMP NTOWFv1("Password")）
 * - type1/type2/type3 消息结构与往返
 * - splitUser 域账号拆分
 * 运行：node test/ntlm.test.js
 */

const assert = require('assert');
const ntlm = require('../src/ntlm');

let passed = 0;
function ok(cond, name) {
  assert.ok(cond, name);
  passed++;
  console.log('  ✓ ' + name);
}

// ---- MD4 已知向量 ----
ok(ntlm.md4(Buffer.alloc(0)).toString('hex') === '31d6cfe0d16ae931b73c59d7e0c089c0', 'MD4("") 向量');
ok(ntlm.md4('abc').toString('hex') === 'a448017aaf21d8525fc10ae87aa6729d', 'MD4("abc") 向量');
ok(ntlm.md4('message digest').toString('hex') === 'd9130a8164549fe818874806e1c7014b', 'MD4("message digest") 向量');
ok(ntlm.md4('abcdefghijklmnopqrstuvwxyz').toString('hex') === 'd79e1c308aa5bbcdeea8ed63df412da9', 'MD4(a-z) 向量');
// MS-NLMP 4.2.4.1.1：NTOWFv1("Password") = a4f49c406510bdcab6824ee7c30fd852
ok(ntlm.ntowfv1('Password').toString('hex') === 'a4f49c406510bdcab6824ee7c30fd852', 'NTOWFv1("Password") MS-NLMP 向量');

// ---- type1 ----
const t1 = ntlm.createType1();
ok(t1.toString('binary', 0, 8) === 'NTLMSSP\0', 'type1 签名');
ok(t1.readUInt32LE(8) === 1, 'type1 消息类型=1');
ok((t1.readUInt32LE(12) & ntlm.FLAGS.NEGOTIATE_NTLM) !== 0, 'type1 协商 NTLM');
ok((t1.readUInt32LE(12) & ntlm.FLAGS.NEGOTIATE_UNICODE) !== 0, 'type1 协商 Unicode');

// ---- type2 构造与解析 ----
function makeType2(challenge, targetInfo) {
  const tn = Buffer.from('TestDomain', 'utf16le');
  const ti = targetInfo || Buffer.alloc(0);
  const base = 48;
  const buf = Buffer.alloc(base + tn.length + ti.length);
  buf.write('NTLMSSP\0', 0, 'binary');
  buf.writeUInt32LE(2, 8);
  buf.writeUInt16LE(tn.length, 12); buf.writeUInt16LE(tn.length, 14); buf.writeUInt32LE(base, 16);
  buf.writeUInt32LE(ntlm.DEFAULT_FLAGS, 20);
  challenge.copy(buf, 24);
  buf.writeUInt16LE(ti.length, 40); buf.writeUInt16LE(ti.length, 42); buf.writeUInt32LE(base + tn.length, 44);
  tn.copy(buf, base);
  ti.copy(buf, base + tn.length);
  return buf;
}
const serverChallenge = Buffer.from('0123456789abcdef', 'hex');
const targetInfo = Buffer.from('02000c0044006f006d00610069006e0001000c0053006500720076006500720000000000', 'hex');
const t2buf = makeType2(serverChallenge, targetInfo);
const t2 = ntlm.parseType2(t2buf);
ok(t2.challenge.equals(serverChallenge), 'type2 解析服务器挑战');
ok(t2.targetInfo.equals(targetInfo), 'type2 解析 TargetInfo');
ok(t2.targetName === 'TestDomain', 'type2 解析目标名（Unicode）');
assert.throws(() => ntlm.parseType2(Buffer.alloc(10)), /无效的 NTLM type2/, '非法 type2 抛错');
passed++; console.log('  ✓ 非法 type2 抛错');

// ---- type3 / respondToChallenge ----
const creds = { user: 'User', domain: 'Domain', password: 'Password' };
const inject = { clientChallenge: Buffer.from('aaaaaaaaaaaaaaaa', 'hex'), timestamp: 0n, workstation: 'WS' };
const t3 = ntlm.respondToChallenge(t2buf, creds, inject);
ok(t3.toString('binary', 0, 8) === 'NTLMSSP\0', 'type3 签名');
ok(t3.readUInt32LE(8) === 3, 'type3 消息类型=3');
// 字段解析
function fields(buf, pos) { return { len: buf.readUInt16LE(pos), off: buf.readUInt32LE(pos + 4) }; }
const ntF = fields(t3, 20);
const domF = fields(t3, 28);
const usrF = fields(t3, 36);
ok(ntF.len > 24, 'type3 NTLMv2 应答长度 > 24（含 temp blob）');
ok(t3.slice(domF.off, domF.off + domF.len).toString('utf16le') === 'Domain', 'type3 域名 Unicode');
ok(t3.slice(usrF.off, usrF.off + usrF.len).toString('utf16le') === 'User', 'type3 用户名 Unicode');
// NTProofStr 可被服务端用相同凭据复算（验证算法自洽）
const ntResp = t3.slice(ntF.off, ntF.off + ntF.len);
const ntProof = ntResp.slice(0, 16);
const temp = ntResp.slice(16);
const crypto = require('crypto');
const responseKey = crypto.createHmac('md5', ntlm.ntowfv1('Password')).update(Buffer.from('USER' + 'Domain', 'utf16le')).digest();
const expectProof = crypto.createHmac('md5', responseKey).update(Buffer.concat([serverChallenge, temp])).digest();
ok(ntProof.equals(expectProof), 'NTProofStr = HMAC_MD5(ResponseKey, ServerChallenge‖temp)');
ok(temp.readBigUInt64LE(8) === 0n, 'temp 时间戳注入生效');
ok(temp.slice(16, 24).equals(inject.clientChallenge), 'temp 客户端挑战注入生效');
// 确定性：相同注入产生相同应答
const t3b = ntlm.respondToChallenge(t2buf, creds, inject);
ok(t3.equals(t3b), '相同输入 → 确定性 type3');

// ---- splitUser ----
ok(ntlm.splitUser('CORP\\zhangsan').domain === 'CORP' && ntlm.splitUser('CORP\\zhangsan').user === 'zhangsan', 'splitUser DOMAIN\\user');
ok(ntlm.splitUser('zhangsan@corp.com').user === 'zhangsan' && ntlm.splitUser('zhangsan@corp.com').domain === 'corp.com', 'splitUser user@domain');
ok(ntlm.splitUser('zhangsan').domain === '' && ntlm.splitUser('zhangsan').user === 'zhangsan', 'splitUser 无域');

console.log('\nNTLM 测试全部通过（' + passed + ' 项）');