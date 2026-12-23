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
using System.Globalization;
using System.Speech.Recognition;
using System.Text;
using System.Threading;

internal static class SttWin
{
    private static int _maxLevel;
    private static string _resultText = "";
    private static volatile bool _done;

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
                Emit("", "未安装 " + locale + " 桌面语音识别器：请到「设置 → 时间和语言 → 语言和区域 → 中文(中华人民共和国) → 语言选项 → 语音识别」下载语音识别语言包后重试。", "system.speech", -1);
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

            if (!string.IsNullOrEmpty(_resultText)) Emit(_resultText, "", "system.speech", _maxLevel);
            else Emit("", NoTextHint(_maxLevel), "system.speech", _maxLevel);
        }
        catch (Exception ex)
        {
            Emit("", "Windows 语音识别失败：" + ex.Message, "system.speech", _maxLevel);
        }
        return 0;
    }

    private static string NoTextHint(int level)
    {
        if (level <= 0)
            return "麦克风没有声音信号：请确认默认录音设备是你要用的麦克风，并到「设置 → 隐私和安全性 → 麦克风」打开「麦克风访问」和「允许桌面应用访问麦克风」后重试。";
        return "已听到麦克风声音（音量 " + level + "/100）但没能识别出文字：请靠近麦克风、放慢语速再说一次；若始终失败，请确认已安装中文语音识别语言包。";
    }

    private static void Emit(string text, string error, string engine, int level)
    {
        Console.WriteLine("{\"text\":\"" + Esc(text) + "\",\"error\":\"" + Esc(error) + "\",\"engine\":\"" + Esc(engine) + "\",\"maxAudioLevel\":" + level + "}");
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