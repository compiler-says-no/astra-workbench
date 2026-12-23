'use strict';

/**
 * 语音转文字（Skydive 二期）：macOS 使用系统 Speech framework 的本地小工具，零外部 API 配置。
 * 首次调用时会把 src/stt-mac.swift 编译到 data/bin/astra-stt。
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const screen = require('./screen');
const voice = require('./voice');

function pickResultLine(out) {
  const lines = String(out || '').trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const j = JSON.parse(lines[i]);
      if (j && (typeof j.text === 'string' || j.error)) return j;
    } catch (_) {
      /* ignore partial / noise */
    }
  }
  return null;
}

// 编译版 Windows STT 助手（独立 exe，绕开 PowerShell 受限语言模式）。随 win 包发布在 src/ 下。
function findWinSttHelper() {
  const candidates = [process.env.ASTRA_STT_WIN_BIN, path.join(__dirname, 'astra-stt-win.exe')].filter(Boolean);
  return candidates.find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } }) || null;
}

function transcribeWindowsHelper(bin, opts = {}) {
  const locale = typeof opts.locale === 'string' && /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(opts.locale) ? opts.locale : 'zh-CN';
  const seconds = Math.min(Math.max(Number(opts.seconds) || 8, 2), 30);
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let child;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    try {
      child = spawn(bin, [String(seconds), locale], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      return finish({ error: '无法启动语音识别助手：' + (e && e.message ? e.message : String(e)) });
    }
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} finish({ error: 'Windows 语音识别超时' }); }, (seconds + 25) * 1000);
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.on('error', (e) => finish({ error: '无法启动语音识别助手：' + (e && e.message ? e.message : String(e)) }));
    child.on('close', () => {
      const j = pickResultLine(out);
      if (j) {
        if (j.error) return finish({ error: String(j.error) });
        return finish({ text: String(j.text || '').trim() });
      }
      const detail = String(err || out || '').trim().slice(0, 200);
      finish({ error: 'Windows 语音识别助手没有返回结果' + (detail ? '：' + detail : '') });
    });
  });
}

