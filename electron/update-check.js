'use strict';

/**
 * 轻量更新检查（方案 B）：拉取 GitHub 最新 Release，比对版本号，
 * 不做后台下载与自动替换；仅把新版本信息返回给渲染层，由 UI 提示并引导到 Release 页/附件直链。
 */

const https = require('https');

const REPO = 'compiler-says-no/astra-workbench';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases/latest`;

function parseVersion(v) {
  return String(v || '')
    .trim()
    .replace(/^v/i, '')
    .split(/[.\-+]/)
    .map((x) => parseInt(x, 10))
    .map((n) => (Number.isNaN(n) ? 0 : n));
}

/** a > b 返回 1，a < b 返回 -1，相等返回 0 */
function compareVersion(a, b) {
  const A = parseVersion(a);
  const B = parseVersion(b);
  for (let i = 0; i < Math.max(A.length, B.length); i++) {
    const x = A[i] || 0;
    const y = B[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

/** 按当前平台/架构从附件里挑最匹配的安装包直链 */
function pickAsset(assets, platform, arch) {
  if (!Array.isArray(assets)) return null;
  const isMac = platform === 'darwin';
  const isWin = platform === 'win32';
  if (isMac) {
    const dmg = assets.find((a) => String(a.name || '').endsWith('.dmg') && String(a.name || '').includes(`mac-${arch}`));
    return dmg ? (dmg.browser_download_url || null) : null;
  }
  if (isWin) {
    const setup = assets.find((a) => String(a.name || '').endsWith('-setup.exe') && String(a.name || '').includes('win-x64'));
    if (setup) return setup.browser_download_url || null;
    const portable = assets.find((a) => String(a.name || '').endsWith('portable.zip'));
    return portable ? (portable.browser_download_url || null) : null;
  }
  return null;
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: { 'User-Agent': 'astra-workbench', Accept: 'application/vnd.github+json' },
        timeout: 8000,
      },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}`));
          try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
        });
      }
    );
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

/**
 * @param {string} currentVersion 本地版本（package.json version）
 * @returns {Promise<{ok:boolean, hasUpdate:boolean, version?:string, notes?:string, url?:string|null, assetUrl?:string|null, prerelease?:boolean, error?:string}>}
 */
async function checkUpdate(currentVersion) {
  let data;
  try {
    data = await getJson(RELEASES_API);
  } catch (e) {
    const error = e && e.message ? e.message : String(e);
    return { ok: false, hasUpdate: false, error };
  }
  const remote = String(data.tag_name || '').trim();
  if (!remote) return { ok: false, hasUpdate: false, error: '未取到版本号' };
  if (data.prerelease) return { ok: true, hasUpdate: false, version: remote };
  if (compareVersion(remote, currentVersion) <= 0) {
    return { ok: true, hasUpdate: false, version: remote };
  }
  return {
    ok: true,
    hasUpdate: true,
    version: remote.replace(/^v/i, ''),
    notes: String(data.body || '').slice(0, 4000),
    url: data.html_url || null,
    assetUrl: pickAsset(data.assets || [], process.platform, process.arch),
    prerelease: Boolean(data.prerelease),
  };
}

module.exports = { checkUpdate, compareVersion, pickAsset };
