'use strict';

/**
 * 构建 Astra 工作台桌面端安装包（Electron）
 * 用法：
 *   node scripts/build-desktop.js mac   # macOS .dmg（仅能在 macOS 上构建）
 *   node scripts/build-desktop.js win   # Windows 免安装 zip（可在 macOS / Windows 上构建，无需 Wine）
 *   node scripts/build-desktop.js all   # 两者都构建
 * 产物输出到 dist/ 目录。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { packager } = require('@electron/packager');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const APP_NAME = pkg.productName || 'Astra 工作台';
const VERSION = pkg.version;
const DIST = path.join(ROOT, 'dist');
const MIRROR = process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/';

function run(cmd, args, opts = {}) {
  console.log('  $ ' + cmd + ' ' + args.join(' '));
  return execFileSync(cmd, args, { stdio: 'inherit', ...opts });
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

// 手写递归拷贝（copyFileSync 逐文件落地），绕开 fs.cpSync 在 Windows 打包路径上静默不落地的问题
function copyDirRecursive(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const sp = path.join(srcDir, e.name);
    const dp = path.join(destDir, e.name);
    if (e.isDirectory()) {
      copyDirRecursive(sp, dp);
    } else {
      // 符号链接按跟随链接读取内容复制，避免 Windows 上创建链接失败
      fs.copyFileSync(sp, dp);
    }
  }
}

const IGNORE = [
  /^\/dist($|\/)/,
  /^\/node_modules($|\/)/,
  /^\/test($|\/)/,
  /^\/build($|\/)/,
  /^\/data($|\/)/,
  /^\/scripts($|\/)/,
  /^\/\.github($|\/)/,
  /^\/_release($|\/)/,
  /^\/tmp($|\/)/,
  /^\/.*\.zip$/,
  /^\/package-lock\.json$/,
  /^\/\.DS_Store$/,
  /^\/tmp_/,
  // 根目录零散测试产物（office 文档 / 表格 / 演示），不进入 App 资源；public/electron 内无同名依赖
  /^\/[^/]+\.(pdf|xlsx?|docx?|pptx?|csv)$/i,
];

// 将 node-pty 原生终端模块随包带入（packager 默认忽略 node_modules，需手动同步运行时依赖）。
// 仅拷当前平台所需 prebuild，剔除测试/类型/文档等无关文件。
// 拷贝后做完整性门禁：JS 层（lib/index.js）与当前平台原生二进制必须在包内，缺失直接报错，
// 不再静默出一个终端只能走管道降级的包。
function syncNodePty(appDir) {
  const src = path.join(ROOT, 'node_modules', 'node-pty');
  if (!fs.existsSync(src)) {
    throw new Error('未找到 node_modules/node-pty，终端将回退管道；请先 npm ci（node-pty 为运行时依赖）');
  }
  const dest = path.join(appDir, 'node_modules', 'node-pty');
  rmrf(dest);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const keepTop = ['lib', 'prebuilds', 'package.json'];
  fs.mkdirSync(dest, { recursive: true });

  // 诊断：拷贝前先记录开发目录里 node-pty 的真实结构（CI Windows 排障用）
  const srcTop = fs.readdirSync(src);
  const srcLib = fs.existsSync(path.join(src, 'lib')) ? fs.readdirSync(path.join(src, 'lib')).length : 'MISSING';
  const srcPre = fs.existsSync(path.join(src, 'prebuilds')) ? fs.readdirSync(path.join(src, 'prebuilds')) : 'MISSING';
  console.log('  [node-pty] src top: ' + srcTop.join(','));
  console.log('  [node-pty] src lib files: ' + srcLib + '；prebuilds: ' + (Array.isArray(srcPre) ? srcPre.join(',') : srcPre));

  for (const name of keepTop) {
    const sp = path.join(src, name);
    if (!fs.existsSync(sp)) continue;
    const dp = path.join(dest, name);
    if (fs.statSync(sp).isDirectory()) copyDirRecursive(sp, dp);
    else fs.copyFileSync(sp, dp);
  }

  // Windows 上 post-install 会把 conpty/winpty 二进制落到 build/Release；
  // 若 prebuilds 目录缺失，把 build/Release 一并补入，避免原生模块落空。
  const buildRelease = path.join(src, 'build', 'Release');
  if (fs.existsSync(buildRelease)) {
    const destBuildRelease = path.join(dest, 'build', 'Release');
    copyDirRecursive(buildRelease, destBuildRelease);
    console.log('  [node-pty] 已补入 build/Release 原生二进制');
  }

  const prebuildDir = path.join(dest, 'prebuilds');
  if (fs.existsSync(prebuildDir)) {
    const want = process.platform === 'darwin' ? 'darwin-' : 'win32-';
    for (const dir of fs.readdirSync(prebuildDir)) {
      if (!dir.startsWith(want)) rmrf(path.join(prebuildDir, dir));
    }
  }
  if (process.platform === 'darwin') {
    const archDir = process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
    const helper = path.join(prebuildDir, archDir, 'spawn-helper');
    if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
  }

  // 完整性门禁
  const problems = [];
  if (!fs.existsSync(path.join(dest, 'lib', 'index.js'))) problems.push('缺少 lib/index.js（JS 层）');
  const platPrefix = process.platform === 'darwin' ? 'darwin-' : 'win32-';
  const preDir = fs.existsSync(prebuildDir) ? fs.readdirSync(prebuildDir) : [];
  const platDir = preDir.find((d) => d.startsWith(platPrefix));
  if (!platDir) {
    problems.push(`缺少当前平台 prebuild（${platPrefix}*），现存: ${preDir.join(',') || '空'}`);
  } else {
    const binExt = process.platform === 'win32' ? /\.(node|dll|exe)$/ : /\.node$/;
    const bins = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else bins.push(e.name); } };
    walk(path.join(prebuildDir, platDir));
    if (!bins.some((b) => binExt.test(b))) problems.push(`prebuild ${platDir} 内无原生二进制（.node/.dll/.exe）`);
  }
  if (problems.length) {
    const dump = (d) => { try { return fs.readdirSync(d).join(','); } catch (_) { return 'N/A'; } };
    throw new Error('node-pty 随包校验失败：' + problems.join('；') +
      `\n  src=${src}（lib=${dump(path.join(src, 'lib'))}） dest=${dest}（lib=${dump(path.join(dest, 'lib'))} prebuilds=${dump(prebuildDir)}）`);
  }
  console.log('  ✓ 已随包带入 node-pty 原生终端模块');
}

function buildMacNative() {
  const src = path.join(ROOT, 'electron', 'native', 'mac_window.mm');
  const out = path.join(ROOT, 'electron', 'native', 'mac_window.node');
  if (!fs.existsSync(src)) return;
  const candidates = [
    path.join(path.dirname(process.execPath), '..', 'include', 'node'),
    '/opt/homebrew/include/node',
    '/usr/local/include/node',
    '/usr/include/node',
  ];
  const inc = candidates.find((p) => fs.existsSync(path.join(p, 'node_api.h')));
  if (!inc) {
    console.warn('  ⚠ 未找到 node_api.h，沿用已有 electron/native/mac_window.node');
    return;
  }
  try {
    console.log('▶ 编译 macOS 原生窗口模块（常驻置顶：显示桌面不隐藏）…');
    run('clang++', [
      '-std=c++17', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup',
      '-arch', 'arm64', '-arch', 'x86_64', '-mmacosx-version-min=11.0',
      '-framework', 'Cocoa', '-I' + inc, src, '-o', out,
    ]);
  } catch (err) {
    if (fs.existsSync(out)) console.warn('  ⚠ 原生窗口模块编译失败，沿用已有文件：' + String(err.message || err).slice(0, 160));
    else throw err;
  }
}

async function buildMac() {
  if (process.platform !== 'darwin') {
    throw new Error('macOS 安装包只能在 macOS 上构建');
  }
  const arch = process.env.ASTRA_ARCH || (process.arch === 'arm64' ? 'arm64' : 'x64');
  buildMacNative();
  console.log(`\n▶ 构建 macOS (${arch}) 应用…`);
  rmrf(path.join(DIST, `${APP_NAME}-darwin-${arch}`));
  const paths = await packager({
    dir: ROOT,
    out: DIST,
    overwrite: true,
    platform: 'darwin',
    arch,
    name: APP_NAME,
    appBundleId: 'local.astra.workbench',
    appVersion: VERSION,
    icon: path.join(ROOT, 'build', 'icon.icns'),
    ignore: IGNORE,
    prune: false,
    asar: false,
    osxSign: false,
    extendInfo: {
      NSMicrophoneUsageDescription: 'Astra 工作台需要使用麦克风来听取你的语音指令（Skydive 模式语音输入 / 语音插话）。',
      NSSpeechRecognitionUsageDescription: 'Astra 工作台需要使用系统语音识别把你的语音指令转成文字（Skydive 模式语音输入 / 语音插话）。',
    },
    download: { mirrorOptions: { mirror: MIRROR } },
  });
  const appPath = path.join(paths[0], `${APP_NAME}.app`);
  if (!fs.existsSync(appPath)) throw new Error('未找到打包产物：' + appPath);
  syncNodePty(path.join(appPath, 'Contents', 'Resources', 'app'));

  // P1：优先使用固定本机签名证书（如 Apple Development），这样每次重新打包后 macOS TCC
  // （屏幕录制 / 辅助功能 / 麦克风 / 语音识别）权限不会因 ad-hoc 签名变化而失效；找不到证书时回退 ad-hoc。
  console.log('▶ 本机代码签名…');
  let signIdentity = process.env.ASTRA_SIGN_IDENTITY || '';
  if (!signIdentity) {
    try {
      const out = require('child_process').execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const m = out.match(/"([^"]+)"/);
      if (m) signIdentity = m[1];
    } catch (_) {
      signIdentity = '';
    }
  }
  let signed = false;
  if (signIdentity) {
    // 预检：先用小文件试签，8 秒内没完成说明私钥需要钥匙串密码/界面确认（或证书不可用于非交互构建），
    // 直接跳过，避免构建卡死在 codesign 等待弹窗。
    let usable = false;
    try {
      const probe = path.join(require('os').tmpdir(), `astra-sign-probe-${process.pid}`);
      fs.copyFileSync('/usr/bin/true', probe);
      fs.chmodSync(probe, 0o755);
      run('codesign', ['--force', '--sign', signIdentity, probe], { timeout: 8000, killSignal: 'SIGKILL' });
      usable = true;
      try { fs.unlinkSync(probe); } catch (_) {}
    } catch (err) {
      console.warn(`  ⚠ 签名身份「${signIdentity}」无法在非交互构建中直接使用（需要钥匙串授权或未解锁），回退 ad-hoc`);
      usable = false;
    }
    if (usable) {
      try {
        console.log(`  使用签名身份：${signIdentity}`);
        run('codesign', ['--force', '--deep', '--sign', signIdentity, appPath], { timeout: 150000, killSignal: 'SIGKILL' });
        signed = true;
        console.log('  ✓ 已使用固定证书签名（重装后 TCC 权限可保留）');
      } catch (err) {
        console.warn('  ⚠ 证书签名失败，回退 ad-hoc：' + String(err.message || err).slice(0, 160));
      }
    }
  }
  if (!signed) {
    console.log('  （未配置固定签名证书，使用 ad-hoc 签名；每次重装可能需要在系统设置里重新授权）');
    try {
      run('codesign', ['--force', '--deep', '--sign', '-', appPath]);
    } catch (err) {
      console.warn('  ⚠ 签名失败（不影响本机运行，但分发到其他 Mac 可能被 Gatekeeper 拦截）：' + err.message);
    }
  }

  console.log('▶ 生成 DMG 安装包…');
  const stage = path.join(DIST, 'dmg-stage');
  rmrf(stage);
  fs.mkdirSync(stage, { recursive: true });
  run('cp', ['-R', appPath, stage]);
  try {
    fs.symlinkSync('/Applications', path.join(stage, 'Applications'));
  } catch (_) {
    /* ignore */
  }
  const dmg = path.join(DIST, `Astra-Workbench-${VERSION}-mac-${arch}.dmg`);
  rmrf(dmg);
  run('hdiutil', ['create', '-volname', APP_NAME, '-srcfolder', stage, '-ov', '-format', 'UDZO', dmg]);
  rmrf(stage);
  const mb = (fs.statSync(dmg).size / 1024 / 1024).toFixed(1);
  console.log(`✅ macOS 安装包：${dmg}（${mb} MB）`);
  return dmg;
}

