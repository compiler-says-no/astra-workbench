// Astra 工作台 Windows 语音识别助手（.NET Framework 控制台程序）
// 目的：绕开 PowerShell 受限语言模式（Constrained Language Mode）——企业 AppLocker/WDAC
// 策略下 powershell.exe 的 Add-Type 被禁，System.Speech / WinRT 都无法加载。本程序是独立
// exe，不受 PowerShell 语言模式约束，直接用 System.Speech 桌面识别器做本地中文识别。
//
// 编译（Windows，.NET Framework 4.x 自带 csc）：
//   csc /nologo /target:exe /out:astra-stt-win.exe /r:System.Speech.dll src\stt-win.cs
// 用法：astra-stt-win.exe <秒数> <locale>   例如 astra-stt-win.exe 8 zh-CN
// 输出：单行 UTF-8 JSON  {"text":...,"error":...,"engine":...,"maxAudioLevel":N}
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Speech.Recognition;
using System.Text;
using System.Threading;

internal static class SttWin
{
    private static int _maxLevel;
    private static string _resultText = "";
    private static volatile bool _done;
    private static readonly List<string> _signalProblems = new List<string>();

    // ---- winmm：枚举录音设备（默认设备不对/静音是「无声信号」最常见根因）----
    [DllImport("winmm.dll")] private static extern uint waveInGetNumDevs();
    [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
    private static extern uint waveInGetDevCapsW(uint uDeviceID, ref WAVEINCAPSW pwic, uint cbwic);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WAVEINCAPSW
    {
        public ushort wMid;
        public ushort wPid;
        public uint vDriverVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szPname;
        public uint dwFormats;
        public ushort wChannels;
        public ushort wReserved1;
    }

    private static string[] CaptureDevices()
    {
        var list = new List<string>();
        try
        {
            uint n = waveInGetNumDevs();
            for (uint i = 0; i < n && i < 16; i++)
            {
                var caps = new WAVEINCAPSW();
                if (waveInGetDevCapsW(i, ref caps, (uint)Marshal.SizeOf(typeof(WAVEINCAPSW))) == 0 && !string.IsNullOrEmpty(caps.szPname))
                    list.Add(caps.szPname);
            }
        }
        catch { }
        return list.ToArray();
    }

    private static int Main(string[] args)
    {
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        int seconds = 8;
        string locale = "zh-CN";
        if (args.Length > 0) { int s; if (int.TryParse(args[0], out s)) seconds = s; }
        if (args.Length > 1 && !string.IsNullOrEmpty(args[1])) locale = args[1];
        if (seconds < 2) seconds = 2;
        if (seconds > 30) seconds = 30;

        try
        {
            RecognizerInfo pick = null;
            foreach (RecognizerInfo r in SpeechRecognitionEngine.InstalledRecognizers())
            {
                if (string.Equals(r.Culture.Name, locale, StringComparison.OrdinalIgnoreCase)) { pick = r; break; }
            }
            if (pick == null)
            {
                string prefix = locale.Split('-')[0];
                foreach (RecognizerInfo r in SpeechRecognitionEngine.InstalledRecognizers())
                {
                    if (string.Equals(r.Culture.Name.Split('-')[0], prefix, StringComparison.OrdinalIgnoreCase)) { pick = r; break; }
                }
            }
            if (pick == null)
            {
                Emit("", "未安装 " + locale + " 桌面语音识别器：请到「设置 → 时间和语言 → 语言和区域 → 中文(中华人民共和国) → 语言选项 → 语音识别」下载语音识别语言包后重试。", "system.speech", -1, CaptureDevices(), _signalProblems);
                return 0;
            }

            using (SpeechRecognitionEngine engine = new SpeechRecognitionEngine(pick.Culture))
            {
                engine.LoadGrammar(new DictationGrammar());
                engine.SetInputToDefaultAudioDevice();
                engine.AudioLevelUpdated += delegate(object s, AudioLevelUpdatedEventArgs e)
                {
                    if (e.AudioLevel > _maxLevel) _maxLevel = e.AudioLevel;
                };
                engine.AudioSignalProblemOccurred += delegate(object s, AudioSignalProblemOccurredEventArgs e)
                {
                    try
                    {
                        string p = e.AudioSignalProblem.ToString();
                        if (!_signalProblems.Contains(p)) _signalProblems.Add(p);
                    }
                    catch { }
                };
                engine.RecognizeCompleted += delegate(object s, RecognizeCompletedEventArgs e)
                {
                    _done = true;
                    if (e.Result != null && !string.IsNullOrEmpty(e.Result.Text)) _resultText = e.Result.Text;
                };
                engine.RecognizeAsync(RecognizeMode.Single);
                DateTime deadline = DateTime.UtcNow.AddSeconds(seconds);
                while (!_done && DateTime.UtcNow < deadline) Thread.Sleep(150);
                try { engine.RecognizeAsyncCancel(); } catch { }
            }

            string[] devices = CaptureDevices();
            if (!string.IsNullOrEmpty(_resultText)) Emit(_resultText, "", "system.speech", _maxLevel, devices, _signalProblems);
            else Emit("", NoTextHint(_maxLevel, devices, _signalProblems), "system.speech", _maxLevel, devices, _signalProblems);
        }
        catch (Exception ex)
        {
            Emit("", "Windows 语音识别失败：" + ex.Message, "system.speech", _maxLevel, CaptureDevices(), _signalProblems);
        }
        return 0;
    }

    private static string NoTextHint(int level, string[] devices, List<string> problems)
    {
        string devText = devices != null && devices.Length > 0 ? "；本机录音设备：" + string.Join("、", devices) : "";
        if (level <= 0)
            return "麦克风没有声音信号（识别走系统默认录音设备" + devText + "）。请按顺序检查：① 任务栏右键喇叭 → 声音设置 → 「输入」：确认默认输入设备是你要用的麦克风，对它说话时「测试麦克风」音量条应有反应（没有反应多半是默认设备选错或设备被静音，注意部分笔记本有 Fn+功能键麦克风静音）；② 「设置 → 隐私和安全性 → 麦克风」打开「麦克风访问」和「允许桌面应用访问麦克风」。";
        string problemText = problems != null && problems.Count > 0 ? "（信号问题：" + string.Join("、", problems) + "）" : "";
        return "已听到麦克风声音（音量 " + level + "/100）" + problemText + "但没能识别出文字：请靠近麦克风、放慢语速再说一次；若始终失败，请确认已安装中文语音识别语言包。";
    }

    private static void Emit(string text, string error, string engine, int level, string[] devices, List<string> problems)
    {
        var sb = new StringBuilder();
        sb.Append("{\"text\":\"").Append(Esc(text)).Append("\",\"error\":\"").Append(Esc(error))
          .Append("\",\"engine\":\"").Append(Esc(engine)).Append("\",\"maxAudioLevel\":").Append(level)
          .Append(",\"devices\":[");
        if (devices != null)
        {
            for (int i = 0; i < devices.Length; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append('"').Append(Esc(devices[i])).Append('"');
            }
        }
        sb.Append("],\"signalProblems\":[");
        if (problems != null)
        {
            for (int i = 0; i < problems.Count; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append('"').Append(Esc(problems[i])).Append('"');
            }
        }
        sb.Append("]}");
        Console.WriteLine(sb.ToString());
    }

    private static string Esc(string s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        StringBuilder sb = new StringBuilder();
        foreach (char c in s)
        {
            if (c == '"') sb.Append("\\\"");
            else if (c == '\\') sb.Append("\\\\");
            else if (c == '\n') sb.Append("\\n");
            else if (c == '\r') sb.Append("\\r");
            else if (c == '\t') sb.Append("\\t");
            else if (c < 32) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        return sb.ToString();
    }
}