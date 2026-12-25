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

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'speech.js'), 'utf8').replace(/\r\n/g, '\n');
const onboard = fs.readFileSync(path.join(__dirname, '..', 'public', 'onboard.js'), 'utf8').replace(/\r\n/g, '\n');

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
ok(/没有找到可用的桌面语音识别器/.test(src), '无识别器 → 语言包下载提示');
ok(/已安装桌面识别器：/.test(src) && /音频信号问题：/.test(src), '诊断聚合含识别器列表与信号问题');

// 旧实现回归：空文本不能直接短路返回（会把 WinRT 兜底和诊断全部跳过）
ok(!/\$obj = @\{ text = ''; error = '没有听到说话声，请靠近麦克风再试一次。'; engine = 'system\.speech' \}/.test(src), 'system.speech 空文本不再短路返回');
ok(!/ \$result = \$engine\.Recognize\(\[TimeSpan\]/.test(src), '不再用阻塞式 Recognize()（无法采样音量）');

// PS 5.1 兼容：powershell.exe 不支持三目运算符（PS7 语法会整段脚本报错）
ok(!/\$detail\.Count -gt 0 \?/.test(src), 'PS 脚本不含 PS7 三目运算符');

// ---- onboard.js：错误透出 ----
ok(/r && r\.error[\s\S]{0,300}String\(r\.error\)\.replace\(\/\\uFFFD\+\/g, ''\)\.slice\(0, 220\)/.test(onboard), 'runMicTest 透出后端 r.error 并清理乱码符');
ok(/out\.textContent = T\('obNoHeard'\)/.test(onboard), '无 error 时的兜底文案保留');

// ---- 编译助手绕开 PowerShell 受限模式 ----
ok(/function findWinSttHelper/.test(src) && /astra-stt-win\.exe/.test(src), 'win32 优先查找编译版 STT 助手 exe');
ok(/const helper = findWinSttHelper\(\)[\s\S]{0,300}transcribeWindowsHelper/.test(src), 'transcribe win32 分支：有助手用助手，失败回退 PS');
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
ok(/\[Convert\]::ToBase64String\(\[System\.Text\.Encoding\]::UTF8\.GetBytes\(\$s\)\)/.test(src), 'PS 字段级 base64(UTF-8) 输出规避代码页乱码');
ok(/language mode\|ConstrainedLanguage\|not supported in this language/.test(src), '检测 PowerShell 受限语言模式');
ok(/受限语言模式/.test(src) && /astra-stt-win\.exe/.test(src), '受限模式给出可读提示并指向编译助手');

// ---- 防乱码协议：PS 脚本段纯 ASCII，中文提示全部在 Node 生成 ----
const psBlock = (src.match(/const ps = `([\s\S]*?)`;\r?\n  return new Promise/) || [])[1] || '';
ok(psBlock.length > 500, '提取到 Windows PS 语音脚本段');
{
  const nonAscii = [...psBlock].filter((c) => c.charCodeAt(0) > 127);
  ok(nonAscii.length === 0, 'PS 脚本段零非 ASCII 字符（控制台代码页不可能污染输出）');
}
ok(/function Enc\(\[string\]\$s\)/.test(psBlock) && /t = \(Enc \$resultText\)/.test(psBlock) && /clm = \$clm/.test(psBlock), 'PS 输出协议 ver2：字符串字段 base64、clm 标志');
ok(/function parseWinStatus/.test(src) && /function b64Field/.test(src), 'Node 侧解析 ver2 状态输出并还原 base64 字段');
ok(/function composeWindowsSpeechError/.test(src), '中文提示由 Node composeWindowsSpeechError 生成');
ok(/未找到 ' \+ \(hi\.path \|\| 'astra-stt-win\.exe'\)/.test(src) && /加入白名单/.test(src), '受限模式错误带 helper 缺失/被拦截的具体诊断');
ok(/function decodeProcChunks/.test(src) && /TextDecoder\('gbk'\)/.test(src), '子进程输出 GBK 兜底解码（PS 错误流不再变 U+FFFD）');
ok(/const sanitizeMojibake = /.test(src) && /String\(r\.error\)\.replace\(\/\\uFFFD\+\/g, ''\)/.test(onboard), '显示侧清理乱码替换符（speech.js + onboard.js 双保险）');
ok(/const hr = await transcribeWindowsHelper[\s\S]{0,200}helperInfo\.error[\s\S]{0,200}await transcribeWindows\(/.test(src), 'helper 失败仍回退 PS，最终错误合并双方诊断');

// ---- parseWinStatus / composeWindowsSpeechError 单元测试 ----
const speech = require('../src/speech');
const enc = (s) => Buffer.from(s, 'utf8').toString('base64');
const st = speech.parseWinStatus(JSON.stringify({ ver: 2, t: enc('你好世界'), eng: 'system.speech(zh-CN)', lv: 35, inst: enc('zh-CN,en-US'), sp: enc('Noise'), se: enc('Add-Type 被拒'), we: enc('language mode'), clm: 1 }));
ok(st && st.t === '你好世界' && st.lv === 35 && st.inst === 'zh-CN,en-US' && st.clm === true, 'parseWinStatus 还原 base64 字段与 clm 标志');
const st2 = speech.parseWinStatus('noise\n{"ver":2,"t":"","eng":"","lv":-1,"inst":"","sp":"","se":"","we":"","clm":0}');
ok(st2 && st2.lv === -1 && st2.t === '' && st2.clm === false, 'parseWinStatus 解析无文本/无识别器状态');
ok(speech.parseWinStatus('not json at all') === null, 'parseWinStatus 噪声返回 null');
const msgClm = speech.composeWindowsSpeechError({ lv: -1, clm: true }, { missing: true, path: 'C:\\app\\src\\astra-stt-win.exe', error: '' });
ok(/受限语言模式/.test(msgClm) && /astra-stt-win\.exe/.test(msgClm) && /重新解压/.test(msgClm), '受限模式 + helper 缺失 → 提示重新解压');
const msgClm2 = speech.composeWindowsSpeechError({ lv: -1, clm: true, se: 'Add-Type forbidden' }, { missing: false, path: '', error: '无法启动语音识别助手：spawn EACCES' });
ok(/本次调用失败/.test(msgClm2) && /EACCES/.test(msgClm2) && /白名单/.test(msgClm2), '受限模式 + helper 被拦 → 提示 IT 白名单并带失败原因');
const msgMic = speech.composeWindowsSpeechError({ lv: 0, clm: false, inst: 'zh-CN' }, null);
ok(/麦克风没有声音信号/.test(msgMic) && /声音设置/.test(msgMic) && !/[\uFFFD]/.test(msgMic), '无信号提示含声音设置指引且无乱码符');
const msgHeard = speech.composeWindowsSpeechError({ lv: 45, clm: false, eng: 'system.speech(zh-CN)', inst: 'zh-CN' }, null);
ok(/音量 45\/100/.test(msgHeard) && /已尝试引擎/.test(msgHeard), '有声音无文本提示带音量与引擎信息');
const msgNolang = speech.composeWindowsSpeechError({ lv: -1, clm: false }, null);
ok(/语言识别语言包|语音识别语言包/.test(msgNolang) && /未安装任何桌面语音识别器/.test(msgNolang), '无识别器提示语言包路径');
// GBK 兜底解码：UTF-8 读出替换符时换 GBK 重解（“你好”的 GBK 字节 C4E3 BAC3）
const gbkBuf = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
ok(speech.decodeProcChunks([gbkBuf]) === '你好', 'decodeProcChunks GBK 兜底解码中文');
ok(speech.decodeProcChunks([Buffer.from('你好', 'utf8')]) === '你好', 'decodeProcChunks UTF-8 直通');
ok(speech.sanitizeMojibake('a\uFFFD\uFFFDb') === 'ab', 'sanitizeMojibake 清理替换符');

// ---- parseWinOutput 单元测试 ----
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