// 编译 Windows 语音识别助手（独立 exe，绕开 PowerShell 受限语言模式）。
// 仅在 Windows 且有 .NET Framework csc.exe 时编译；macOS 上构建 win zip 时跳过（运行时回退 PowerShell）。
function buildWinSttHelper() {
  const src = path.join(ROOT, 'src', 'stt-win.cs');
  const out = path.join(ROOT, 'src', 'astra-stt-win.exe');
  if (!fs.existsSync(src)) return;
  if (process.platform !== 'win32') {
    console.log('  ⚠ 非 Windows 环境，跳过 STT 助手编译（win 包内不含 astra-stt-win.exe，运行时回退 PowerShell）');
    return;
  }
  const cscCandidates = [
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  const csc = cscCandidates.find((p) => fs.existsSync(p));
  if (!csc) {
    console.warn('  ⚠ 未找到 .NET Framework csc.exe，跳过 STT 助手编译');
    return;
  }
  // System.Speech.dll 在 GAC，csc 按简单名不一定能解析；优先用参考 assemblies 完整路径
  const refCandidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Reference Assemblies', 'Microsoft', 'Framework', '.NETFramework', 'v4.8', 'System.Speech.dll'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Reference Assemblies', 'Microsoft', 'Framework', '.NETFramework', 'v4.7.2', 'System.Speech.dll'),
    'System.Speech.dll',
  ];
  const ref = refCandidates.find((p) => p === 'System.Speech.dll' || fs.existsSync(p));
  try {
    console.log('▶ 编译 Windows 语音识别助手（astra-stt-win.exe）…');
    run(csc, ['/nologo', '/target:exe', '/optimize+', '/out:' + out, '/r:' + ref, src]);
    console.log('  ✅ ' + out);
  } catch (err) {
    // 编译失败必须阻断构建：voicefix6~8 曾因属性名笔误（SignalProblem→AudioSignalProblem）
    // 静默失败，连续三个包缺语音助手，受限机器上全部回退 PowerShell。警告没人看，失败要炸出来。
    throw new Error('STT 助手编译失败（win 包不能缺 astra-stt-win.exe）：' + String(err.message || err).slice(0, 400));
  }
}