function transcribeWindows(opts = {}) {
  const locale = typeof opts.locale === 'string' && /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(opts.locale) ? opts.locale : 'zh-CN';
  const timeoutSec = Math.min(Math.max(Number(opts.seconds) || 8, 2), 30);
  // Windows 语音识别按以下顺序尝试：
  // 1) System.Speech 桌面识别器（先枚举已安装语言，避免中文系统没装 zh-CN 桌面识别器时直接报错）
  //    异步识别并采样 AudioLevel / AudioSignalProblem：区分「麦克风无信号」和「有声音但识别不出」
  // 2) WinRT SpeechRecognizer（Windows 10/11 自带，支持从系统语言设置下载的语音识别语言包）
  //    前一个引擎没有识别出文本时继续尝试下一个，不再短路；两个都失败时聚合诊断信息。
  // 所有输出统一为 UTF-8，避免中文错误提示/识别结果乱码。
  const ps = `
$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  $OutputEncoding = [Console]::OutputEncoding
} catch {}
$locale = '${locale}'
$timeoutSec = ${timeoutSec}
$installed = @()
$sysErr = ''
$winrtErr = ''
$obj = $null
$maxAudioLevel = -1
$signalProblems = @()
$usedEngine = ''
# ---- 1) System.Speech 桌面识别器（异步 + 音量采样） ----
try {
  Add-Type -AssemblyName System.Speech
  $installed = @([System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() | ForEach-Object { $_.Culture.Name })
} catch { $sysErr = $_.Exception.Message }
$desktop = $installed | Where-Object { $_ -ieq $locale } | Select-Object -First 1
if (-not $desktop) {
  $langPrefix = $locale.Split('-')[0]
  $desktop = $installed | Where-Object { $_.Split('-')[0] -ieq $langPrefix } | Select-Object -First 1
}
if ($desktop) {
  try {
    $culture = [System.Globalization.CultureInfo]::new($desktop)
    $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($culture)
    $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
    $engine.SetInputToDefaultAudioDevice()
    $maxAudioLevel = 0
    $engine.add_AudioLevelUpdated({ param($s, $e) if ($e.AudioLevel -gt $script:maxAudioLevel) { $script:maxAudioLevel = $e.AudioLevel } })
    $engine.add_AudioSignalProblemOccurred({ param($s, $e) $script:signalProblems += [string]$e.AudioSignalProblem })
    $done = $false
    $resultText = ''
    $engine.add_RecognizeCompleted({ param($s, $e) $script:done = $true; if ($e.Result -and $e.Result.Text) { $script:resultText = $e.Result.Text } })
    $engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Single)
    $deadline = (Get-Date).AddSeconds($timeoutSec)
    while (-not $done -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
    try { $engine.RecognizeAsyncCancel() } catch {}
    try { $engine.Dispose() } catch {}
    if ($resultText) {
      $obj = @{ text = $resultText; error = ''; engine = 'system.speech' }
    } else {
      $usedEngine = 'system.speech(' + $desktop + ')'
    }
  } catch { $sysErr = $_.Exception.Message }
}
# ---- 2) WinRT SpeechRecognizer 兜底（前一个引擎没出文本时才尝试） ----
if (-not $obj) {
  try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
    $null = [Windows.Media.SpeechRecognition.SpeechRecognizer, Windows.Media.SpeechRecognition, ContentType = WindowsRuntime]
    $null = [Windows.Media.SpeechRecognition.SpeechRecognitionTopicConstraint, Windows.Media.SpeechRecognition, ContentType = WindowsRuntime]
    $null = [Windows.Media.SpeechRecognition.SpeechRecognitionScenario, Windows.Media.SpeechRecognition, ContentType = WindowsRuntime]
    $null = [Windows.Media.SpeechRecognition.SpeechRecognitionResult, Windows.Media.SpeechRecognition, ContentType = WindowsRuntime]
    $null = [Windows.Media.SpeechRecognition.SpeechRecognitionCompilationResult, Windows.Media.SpeechRecognition, ContentType = WindowsRuntime]
    $null = [Windows.Media.SpeechRecognition.SpeechRecognitionResultStatus, Windows.Media.SpeechRecognition, ContentType = WindowsRuntime]
    $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
    function Await($op, $type) {
      $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
      $t.Wait(-1) | Out-Null
      $t.Result
    }
    $winLang = [Windows.Globalization.Language]::new($locale)
    $rec = [Windows.Media.SpeechRecognition.SpeechRecognizer]::new($winLang)
    $constraint = [Windows.Media.SpeechRecognition.SpeechRecognitionTopicConstraint]::new([Windows.Media.SpeechRecognition.SpeechRecognitionScenario]::Dictation, 'dictation')
    $rec.Constraints.Add($constraint)
    $comp = Await ($rec.CompileConstraintsAsync()) ([Windows.Media.SpeechRecognition.SpeechRecognitionCompilationResult])
    if ($comp.Status -ne [Windows.Media.SpeechRecognition.SpeechRecognitionResultStatus]::Success) {
      throw ('语音识别语言包不可用：' + $comp.Status)
    }
    $task = $asTask.MakeGenericMethod([Windows.Media.SpeechRecognition.SpeechRecognitionResult]).Invoke($null, @($rec.RecognizeAsync()))
    if ($task.Wait([int]($timeoutSec * 1000))) {
      $res = $task.Result
      if ($res -and $res.Text) {
        $obj = @{ text = $res.Text; error = ''; engine = 'winrt' }
      } else {
        $usedEngine = 'winrt'
      }
    } else {
      $usedEngine = 'winrt'
    }
  } catch { $winrtErr = $_.Exception.Message }
}
if (-not $obj) {
  # 受限语言模式（企业 AppLocker/WDAC 策略）：Add-Type 被禁，两个引擎都加载不了
  $clm = ($sysErr + ' ' + $winrtErr) -match 'language mode|ConstrainedLanguage|not supported in this language'
  if ($clm) {
    $hint = '此电脑的 PowerShell 处于受限语言模式（Constrained Language Mode，多由企业 AppLocker/WDAC 安全策略启用），系统语音识别引擎被禁止加载。请改用随包附带的语音识别助手（astra-stt-win.exe），或联系 IT 调整策略。'
  } elseif ($maxAudioLevel -lt 0) {
    $hint = '没有找到可用的 ' + $locale + ' 桌面语音识别器，请到「设置 → 时间和语言 → 语言和区域 → 中文(中华人民共和国) → 语言选项 → 语音识别」下载语音识别语言包，并在「设置 → 隐私和安全性 → 语音」开启语音识别后重试。'
  } elseif ($maxAudioLevel -eq 0) {
    $hint = '麦克风没有声音信号：请确认默认录音设备是你要用的麦克风，并到「设置 → 隐私和安全性 → 麦克风」打开「麦克风访问」和「允许桌面应用访问麦克风」后重试。'
  } else {
    $hint = '已听到麦克风声音（音量 ' + $maxAudioLevel + '/100）但没能识别出文字：请靠近麦克风、放慢语速再说一次；若始终失败，请到「设置 → 时间和语言 → 语言和区域」确认已安装中文语音识别语言包。'
  }
  $detail = @()
  if ($usedEngine) { $detail += ('已尝试引擎：' + $usedEngine) }
  if ($installed.Count -gt 0) { $detail += ('已安装桌面识别器：' + ($installed -join ', ')) } else { $detail += '未安装任何桌面语音识别器' }
  if ($signalProblems.Count -gt 0) { $detail += ('音频信号问题：' + (($signalProblems | Select-Object -Unique) -join ', ')) }
  if ($sysErr) { $detail += ('System.Speech：' + $sysErr) }
  if ($winrtErr) { $detail += ('WinRT：' + $winrtErr) }
  $msg = 'Windows 语音识别没有听到内容。' + $hint
  if ($detail.Count -gt 0) { $msg = $msg + '（' + ($detail -join '；') + '）' }
  $obj = @{ text = ''; error = $msg; engine = '' }
}
# 输出 base64(UTF-8 JSON)：彻底规避控制台代码页（GBK/OEM）导致的中文乱码；失败时回退原始 JSON
$json = ($obj | ConvertTo-Json -Compress)
try {
  Write-Output ([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json)))
} catch {
  Write-Output $json
}
`;
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let child;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    try {
      // 用 -EncodedCommand（UTF-16LE Base64）避免中文脚本经命令行代码页传参时乱码；脚本约 5KB，远小于 32KB 限制
      const encoded = Buffer.from(ps, 'utf16le').toString('base64');
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      return finish({ error: 'Windows 语音识别不可用：' + e.message });
    }
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} finish({ error: 'Windows 语音识别超时' }); }, (timeoutSec + 25) * 1000);
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.on('error', (e) => finish({ error: 'Windows 语音识别不可用：' + e.message }));
    child.on('close', () => {
      const j = parseWinOutput(out);
      if (j) {
        if (j.error) return finish({ error: String(j.error) });
        return finish({ text: String(j.text || '').trim() });
      }
      const detail = String(err || out || '').trim().slice(0, 300);
      finish({ error: 'Windows 语音识别没有返回结果（可能缺少语音识别语言包）' + (detail ? '：' + detail : '') });
    });
  });
}

