'use strict';
// Windows 语音识别诊断链路（v0.20.1）：
// 1) transcribeWindows 的 PS 脚本：异步识别 + 音量/信号问题采样，空文本不再短路 WinRT 兜底
// 2) 两个引擎都无文本时，按 maxAudioLevel 区分「麦克风无信号」vs「有声音识别不出」并给可操作提示
// 3) 首次向导 runMicTest 把后端 r.error 透出（此前被吞成笼统的"没听到内容"）
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'speech.js'), 'utf8');
const onboard = fs.readFileSync(path.join(__dirname, '..', 'public', 'onboard.js'), 'utf8');

// ---- PS 脚本结构（静态断言：Windows 真机在 CI/用户机上验证） ----
ok(/add_AudioLevelUpdated/.test(src), 'System.Speech 异步识别采样 AudioLevel');
ok(/add_AudioSignalProblemOccurred/.test(src), '采集 AudioSignalProblem（NoSignal 等）');
ok(/add_RecognizeCompleted/.test(src), 'RecognizeCompleted 事件取文本');
ok(/RecognizeAsync\(\[System\.Speech\.Recognition\.RecognizeMode\]::Single\)/.test(src), '异步识别启动（Single 模式）');
ok(/RecognizeAsyncCancel/.test(src), '超时后取消异步识别并释放引擎');
ok(/\$script:maxAudioLevel/.test(src) && /\$script:done/.test(src) && /\$script:resultText/.test(src), '事件处理器用 $script: 作用域写变量（PS5.1 兼容）');
ok(/Windows\.Media\.SpeechRecognition\.SpeechRecognizer/.test(src), 'WinRT SpeechRecognizer 兜底保留');
ok(/麦克风没有声音信号/.test(src), 'maxAudioLevel=0 → 麦克风无信号提示（默认设备/隐私权限）');
ok(/已听到麦克风声音（音量/.test(src), 'maxAudioLevel>0 → 有声音但识别不出的提示');
ok(/没有找到可用的 ' \+ \$locale \+ ' 桌面语音识别器/.test(src), '无识别器 → 语言包下载提示');
ok(/已安装桌面识别器：/.test(src) && /音频信号问题：/.test(src), '诊断聚合含识别器列表与信号问题');

// 旧实现回归：空文本不能直接短路返回（会把 WinRT 兜底和诊断全部跳过）
ok(!/\$obj = @\{ text = ''; error = '没有听到说话声，请靠近麦克风再试一次。'; engine = 'system\.speech' \}/.test(src), 'system.speech 空文本不再短路返回');
ok(!/ \$result = \$engine\.Recognize\(\[TimeSpan\]/.test(src), '不再用阻塞式 Recognize()（无法采样音量）');

// PS 5.1 兼容：powershell.exe 不支持三目运算符（PS7 语法会整段脚本报错）
ok(!/\$detail\.Count -gt 0 \?/.test(src), 'PS 脚本不含 PS7 三目运算符');

// ---- onboard.js：错误透出 ----
ok(/r && r\.error[\s\S]{0,180}String\(r\.error\)\.slice\(0, 220\)/.test(onboard), 'runMicTest 透出后端 r.error（此前被吞）');
ok(/out\.textContent = '没听到内容，再试一次'/.test(onboard), '无 error 时的兜底文案保留');

// ---- 编译助手绕开 PowerShell 受限模式 ----
ok(/function findWinSttHelper/.test(src) && /astra-stt-win\.exe/.test(src), 'win32 优先查找编译版 STT 助手 exe');
ok(/const helper = findWinSttHelper\(\)[\s\S]{0,120}transcribeWindowsHelper/.test(src), 'transcribe win32 分支：有助手用助手，否则回退 PS');
ok(fs.existsSync(path.join(__dirname, '..', 'src', 'stt-win.cs')), 'C# STT 助手源码存在');
const cs = fs.readFileSync(path.join(__dirname, '..', 'src', 'stt-win.cs'), 'utf8');
ok(/SpeechRecognitionEngine/.test(cs) && /RecognizeAsync/.test(cs) && /AudioLevelUpdated/.test(cs), 'C# 助手用 System.Speech 异步识别+音量采样');
ok(/UTF8Encoding/.test(cs), 'C# 助手 UTF-8 输出（无控制台代码页乱码）');
const build = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build-desktop.js'), 'utf8');
ok(/function buildWinSttHelper/.test(build) && /csc\.exe/.test(build) && /System\.Speech\.dll/.test(build), '构建脚本在 Windows 用 csc 编译助手');
ok(/waveInGetNumDevs/.test(cs) && /waveInGetDevCapsW/.test(cs), 'C# 助手枚举录音设备（默认设备/静音诊断）');
ok(/本机录音设备/.test(cs) && /测试麦克风/.test(cs), '无信号错误包含设备清单与「声音设置 → 输入」分步指引');
ok(/AudioSignalProblemOccurred/.test(cs), 'C# 助手采集音频信号问题事件');

// ---- base64 输出 + 受限模式检测 ----
ok(/ToBase64String\(\[System\.Text\.Encoding\]::UTF8\.GetBytes\(\$json\)\)/.test(src), 'PS 输出 base64(UTF-8 JSON) 规避代码页乱码');
ok(/language mode\|ConstrainedLanguage\|not supported in this language/.test(src), '检测 PowerShell 受限语言模式');
ok(/受限语言模式/.test(src) && /astra-stt-win\.exe/.test(src), '受限模式给出可读提示并指向编译助手');

// ---- parseWinOutput 单元测试 ----
const speech = require('../src/speech');
const obj = { text: '打开系统设置', error: '', engine: 'system.speech', maxAudioLevel: 42 };
const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
const parsed = speech.parseWinOutput(b64 + '\n');
ok(parsed && parsed.text === '打开系统设置' && parsed.maxAudioLevel === 42, 'parseWinOutput 解码 base64 UTF-8 JSON（中文不乱码）');
const plain = speech.parseWinOutput('{"text":"你好","error":""}\n');
ok(plain && plain.text === '你好', 'parseWinOutput 回退解析原始 JSON 行');
const errObj = { text: '', error: '麦克风没有声音信号', engine: '' };
const parsedErr = speech.parseWinOutput(Buffer.from(JSON.stringify(errObj), 'utf8').toString('base64'));
ok(parsedErr && parsedErr.error === '麦克风没有声音信号', 'parseWinOutput 解码 base64 错误对象');
ok(speech.parseWinOutput('noise\nnot json') === null, 'parseWinOutput 噪声返回 null');

console.log('\nWindows 语音诊断测试全部通过（' + passed + ' 项）');