// 编译 Windows 屏幕助手（截图/鼠标/键盘/剪贴板/窗口），绕开 PowerShell 受限语言模式
function buildWinScreenHelper() {
  const src = path.join(ROOT, 'src', 'win-helper.cs');
  const out = path.join(ROOT, 'src', 'astra-win-helper.exe');
  if (!fs.existsSync(src)) return;
  if (process.platform !== 'win32') {
    console.log('  ⚠ 非 Windows 环境，跳过屏幕助手编译（win 包内不含 astra-win-helper.exe，运行时回退 PowerShell）');
    return;
  }
  const cscCandidates = [
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  const csc = cscCandidates.find((p) => fs.existsSync(p));
  if (!csc) {
    console.warn('  ⚠ 未找到 .NET Framework csc.exe，跳过屏幕助手编译');
    return;
  }
  try {
    console.log('▶ 编译 Windows 屏幕助手（astra-win-helper.exe）…');
    // UIAutomationClient/UIAutomationTypes 位于 Framework 的 WPF 子目录（readtext/tabs 子命令需要）
    const windir = process.env.WINDIR || 'C:\\Windows';
    const fwDir = path.dirname(csc);
    const refs = ['/r:System.Windows.Forms.dll', '/r:System.Drawing.dll'];
    for (const asm of ['UIAutomationClient.dll', 'UIAutomationTypes.dll']) {
      const cand = [
        path.join(fwDir, 'WPF', asm),
        path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'WPF', asm),
        path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'WPF', asm),
      ].find((p) => fs.existsSync(p));
      if (cand) refs.push('/r:' + cand);
      else console.warn('  ⚠ 未找到 ' + asm + '，readtext/tabs 子命令不可用');
    }
    run(csc, ['/nologo', '/target:exe', '/optimize+', '/out:' + out, ...refs, src]);
    console.log('  ✅ ' + out);
  } catch (err) {
    console.warn('  ⚠ 屏幕助手编译失败，win 包将回退 PowerShell：' + String(err.message || err).slice(0, 200));
    try { if (fs.existsSync(out)) fs.unlinkSync(out); } catch (_) {}
  }
}