// Windows PS 输出解析：优先 base64(UTF-8 JSON)（规避控制台代码页乱码），回退原始 JSON 行
function parseWinOutput(out) {
  const lines = String(out || '').trim().split(/\r?\n/).filter(Boolean);
  const last = lines[lines.length - 1] || '';
  if (last && last[0] !== '{' && /^[A-Za-z0-9+/=]+$/.test(last)) {
    try {
      const j = JSON.parse(Buffer.from(last, 'base64').toString('utf8'));
      if (j && typeof j === 'object' && ('error' in j || 'text' in j)) return j;
    } catch (_) { /* 不是 base64 JSON，回退 */ }
  }
  return parseJsonLine(out);
}

function parseJsonLine(out) {
  const lines = String(out || '').trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const j = JSON.parse(lines[i]);
      if (j && typeof j === 'object' && ('error' in j || 'ok' in j || 'text' in j)) return j;
    } catch (_) {
      /* ignore */
    }
  }
  return null;
}

function cleanWhisperText(text) {
  let t = String(text || '').replace(/\u0000/g, '').trim();
  // 去掉 whisper 在静音时输出的 [BLANK_AUDIO] / (音乐) 之类标记
  if (/^\[[^\]]*\]$/.test(t)) return '';
  t = t.replace(/\[(BLANK_AUDIO|MUSIC|音乐|掌声|笑声|SILENCE)\]/gi, '').trim();
  return t;
}

