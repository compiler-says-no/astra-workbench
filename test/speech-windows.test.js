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

console.log('\nWindows 语音诊断测试全部通过（' + passed + ' 项）');