async function buildWin() {
  buildWinSttHelper();
  buildWinScreenHelper();
  console.log('\n▶ 构建 Windows (x64) 应用…');
  rmrf(path.join(DIST, `${APP_NAME}-win32-x64`));
  const paths = await packager({
    dir: ROOT,
    out: DIST,
    overwrite: true,
    platform: 'win32',
    arch: 'x64',
    name: APP_NAME,
    appVersion: VERSION,
    icon: path.join(ROOT, 'build', 'icon.ico'),
    ignore: IGNORE,
    prune: false,
    asar: false,
    download: { mirrorOptions: { mirror: MIRROR } },
  });
  const outDir = paths[0];
  console.log('  产物目录：' + outDir);
  syncNodePty(path.join(outDir, 'resources', 'app'));
  // 产物完整性门禁：编译助手必须随包（曾因编译静默失败连续三个包缺 exe，受限机器全部回退 PowerShell）
  for (const helper of ['astra-stt-win.exe', 'astra-win-helper.exe']) {
    const src = path.join(ROOT, 'src', helper);
    const packed = path.join(outDir, 'resources', 'app', 'src', helper);
    if (!fs.existsSync(packed)) {
      throw new Error('打包产物缺少编译助手 ' + helper + '（编译步骤应已失败阻断；请检查 electron-builder files 配置）');
    }
    console.log('  ✅ 包内含 ' + helper + '（' + fs.statSync(packed).size + ' 字节）');
    void src;
  }
  fs.writeFileSync(
    path.join(outDir, '使用说明.txt'),
    [
      `Astra 工作台 v${VERSION}（Windows 免安装版）`,
      '',
      '1. 将整个文件夹解压到任意目录（例如 D:\\Astra 工作台），不要直接在压缩包里运行。',
      '2. 双击「Astra 工作台.exe」启动；首次打开 Windows SmartScreen 提示「未知发布者」时，点「更多信息」→「仍要运行」。',
      '3. 右键「Astra 工作台.exe」→ 发送到 → 桌面快捷方式，即可从桌面启动。',
      '4. 应用自带 Chromium 浏览器与本地服务，不需要另外安装 Node.js；对话记录与 API Key 保存在本机用户数据目录。',
      '5. 如需使用 GitHub Copilot，仍按 README 用 start-copilot.bat 启动本地代理（需要 Node.js）；也可直接在设置里使用其他大模型的 API Key。',
      '',
      '若浏览器安全软件拦截，请把本文件夹加入信任白名单。',
    ].join('\r\n'),
    'utf8'
  );
  const zipName = `Astra-Workbench-${VERSION}-win-x64-portable.zip`;
  const zipPath = path.join(DIST, zipName);
  rmrf(zipPath);
  // 用 node 内置能力之外的 zip 命令（macOS/Linux 自带；Windows 10+ 也有 tar 可解压 zip）
  try {
    run('zip', ['-r', '-q', zipPath, path.basename(outDir)], { cwd: DIST });
  } catch (err) {
    // 退回到 PowerShell 压缩（Windows 环境没有 zip 命令时）
    run('powershell', [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${path.join(outDir, '*')}' -DestinationPath '${zipPath}' -Force`,
    ]);
  }
  const mb = (fs.statSync(zipPath).size / 1024 / 1024).toFixed(1);
  console.log(`✅ Windows 便携版：${zipPath}（${mb} MB）`);

  // 如果本机有 NSIS 编译器（macOS: brew install nsis；Windows: 安装 NSIS），顺便生成 .exe 安装向导
  const makensis = findMakensis();
  const setupExe = path.join(DIST, `Astra-Workbench-${VERSION}-win-x64-setup.exe`);
  if (makensis) {
    console.log('▶ 生成 Windows 安装向导（NSIS）…');
    rmrf(setupExe);
    const relOut = '../dist/' + path.basename(setupExe);
    // NSIS 脚本里避免出现中文路径：先把产物目录改名为纯 ASCII 的暂存目录再打包（直接改名，不复制）
    const stageDir = path.join(DIST, 'win-stage');
    rmrf(stageDir);
    fs.renameSync(outDir, stageDir);
    // Windows 版 makensis 的 File 通配路径需要用反斜杠
    const isWin = process.platform === 'win32';
    const stageGlob = isWin ? (stageDir.replace(/\//g, '\\') + '\\*.*') : path.join(stageDir, '*.*');
    try {
      run(makensis, ['-INPUTCHARSET', 'UTF8', `-DAPP_VERSION=${VERSION}`, `-DOUTFILE=${relOut}`, `-DAPPDIR=${stageGlob}`, path.join(ROOT, 'build', 'installer.nsi')], { cwd: path.join(ROOT, 'build') });
    } finally {
      try { fs.renameSync(stageDir, outDir); } catch (_) {}
    }
    if (fs.existsSync(setupExe)) {
      const smb = (fs.statSync(setupExe).size / 1024 / 1024).toFixed(1);
      console.log(`✅ Windows 安装包：${setupExe}（${smb} MB）`);
    }
  } else {
    console.log('   提示：未找到 makensis（NSIS），跳过 .exe 安装向导；可安装 NSIS 后重跑，或直接使用上面的便携 zip。');
  }
  return { zipPath, setupExe: fs.existsSync(setupExe) ? setupExe : null };
}

function findMakensis() {
  if (process.env.MAKENSIS && fs.existsSync(process.env.MAKENSIS)) return process.env.MAKENSIS;
  const candidates = [
    'makensis',
    '/opt/homebrew/bin/makensis',
    '/usr/local/bin/makensis',
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe',
  ];
  for (const c of candidates) {
    if (c === 'makensis') {
      try {
        execFileSync('makensis', ['-VERSION'], { stdio: 'ignore' });
        return c;
      } catch (_) {
        /* try next */
      }
    } else if (fs.existsSync(c)) return c;
  }
  return null;
}

async function main() {
  const target = process.argv[2] || 'all';
  fs.mkdirSync(DIST, { recursive: true });
  const made = [];
  if (target === 'mac' || target === 'all') made.push(await buildMac());
  if (target === 'win' || target === 'all') {
    const winOut = await buildWin();
    made.push(winOut.zipPath, ...(winOut.setupExe ? [winOut.setupExe] : []));
  }
  console.log('\n完成：');
  for (const f of made.flat()) console.log('  - ' + (typeof f === 'string' ? f : f.zipPath));
}

main().catch((err) => {
  console.error('\n构建失败：', err && err.message ? err.message : err);
  process.exit(1);
});