// Whisper：对已存在的 16kHz 单声道 WAV 文件做识别（不录音）；opts.segments 时顺带解析带时间戳片段
async function whisperRecognizeFile(wav, opts = {}) {
  const locale = typeof opts.locale === 'string' && /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(opts.locale) ? opts.locale : 'zh-CN';
  const modelId = voice.MODELS.some((m) => m.id === opts.whisperModel) ? opts.whisperModel : voice.getSettings().whisperModel;
  if (process.platform !== 'darwin') {
    return { error: 'Whisper 引擎目前仅支持 macOS；请在语音设置里切回「系统本机识别」。' };
  }
  const bin = voice.findWhisperBin();
  if (!bin) {
    return { error: '没有检测到 Whisper 引擎（whisper-cli）。请在终端执行 brew install whisper.cpp，或在语音设置里点「安装 whisper 引擎」。' };
  }
  const modelPath = voice.modelPath(modelId);
  if (!modelPath || !voice.modelInstalled(modelId)) {
    const m = voice.MODELS.find((x) => x.id === modelId);
    return { error: 'Whisper 模型还没下载：请到「模型与设置 → 语音」或首次向导的语音页下载「' + (m ? m.name : modelId) + '」。' };
  }
  const prefix = wav.replace(/\.wav$/i, '');
  const txtFile = prefix + '.txt';
  const jsonFile = prefix + '.json';
  const lang = locale.toLowerCase().startsWith('zh') ? 'zh' : locale.split('-')[0].toLowerCase();
  const threads = Math.max(2, Math.min(os.cpus().length || 4, 8));
  const args = ['-m', modelPath, '-f', wav, '-l', lang, '-nt', '-np', '-otxt', '-of', prefix, '-t', String(threads)];
  if (opts.segments) args.push('-oj');
  if (lang === 'zh') {
    const mixPrompt = opts.mixed
      ? '以下是中英文混合的普通话语音（包含英文产品名、技术术语和快捷键，如 GitHub、Windows、AI、Cmd、Shift），请保留英文原文，用简体中文和标点符号输出。'
      : '以下是普通话的句子，请用简体中文和标点符号输出。';
    args.push('--prompt', mixPrompt);
  }
  const result = await new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return finish({ error: '无法启动 Whisper：' + (e && e.message ? e.message : String(e)) });
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      finish({ error: 'Whisper 识别超时，请重试。' });
    }, 180000);
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.on('error', (e) => finish({ error: '无法启动 Whisper：' + (e && e.message ? e.message : String(e)) }));
    child.on('close', (code) => {
      let text = '';
      try { if (fs.existsSync(txtFile)) text = fs.readFileSync(txtFile, 'utf8'); } catch (_) {}
      if (!text) text = out;
      text = cleanWhisperText(text);
      let segments = [];
      if (opts.segments) {
        try {
          if (fs.existsSync(jsonFile)) {
            const j = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
            segments = (j.segments || []).map((s) => {
              const off = s.offsets || {};
              const from = Number(off.from_ms != null ? off.from_ms : off.from) || 0;
              const to = Number(off.to_ms != null ? off.to_ms : off.to) || 0;
              return { t_ms: from > 1000 ? from : Math.round(from * 1000), t_end_ms: to > 1000 ? to : Math.round(to * 1000), text: cleanWhisperText(s.text || '') };
            }).filter((x) => x.text);
          }
        } catch (_) { segments = []; }
      }
      if (text) return finish({ text, segments });
      if (code !== 0) return finish({ error: 'Whisper 识别失败：' + String(err || out || '退出码 ' + code).trim().slice(-200) });
      finish({ text: '', segments: [], error: '没有听到说话声，请靠近麦克风再试一次。' });
    });
  });
  return result;
}

// 对已有音频文件转写（录制闭环口播证据用；不录音、不假设文件来源）
async function transcribeWavFile(wavPath, opts = {}) {
  if (!wavPath || !fs.existsSync(wavPath)) return { error: '音频文件不存在：' + wavPath };
  return await whisperRecognizeFile(wavPath, opts);
}

// Whisper 引擎（macOS）：astra-rec 录 16kHz 单声道 WAV → whisper-cli 识别
async function transcribeWhisper(opts = {}) {
  const seconds = Math.min(Math.max(Number(opts.seconds) || 8, 2), 30);
  const locale = typeof opts.locale === 'string' && /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(opts.locale) ? opts.locale : 'zh-CN';
  const modelId = voice.MODELS.some((m) => m.id === opts.whisperModel) ? opts.whisperModel : voice.getSettings().whisperModel;
  if (process.platform !== 'darwin') {
    return { error: 'Whisper 引擎目前仅支持 macOS；请在语音设置里切回「系统本机识别」。' };
  }
  const rec = screen.compileSwiftOnce('stt-rec-mac.swift', 'astra-rec');
  if (rec.error) return { error: '录音工具不可用：' + rec.error };

  const wav = path.join(os.tmpdir(), `astra-whisper-${process.pid}-${Date.now()}.wav`);
  const prefix = wav.replace(/\.wav$/i, '');
  const txtFile = prefix + '.txt';
  const cleanup = () => {
    for (const f of [wav, txtFile, prefix + '.json']) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {}
    }
  };

  // 1) 录音（测试用：ASTRA_STT_TEST_WAV 指定现成 wav 时跳过麦克风录音）
  const recResult = process.env.ASTRA_STT_TEST_WAV
    ? await new Promise((resolve) => {
        try {
          fs.copyFileSync(process.env.ASTRA_STT_TEST_WAV, wav);
          resolve({ ok: true });
        } catch (e) {
          resolve({ error: '测试音频读取失败：' + (e && e.message) });
        }
      })
    : await new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    let child;
    try {
      child = spawn(rec.bin, [String(seconds), wav], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return finish({ error: '无法启动录音：' + (e && e.message ? e.message : String(e)) });
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      finish({ error: '录音超时，请重试。' });
    }, (seconds + 20) * 1000);
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.on('error', (e) => finish({ error: '无法启动录音：' + (e && e.message ? e.message : String(e)) }));
    child.on('close', (code, signal) => {
      const j = parseJsonLine(out);
      if (j && j.error) return finish({ error: String(j.error) });
      if (j && j.ok) return finish({ ok: true });
      const sig = signal === 'SIGTRAP' || signal === 'SIGABRT' || code === 133 || code === 134 || out.includes('Trace/BPT trap') || err.includes('Trace/BPT trap');
      const detail = String(err || out || (signal ? '进程被系统终止（' + signal + '）' : '没有输出')).trim().slice(0, 200);
      finish({ error: '录音失败：' + detail + (sig ? '（可能是麦克风权限未授予，或录音工具异常退出）' : '') });
    });
  });
  if (recResult.error) {
    cleanup();
    return { error: recResult.error };
  }

  // 2) 交给文件识别器（whisper-cli）
  const result = await whisperRecognizeFile(wav, { ...opts, locale, whisperModel: modelId });
  cleanup();
  return result;
}

async function transcribe(opts = {}) {
  const seconds = Math.min(Math.max(Number(opts.seconds) || 8, 2), 30);
  const locale = typeof opts.locale === 'string' && /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(opts.locale) ? opts.locale : 'zh-CN';
  if (opts.engine === 'whisper' && process.platform === 'darwin') return await transcribeWhisper({ seconds, locale, whisperModel: opts.whisperModel });

  if (process.platform === 'win32') {
    const helper = findWinSttHelper();
    if (helper) return await transcribeWindowsHelper(helper, { seconds, locale });
    return await transcribeWindows({ seconds, locale });
  }
  if (process.platform !== 'darwin') {
    return { error: '内置语音输入目前只支持 macOS 和 Windows；Linux 可以先在输入框打字。' };
  }

  const c = screen.compileSwiftOnce('stt-mac.swift', 'astra-stt');
  if (c.error) return { error: '语音识别不可用：' + c.error };

  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      resolve(r);
    };
    let child;
    try {
      child = spawn(c.bin, [String(seconds), locale], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return finish({ error: '无法启动语音识别：' + (err && err.message ? err.message : String(err)) });
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (_) {
        /* ignore */
      }
      finish({ error: '语音识别超时，请重试。' });
    }, (seconds + 40) * 1000);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      finish({ error: '无法启动语音识别：' + (e && e.message ? e.message : String(e)) });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const j = pickResultLine(out);
      if (j) {
        if (j.error) return finish({ error: String(j.error) });
        return finish({ text: String(j.text || '').trim() });
      }
      finish({ error: '语音识别失败：' + String(err || out || '没有输出').trim().slice(0, 200) });
    });
  });
}

// P0：流式识别（macOS 逐行读取 partial；其他平台或非 macOS 退化为一次性识别）
async function transcribeStream(opts = {}) {
  const onPartial = typeof opts.onPartial === 'function' ? opts.onPartial : () => {};
  if (opts.engine === 'whisper' && process.platform === 'darwin') {
    const r = await transcribeWhisper(opts);
    if (!r.error && r.text) {
      try { onPartial(r.text); } catch (_) {}
    }
    return r;
  }
  if (process.platform !== 'darwin') {
    const r = await transcribe(opts);
    if (!r.error && r.text) onPartial(r.text);
    return r;
  }
  const seconds = Math.min(Math.max(Number(opts.seconds) || 8, 2), 30);
  const locale = typeof opts.locale === 'string' && /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(opts.locale) ? opts.locale : 'zh-CN';
  const c = screen.compileSwiftOnce('stt-mac.swift', 'astra-stt');
  if (c.error) return { error: '语音识别不可用：' + c.error };
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (done) return; done = true; resolve(r); };
    let child;
    try {
      child = spawn(c.bin, [String(seconds), locale], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return finish({ error: '无法启动语音识别：' + (err && err.message ? err.message : String(err)) });
    }
    let buf = '';
    let err = '';
    let lastPartial = '';
    let finalEvent = null;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      finish(lastPartial ? { text: lastPartial } : { error: '语音识别超时，请重试。' });
    }, (seconds + 40) * 1000);
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const j = JSON.parse(line);
          if (typeof j.partial === 'string' && j.partial.trim() && j.partial.trim() !== lastPartial) {
            lastPartial = j.partial.trim();
            try { onPartial(lastPartial); } catch (_) {}
          } else if (typeof j.text === 'string' || typeof j.error === 'string') {
            // 终态行（{"text":...} / {"error":...}）也会被上面的按行循环消费掉，必须在这里保存，否则 close 时只剩空 buf，被误报“没有输出”
            finalEvent = j;
          }
        } catch (_) {}
      }
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => { clearTimeout(timer); finish({ error: '无法启动语音识别：' + (e && e.message ? e.message : String(e)) }); });
    child.on('close', () => {
      clearTimeout(timer);
      const j = finalEvent || pickResultLine(buf);
      if (j) {
        if (j.error) return finish({ error: String(j.error) });
        return finish({ text: String(j.text || lastPartial || '').trim() });
      }
      if (lastPartial) return finish({ text: lastPartial });
      finish({ error: '语音识别失败：' + String(err || buf || '没有输出').trim().slice(0, 200) });
    });
  });
}

module.exports = { transcribe, transcribeStream, transcribeWhisper, transcribeWavFile, parseWinOutput, findWinSttHelper };
// keep path require referenced for older node bundlers
void path;