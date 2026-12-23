// Astra Windows 屏幕助手（编译版，绕开 PowerShell 受限语言模式）。
//
// 背景：企业受管 Windows 常把 PowerShell 锁进 Constrained Language Mode，
// Add-Type 被禁 → 截图/鼠标/键盘等屏幕操作全部失败（报 "Cannot create type..."）。
// 本文件用 csc.exe 编译为 astra-win-helper.exe 随 Windows 包发布（.NET Framework 4.x），
// 运行时由 src/screen.js 优先 spawn 此助手，无助手时回退 PowerShell。
//
// 协议：argv[1] 为子命令，文本类输入走环境变量（避开命令行引号/编码问题），
// 输出为单行 UTF-8 JSON；成功 {ok:true,...}，失败 {ok:false,error:"..."}。
// 编译（Windows）：
//   csc /nologo /target:exe /optimize+ /out:astra-win-helper.exe
//       /r:System.Windows.Forms.dll /r:System.Drawing.dll win-helper.cs

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;
using Microsoft.Win32;

static class AstraWinHelper
{
    // ---- user32 P/Invoke ----
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern void mouse_event(uint f, uint dx, uint dy, int data, UIntPtr extra);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int W, int H, bool repaint);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [STAThread]
    static int Main(string[] args)
    {
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        string cmd = args.Length > 0 ? args[0].Trim().ToLowerInvariant() : "";
        string json;
        try { json = Dispatch(cmd, args); }
        catch (Exception e) { json = Err(e.Message); }
        Console.Out.Write(json);
        return 0;
    }

    static string Dispatch(string cmd, string[] args)
    {
        switch (cmd)
        {
            case "screenshot": return Screenshot(args);
            case "click": return Click(args);
            case "move": return Move(args);
            case "position": return Position();
            case "drag": return Drag(args);
            case "type": return TypeText();
            case "keys": return Keys();
            case "scroll": return Scroll(args);
            case "clipread": return ClipRead();
            case "clipwrite": return ClipWrite();
            case "winshow": return WinShow(args);
            case "wintile": return WinTile(args);
            case "certs": return Certs();
            case "status": return Status();
            case "apps": return Apps();
            case "winlist": return WinList();
            case "ptt": return Ptt();
            case "record": return Record();
            case "switchapp": return SwitchApp(args);
            case "keyvk": return KeyVk(args);
            case "theme": return Theme(args);
            case "themestatus": return ThemeStatus();
            case "movehwnd": return MoveHwnd(args);
            case "showhwnd": return ShowHwnd(args);
            case "readtext": return UiaReadText();
            case "tabs": return UiaTabs(args);
            case "ping": return "{\"ok\":true,\"helper\":\"astra-win-helper\"}";
            default: return Err("未知子命令：" + cmd + "（可用：screenshot/click/move/position/drag/type/keys/scroll/clipread/clipwrite/winshow/wintile/certs/status/apps/winlist/ptt/record/switchapp/keyvk/theme/themestatus/movehwnd/showhwnd/readtext/tabs/ping）");
        }
    }

    // ---- 工具 ----
    static string Err(string msg)
    {
        return "{\"ok\":false,\"error\":\"" + JsonEsc(msg) + "\"}";
    }
    static string JsonEsc(string s)
    {
        if (s == null) s = "";
        var sb = new StringBuilder();
        foreach (var c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\r': sb.Append("\\r"); break;
                case '\n': sb.Append("\\n"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 32) sb.Append("\\u" + ((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        return sb.ToString();
    }
    static int ArgInt(string[] args, int i, int def)
    {
        int v;
        return args.Length > i && int.TryParse(args[i], out v) ? v : def;
    }
    static string EnvText(string name)
    {
        return Environment.GetEnvironmentVariable(name) ?? "";
    }

    // ---- screenshot x y w h outfile ----
    // 与 PowerShell 版一致：DPI aware、默认主屏、虚拟屏边界裁剪，存 JPG。
    static string Screenshot(string[] args)
    {
        SetProcessDPIAware();
        var vs = SystemInformation.VirtualScreen;
        var primary = Screen.PrimaryScreen.Bounds;
        int rx = ArgInt(args, 1, 0), ry = ArgInt(args, 2, 0);
        int rw = ArgInt(args, 3, 0), rh = ArgInt(args, 4, 0);
        if (rw <= 0 || rh <= 0) { rx = primary.X; ry = primary.Y; rw = primary.Width; rh = primary.Height; }
        if (rx < vs.Left) { rw -= (vs.Left - rx); rx = vs.Left; }
        if (ry < vs.Top) { rh -= (vs.Top - ry); ry = vs.Top; }
        if (rx + rw > vs.Right) rw = vs.Right - rx;
        if (ry + rh > vs.Bottom) rh = vs.Bottom - ry;
        if (rw <= 0 || rh <= 0) return Err("截图区域超出屏幕范围");
        string outFile = args.Length > 5 ? args[5] : "";
        if (string.IsNullOrEmpty(outFile)) return Err("缺少输出文件路径");
        using (var bmp = new Bitmap(rw, rh))
        using (var g = Graphics.FromImage(bmp))
        {
            g.CopyFromScreen(rx, ry, 0, 0, bmp.Size);
            bmp.Save(outFile, ImageFormat.Jpeg);
        }
        var fi = new System.IO.FileInfo(outFile);
        return "{\"ok\":true,\"w\":" + rw + ",\"h\":" + rh + ",\"x\":" + rx + ",\"y\":" + ry + ",\"bytes\":" + fi.Length + "}";
    }

    // ---- click x y button(1|2|3) count ----
    static string Click(string[] args)
    {
        SetProcessDPIAware();
        int x = ArgInt(args, 1, 0), y = ArgInt(args, 2, 0);
        int btn = ArgInt(args, 3, 1), count = Math.Min(Math.Max(ArgInt(args, 4, 1), 1), 3);
        SetCursorPos(x, y);
        Thread.Sleep(60);
        uint down = btn == 2 ? 0x0008u : btn == 3 ? 0x0020u : 0x0002u;
        uint up = btn == 2 ? 0x0010u : btn == 3 ? 0x0040u : 0x0004u;
        for (int i = 0; i < count; i++)
        {
            mouse_event(down, 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(40);
            mouse_event(up, 0, 0, 0, UIntPtr.Zero);
            if (count > 1) Thread.Sleep(60);
        }
        return "{\"ok\":true}";
    }

    // ---- move x y durationMs（自然轨迹，与 PowerShell 版一致）----
    static string Move(string[] args)
    {
        SetProcessDPIAware();
        int x = ArgInt(args, 1, 0), y = ArgInt(args, 2, 0);
        int duration = ArgInt(args, 3, 0);
        int steps = Math.Max(1, Math.Min(36, duration / 12 <= 0 ? 1 : duration / 12));
        int ms = Math.Max(4, steps > 0 ? duration / steps : 4);
        var p = Cursor.Position;
        int sx = p.X, sy = p.Y;
        double dx = x - sx, dy = y - sy;
        double dist = Math.Max(1.0, Math.Sqrt(dx * dx + dy * dy));
        double bend = Math.Min(36.0, Math.Max(4.0, dist * 0.045));
        double cx = (sx + x) / 2.0 - dy / dist * bend;
        double cy = (sy + y) / 2.0 + dx / dist * bend;
        for (int i = 1; i <= steps; i++)
        {
            double t = (double)i / steps;
            double e = t * t * (3 - 2 * t);
            double bx = (1 - e) * (1 - e) * sx + 2 * (1 - e) * e * cx + e * e * x;
            double by = (1 - e) * (1 - e) * sy + 2 * (1 - e) * e * cy + e * e * y;
            SetCursorPos((int)Math.Round(bx), (int)Math.Round(by));
            Thread.Sleep(ms);
        }
        SetCursorPos(x, y);
        return "{\"ok\":true}";
    }

    // ---- position ----
    static string Position()
    {
        SetProcessDPIAware();
        POINT p;
        if (!GetCursorPos(out p)) return Err("读取鼠标位置失败（GetCursorPos）");
        return "{\"ok\":true,\"x\":" + p.X + ",\"y\":" + p.Y + "}";
    }

    // ---- drag x1 y1 x2 y2 ----
    static string Drag(string[] args)
    {
        SetProcessDPIAware();
        int x1 = ArgInt(args, 1, 0), y1 = ArgInt(args, 2, 0);
        int x2 = ArgInt(args, 3, 0), y2 = ArgInt(args, 4, 0);
        SetCursorPos(x1, y1);
        Thread.Sleep(90);
        mouse_event(0x0002u, 0, 0, 0, UIntPtr.Zero);
        Thread.Sleep(80);
        for (int i = 1; i <= 18; i++)
        {
            SetCursorPos(x1 + (x2 - x1) * i / 18, y1 + (y2 - y1) * i / 18);
            mouse_event(0x0001u, 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(14);
        }
        SetCursorPos(x2, y2);
        Thread.Sleep(60);
        mouse_event(0x0004u, 0, 0, 0, UIntPtr.Zero);
        Thread.Sleep(60);
        return "{\"ok\":true}";
    }

    // ---- type（env ASTRA_TEXT：写入剪贴板后 Ctrl+V 粘贴，与 PowerShell 版一致）----
    static string TypeText()
    {
        string text = EnvText("ASTRA_TEXT");
        if (text.Length == 0) return Err("ASTRA_TEXT 为空");
        Thread.Sleep(60);
        Clipboard.SetText(text, TextDataFormat.UnicodeText);
        Thread.Sleep(150);
        SendKeys.SendWait("^v");
        Thread.Sleep(100);
        return "{\"ok\":true,\"chars\":" + text.Length + "}";
    }

    // ---- keys（env ASTRA_KEYS：SendKeys 语法，映射在 Node 端完成）----
    static string Keys()
    {
        string keys = EnvText("ASTRA_KEYS");
        if (keys.Length == 0) return Err("ASTRA_KEYS 为空");
        SendKeys.SendWait(keys);
        Thread.Sleep(80);
        return "{\"ok\":true}";
    }

    // ---- scroll n wheel horizontal(0|1) ----
    static string Scroll(string[] args)
    {
        SetProcessDPIAware();
        int n = Math.Min(Math.Max(ArgInt(args, 1, 3), 1), 50);
        int wheel = ArgInt(args, 2, -120);
        bool horizontal = ArgInt(args, 3, 0) != 0;
        uint flag = horizontal ? 0x1000u : 0x0800u;
        for (int i = 0; i < n; i++)
        {
            mouse_event(flag, 0, 0, wheel, UIntPtr.Zero);
            Thread.Sleep(40);
        }
        return "{\"ok\":true}";
    }

    // ---- clipread（返回 UTF-8 base64，Node 解码）----
    static string ClipRead()
    {
        string s = Clipboard.GetText(TextDataFormat.UnicodeText);
        if (s == null) s = "";
        string b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(s));
        return "{\"ok\":true,\"b64\":\"" + b64 + "\"}";
    }

    // ---- clipwrite（env ASTRA_TEXT）----
    static string ClipWrite()
    {
        string s = EnvText("ASTRA_TEXT");
        Clipboard.SetText(s == null ? "" : s, TextDataFormat.UnicodeText);
        return "{\"ok\":true}";
    }

    // ---- winshow <procName|''> <cmd(3|max|6|min|9|restore)> ----
    static string WinShow(string[] args)
    {
        string name = args.Length > 1 ? args[1].Trim() : "";
        int cmd = ArgInt(args, 2, 9);
        IntPtr h = GetForegroundWindow();
        if (name.Length > 0)
        {
            foreach (var p in Process.GetProcesses())
            {
                try
                {
                    if (p.MainWindowHandle != IntPtr.Zero && p.ProcessName.IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        h = p.MainWindowHandle;
                        break;
                    }
                }
                catch { }
                finally { try { p.Dispose(); } catch { } }
            }
        }
        if (h == IntPtr.Zero) return Err("没有找到目标窗口" + (name.Length > 0 ? "（" + name + "）" : ""));
        ShowWindow(h, cmd);
        return "{\"ok\":true}";
    }

    // ---- wintile <procName> <x> <y> <w> <h> ----
    static string WinTile(string[] args)
    {
        string name = args.Length > 1 ? args[1].Trim() : "";
        int x = ArgInt(args, 2, 0), y = ArgInt(args, 3, 0);
        int w = ArgInt(args, 4, 0), hh = ArgInt(args, 5, 0);
        IntPtr h = GetForegroundWindow();
        if (name.Length > 0)
        {
            foreach (var p in Process.GetProcesses())
            {
                try
                {
                    if (p.MainWindowHandle != IntPtr.Zero && p.ProcessName.IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        h = p.MainWindowHandle;
                        break;
                    }
                }
                catch { }
                finally { try { p.Dispose(); } catch { } }
            }
        }
        if (h == IntPtr.Zero) return Err("没有找到目标窗口" + (name.Length > 0 ? "（" + name + "）" : ""));
        ShowWindow(h, 9); // restore 后再移动，最大化状态 MoveWindow 无效
        Thread.Sleep(80);
        MoveWindow(h, x, y, w, hh, true);
        return "{\"ok\":true}";
    }

    // ---- certs：导出 Windows 受信任的根/中间 CA（PEM 数组）----
    // 场景：企业代理对 HTTPS 做解密（公司根证书签发），Node 只信任自带 CA 包，
    // 不读 Windows 证书库 → "unable to get local issuer certificate"。
    // 应用侧（proxy-fetch.js）TLS 校验失败时调用本命令取系统 CA 重新校验。
    static string Certs()
    {
        var seen = new HashSet<string>();
        var pems = new List<string>();
        var stores = new[]
        {
            new Tuple<StoreName, StoreLocation>(StoreName.Root, StoreLocation.LocalMachine),
            new Tuple<StoreName, StoreLocation>(StoreName.Root, StoreLocation.CurrentUser),
            new Tuple<StoreName, StoreLocation>(StoreName.CertificateAuthority, StoreLocation.LocalMachine),
            new Tuple<StoreName, StoreLocation>(StoreName.CertificateAuthority, StoreLocation.CurrentUser)
        };
        foreach (var st in stores)
        {
            X509Store store = null;
            try
            {
                store = new X509Store(st.Item1, st.Item2);
                store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
                foreach (var cert in store.Certificates)
                {
                    try
                    {
                        if (seen.Contains(cert.Thumbprint)) continue;
                        seen.Add(cert.Thumbprint);
                        // 只要能当信任锚/链中间的：自签名根，或 Basic Constraints 标记 CA=true
                        bool isCa = cert.Subject == cert.Issuer;
                        foreach (var ext in cert.Extensions)
                        {
                            var bc = ext as X509BasicConstraintsExtension;
                            if (bc != null) isCa = isCa || bc.CertificateAuthority;
                        }
                        if (!isCa) continue;
                        var b64 = Convert.ToBase64String(cert.RawData, Base64FormattingOptions.InsertLineBreaks);
                        pems.Add("-----BEGIN CERTIFICATE-----\r\n" + b64 + "\r\n-----END CERTIFICATE-----");
                    }
                    catch { }
                }
            }
            catch { }
            finally { try { store.Close(); } catch { } }
        }
        var sb = new StringBuilder(64 * 1024);
        sb.Append("{\"ok\":true,\"count\":").Append(pems.Count).Append(",\"pem\":[");
        for (int i = 0; i < pems.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append('"').Append(JsonEsc(pems[i])).Append('"');
        }
        sb.Append("]}");
        return sb.ToString();
    }

    // ---- status：屏幕/前台窗口快照（对齐 uia-win.js --status，供 Astra Bridge 引擎使用）----
    // 输出字段与 UIA 版一致：ok/platform/trusted/screenRecording/screen/screens/frontApp/frontPid
    static string Status()
    {
        SetProcessDPIAware();
        var screens = new List<string>();
        foreach (Screen s in Screen.AllScreens)
            screens.Add("{\"x\":" + s.Bounds.X + ",\"y\":" + s.Bounds.Y + ",\"w\":" + s.Bounds.Width + ",\"h\":" + s.Bounds.Height + ",\"scale\":100}");
        var prim = Screen.PrimaryScreen.Bounds;
        IntPtr fg = GetForegroundWindow();
        string frontApp = "", frontTitle = "";
        long frontPid = 0;
        if (fg != IntPtr.Zero)
        {
            var sb = new StringBuilder(512);
            GetWindowText(fg, sb, 512);
            frontTitle = sb.ToString();
            uint pid;
            GetWindowThreadProcessId(fg, out pid);
            if (pid > 0)
            {
                frontPid = pid;
                try { using (var p = Process.GetProcessById((int)pid)) frontApp = p.ProcessName; } catch { }
            }
        }
        var outsb = new StringBuilder(8192);
        outsb.Append("{\"ok\":true,\"platform\":\"win32\",\"trusted\":true,\"screenRecording\":true");
        outsb.Append(",\"screen\":{\"w\":").Append(prim.Width).Append(",\"h\":").Append(prim.Height).Append("}");
        outsb.Append(",\"screens\":[").Append(string.Join(",", screens)).Append("]");
        outsb.Append(",\"frontApp\":\"").Append(JsonEsc(frontApp)).Append("\",\"frontPid\":").Append(frontPid);
        outsb.Append(",\"frontTitle\":\"").Append(JsonEsc(frontTitle)).Append("\"}");
        return outsb.ToString();
    }

    // ---- apps：枚举有主窗口的进程（对齐 uia-win.js --list-apps，绕开 PowerShell）----
    static string Apps()
    {
        SetProcessDPIAware();
        var list = new List<string>();
        foreach (var p in Process.GetProcesses())
        {
            try
            {
                if (p.MainWindowHandle == IntPtr.Zero || p.ProcessName == "ApplicationFrameHost") continue;
                RECT r;
                if (!GetWindowRect(p.MainWindowHandle, out r)) continue;
                int w = r.Right - r.Left, h = r.Bottom - r.Top;
                if (w < 80 || h < 80) continue;
                if (!IsWindowVisible(p.MainWindowHandle)) continue;
                var sb = new StringBuilder(512);
                GetWindowText(p.MainWindowHandle, sb, 512);
                list.Add("{\"id\":" + p.MainWindowHandle.ToInt64() + ",\"title\":\"" + JsonEsc(sb.ToString())
                    + "\",\"x\":" + r.Left + ",\"y\":" + r.Top + ",\"w\":" + w + ",\"h\":" + h
                    + ",\"onscreen\":true,\"area\":" + (w * h) + ",\"pid\":" + p.Id
                    + ",\"name\":\"" + JsonEsc(p.ProcessName) + "\"}");
            }
            catch { }
            finally { try { p.Dispose(); } catch { } }
        }
        return "{\"ok\":true,\"apps\":[" + string.Join(",", list) + "]}";
    }

    // ---- 工具：行输出（ptt/record 长驻进程逐行发 JSON）----
    static void EmitLine(string json)
    {
        Console.Out.WriteLine(json);
        try { Console.Out.Flush(); } catch { }
    }

    // ---- winlist：EnumWindows 枚举可见顶层窗口（对齐 windows-win.ps1，供 Skydive 共享选择器）----
    static string WinList()
    {
        SetProcessDPIAware();
        var rows = new List<string>();
        EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h)) return true;
            var sb = new StringBuilder(512);
            GetWindowText(h, sb, 512);
            var title = (sb.ToString() ?? "").Replace("\t", " ").Replace("\r", " ").Replace("\n", " ");
            if (title.Length == 0) return true;
            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            int w = r.Right - r.Left, hgt = r.Bottom - r.Top;
            if (w < 120 || hgt < 80) return true;
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            string app = "";
            try { app = Process.GetProcessById((int)pid).ProcessName; } catch { }
            rows.Add("{\"id\":" + h.ToInt64() + ",\"x\":" + r.Left + ",\"y\":" + r.Top + ",\"w\":" + w + ",\"h\":" + hgt
                + ",\"pid\":" + pid + ",\"app\":\"" + JsonEsc(app) + "\",\"title\":\"" + JsonEsc(title) + "\"}");
            return rows.Count < 40;
        }, IntPtr.Zero);
        return "{\"ok\":true,\"windows\":[" + string.Join(",", rows) + "]}";
    }

    // ---- ptt：按住说话监听（Ctrl+Shift+U，25ms 轮询，逐行 JSON）----
    static string Ptt()
    {
        bool prev = false;
        for (;;)
        {
            bool down = (GetAsyncKeyState(0x11) & 0x8000) != 0
                && (GetAsyncKeyState(0x10) & 0x8000) != 0
                && (GetAsyncKeyState(0x55) & 0x8000) != 0;
            if (down && !prev) EmitLine("{\"type\":\"ptt-down\"}");
            else if (!down && prev) EmitLine("{\"type\":\"ptt-up\"}");
            prev = down;
            Thread.Sleep(25);
        }
    }

    // ---- record：全局演示录制事件（点击/窗口切换/按键，35ms 轮询，逐行 JSON）----
    static string Record()
    {
        var keys = new HashSet<int>();
        bool prevL = false, prevR = false;
        string prevWin = "";
        var epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        for (;;)
        {
            long now = (long)(DateTime.UtcNow - epoch).TotalMilliseconds;
            POINT pt;
            GetCursorPos(out pt);
            bool l = (GetAsyncKeyState(0x01) & 0x8000) != 0;
            bool r = (GetAsyncKeyState(0x02) & 0x8000) != 0;
            if (l && !prevL) EmitLine("{\"ts\":" + now + ",\"type\":\"click\",\"x\":" + pt.X + ",\"y\":" + pt.Y + ",\"clicks\":1}");
            if (r && !prevR) EmitLine("{\"ts\":" + now + ",\"type\":\"right_click\",\"x\":" + pt.X + ",\"y\":" + pt.Y + ",\"clicks\":1}");
            prevL = l; prevR = r;
            var sb = new StringBuilder(256);
            GetWindowText(GetForegroundWindow(), sb, 256);
            string win = sb.ToString();
            if (win.Length > 0 && win != prevWin)
            {
                prevWin = win;
                EmitLine("{\"ts\":" + now + ",\"type\":\"window_switch\",\"app\":\"" + JsonEsc(win) + "\"}");
            }
            for (int vk = 0x08; vk <= 0x5A; vk++)
            {
                bool down = (GetAsyncKeyState(vk) & 0x8000) != 0;
                if (down && !keys.Contains(vk))
                {
                    keys.Add(vk);
                    if (vk == 0x08 || vk == 0x0D || vk == 0x20 || (vk >= 0x30 && vk <= 0x39) || (vk >= 0x41 && vk <= 0x5A))
                    {
                        var mods = new List<string>();
                        if ((GetAsyncKeyState(0x11) & 0x8000) != 0) mods.Add("ctrl");
                        if ((GetAsyncKeyState(0x10) & 0x8000) != 0) mods.Add("shift");
                        if ((GetAsyncKeyState(0x12) & 0x8000) != 0) mods.Add("alt");
                        var arr = new List<string>();
                        foreach (var m in mods) arr.Add("\"" + m + "\"");
                        EmitLine("{\"ts\":" + now + ",\"type\":\"key\",\"vk\":" + vk + ",\"mods\":[" + string.Join(",", arr) + "]}");
                    }
                }
                else if (!down && keys.Contains(vk)) keys.Remove(vk);
            }
            Thread.Sleep(35);
        }
    }

    // ---- switchapp <procName>：按进程名找主窗口，restore + 置前台 ----
    static string SwitchApp(string[] args)
    {
        string name = args.Length > 1 ? args[1].Trim() : "";
        if (name.Length == 0) return Err("缺少进程名");
        foreach (var p in Process.GetProcesses())
        {
            try
            {
                if (p.MainWindowHandle != IntPtr.Zero && p.ProcessName.IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    ShowWindow(p.MainWindowHandle, 9);
                    Thread.Sleep(60);
                    SetForegroundWindow(p.MainWindowHandle);
                    return "{\"ok\":true,\"app\":\"" + JsonEsc(p.ProcessName) + "\",\"pid\":" + p.Id + "}";
                }
            }
            catch { }
            finally { try { p.Dispose(); } catch { } }
        }
        return Err("没有找到运行中的应用：" + name);
    }

    // ---- keyvk <vk> [times]：keybd_event 发媒体/音量键（0xB3 播放暂停 / 0xAF 0xAE 音量等）----
    static string KeyVk(string[] args)
    {
        int vk = 0;
        string vs = args.Length > 1 ? args[1].Trim() : "";
        bool okv;
        if (vs.StartsWith("0x", StringComparison.OrdinalIgnoreCase) || vs.StartsWith("&H", StringComparison.OrdinalIgnoreCase))
            okv = int.TryParse(vs.Substring(2), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out vk);
        else okv = int.TryParse(vs, NumberStyles.Integer, CultureInfo.InvariantCulture, out vk);
        if (!okv) return Err("无法解析虚拟键码：" + vs);
        int times = Math.Min(Math.Max(ArgInt(args, 2, 1), 1), 50);
        for (int i = 0; i < times; i++)
        {
            keybd_event((byte)vk, 0, 0, UIntPtr.Zero);
            keybd_event((byte)vk, 0, 2, UIntPtr.Zero);
            Thread.Sleep(60);
        }
        return "{\"ok\":true,\"vk\":" + vk + ",\"times\":" + times + "}";
    }

    // ---- theme <light|dark>：写注册表 + 广播 WM_SETTINGCHANGE（替代 PS 的 Get/Set-ItemProperty）----
    const string THEME_KEY = "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize";
    static string Theme(string[] args)
    {
        bool dark;
        string a = args.Length > 1 ? args[1].Trim().ToLowerInvariant() : "";
        if (a == "dark" || a == "1") dark = true;
        else if (a == "light" || a == "0") dark = false;
        else return Err("theme 参数必须是 light 或 dark");
        try
        {
            using (var k = Registry.CurrentUser.CreateSubKey(THEME_KEY))
            {
                if (k == null) return Err("无法打开主题注册表键");
                k.SetValue("AppsUseLightTheme", dark ? 0 : 1, RegistryValueKind.DWord);
                k.SetValue("SystemUsesLightTheme", dark ? 0 : 1, RegistryValueKind.DWord);
            }
        }
        catch (Exception e) { return Err("写注册表失败：" + e.Message); }
        UIntPtr res;
        SendMessageTimeout((IntPtr)0xffff, 0x001A, UIntPtr.Zero, "ImmersiveColorSet", 2, 500, out res);
        return "{\"ok\":true,\"dark\":" + (dark ? "true" : "false") + "}";
    }

    // ---- themestatus：读 AppsUseLightTheme ----
    static string ThemeStatus()
    {
        try
        {
            using (var k = Registry.CurrentUser.OpenSubKey(THEME_KEY))
            {
                if (k == null) return Err("主题注册表键不存在");
                object v = k.GetValue("AppsUseLightTheme", 1);
                int light = Convert.ToInt32(v);
                return "{\"ok\":true,\"dark\":" + (light == 0 ? "true" : "false") + ",\"light\":" + light + "}";
            }
        }
        catch (Exception e) { return Err("读注册表失败：" + e.Message); }
    }

    static IntPtr ParseHwnd(string s)
    {
        long v;
        return long.TryParse(s, out v) ? new IntPtr(v) : IntPtr.Zero;
    }

    // ---- movehwnd <hwnd> x y w h：按句柄移动窗口（Bridge window_move）----
    static string MoveHwnd(string[] args)
    {
        SetProcessDPIAware();
        IntPtr h = ParseHwnd(args.Length > 1 ? args[1] : "");
        if (h == IntPtr.Zero) return Err("缺少/无法解析窗口句柄");
        if (!IsWindow(h)) return Err("窗口句柄已失效");
        int x = ArgInt(args, 2, 0), y = ArgInt(args, 3, 0);
        int w = ArgInt(args, 4, 0), hh = ArgInt(args, 5, 0);
        if (!MoveWindow(h, x, y, w, hh, true)) return Err("MoveWindow 失败");
        return "{\"ok\":true}";
    }

    // ---- showhwnd <hwnd> <nCmdShow>：按句柄切换窗口状态 ----
    static string ShowHwnd(string[] args)
    {
        IntPtr h = ParseHwnd(args.Length > 1 ? args[1] : "");
        if (h == IntPtr.Zero) return Err("缺少/无法解析窗口句柄");
        if (!IsWindow(h)) return Err("窗口句柄已失效");
        int cmd = ArgInt(args, 2, 9);
        if (!ShowWindow(h, cmd)) return Err("ShowWindow 失败");
        return "{\"ok\":true}";
    }

    static string[] BrowserProcNames()
    {
        return new string[] { "chrome", "msedge", "brave", "firefox", "opera", "arc" };
    }

    // ---- readtext：UIA 读前台浏览器可见文本（替代 screen.js browserReadWindows 的 PS 版）----
    static string UiaReadText()
    {
        AutomationElement best = null;
        string bestTitle = "", bestApp = "";
        var wanted = BrowserProcNames();
        foreach (var p in Process.GetProcesses())
        {
            try
            {
                if (p.MainWindowHandle == IntPtr.Zero) continue;
                string pn = (p.ProcessName ?? "").ToLowerInvariant();
                bool match = false;
                foreach (var wd in wanted) if (pn == wd) { match = true; break; }
                if (!match) continue;
                var root = AutomationElement.FromHandle(p.MainWindowHandle);
                if (root == null) continue;
                bool focused = false;
                try { focused = root.Current.HasKeyboardFocus; } catch { }
                if (focused)
                {
                    best = root; bestApp = p.ProcessName; bestTitle = p.MainWindowTitle;
                    break;
                }
                if (best == null) { best = root; bestApp = p.ProcessName; bestTitle = p.MainWindowTitle; }
            }
            catch { }
            finally { try { p.Dispose(); } catch { } }
        }
        if (best == null) return Err("no-window");
        var items = new List<string>();
        var all = best.FindAll(TreeScope.Descendants, Condition.TrueCondition);
        int count = 0;
        foreach (AutomationElement el in all)
        {
            if (count >= 260) break;
            count++;
            string name = "";
            try { name = el.Current.Name; } catch { }
            if (string.IsNullOrWhiteSpace(name)) continue;
            string ct = "";
            try { ct = el.Current.ControlType.ProgrammaticName; } catch { }
            items.Add(ct.Replace("ControlType.", "") + "|" + name.Replace("\r", " ").Replace("\n", " ").Trim());
        }
        var sb = new StringBuilder(64 * 1024);
        sb.Append("{\"ok\":true,\"app\":\"").Append(JsonEsc(bestApp))
          .Append("\",\"title\":\"").Append(JsonEsc(bestTitle)).Append("\",\"items\":[");
        for (int i = 0; i < items.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append('"').Append(JsonEsc(items[i])).Append('"');
        }
        sb.Append("],\"source\":\"uia-text\"}");
        return sb.ToString();
    }

    // ---- tabs <list|switch|close> [index]：UIA 枚举/切换/关闭浏览器标签页（替代 PS 版）----
    static string UiaTabs(string[] args)
    {
        string act = args.Length > 1 ? args[1].Trim().ToLowerInvariant() : "list";
        int idx = Math.Max(1, ArgInt(args, 2, 1));
        if (act != "list" && act != "switch" && act != "close") return Err("tabs 动作必须是 list/switch/close");
        IntPtr fg = GetForegroundWindow();
        var wanted = new string[] { "chrome", "msedge", "brave", "firefox", "opera" };
        var windows = new List<string>();
        AutomationElement chosenRoot = null;
        AutomationElementCollection chosenItems = null;
        string chosenApp = "", chosenWinTitle = "";
        IntPtr chosenHwnd = IntPtr.Zero;
        bool chosenIsFg = false;
        foreach (var p in Process.GetProcesses())
        {
            try
            {
                if (p.MainWindowHandle == IntPtr.Zero) continue;
                string pn = (p.ProcessName ?? "").ToLowerInvariant();
                bool match = false;
                foreach (var wd in wanted) if (pn == wd) { match = true; break; }
                if (!match) continue;
                var root = AutomationElement.FromHandle(p.MainWindowHandle);
                if (root == null) continue;
                var cond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem);
                var items = root.FindAll(TreeScope.Descendants, cond);
                if (items == null || items.Count == 0) continue;
                var tabsArr = new List<string>();
                for (int i = 0; i < items.Count; i++)
                {
                    var it = (AutomationElement)items[i];
                    bool sel = false;
                    try
                    {
                        var sp = it.GetCurrentPattern(SelectionItemPattern.Pattern) as SelectionItemPattern;
                        if (sp != null) sel = sp.Current.IsSelected;
                    }
                    catch { }
                    if (!sel) { try { sel = it.Current.HasKeyboardFocus; } catch { } }
                    tabsArr.Add("{\"index\":" + (i + 1) + ",\"title\":\"" + JsonEsc(it.Current.Name) + "\",\"url\":\"\",\"active\":" + (sel ? "true" : "false") + "}");
                }
                windows.Add("{\"process\":\"" + JsonEsc(p.ProcessName) + "\",\"pid\":" + p.Id
                    + ",\"window\":\"" + JsonEsc(p.MainWindowTitle) + "\",\"tabs\":[" + string.Join(",", tabsArr) + "]}");
                bool isFg = p.MainWindowHandle == fg;
                if (chosenItems == null || (isFg && !chosenIsFg))
                {
                    chosenRoot = root; chosenItems = items; chosenApp = p.ProcessName; chosenWinTitle = p.MainWindowTitle; chosenHwnd = p.MainWindowHandle; chosenIsFg = isFg;
                }
            }
            catch { }
        }
        if (act == "list")
        {
            var sb = new StringBuilder(64 * 1024);
            sb.Append("{\"ok\":true,\"app\":\"").Append(JsonEsc(chosenApp)).Append("\",\"windows\":[").Append(string.Join(",", windows)).Append("]");
            // tabs 取前台窗口的；无前台时取第一个
            string tabsJson = "[]";
            foreach (var wj in windows)
            {
                // 简化：取第一个窗口的 tabs（与 PS 版 all[0].tabs 对齐；前台信息含在 app 字段）
                tabsJson = wj.Contains("\"tabs\":") ? ExtractTabsJson(wj) : "[]";
                break;
            }
            sb.Append(",\"tabs\":").Append(tabsJson).Append(",\"source\":\"uia\"}");
            return sb.ToString();
        }
        if (chosenItems == null || chosenItems.Count == 0)
            return Err("没有找到可枚举标签页的浏览器窗口（请先打开 Chrome / Edge / Brave / Firefox）");
        int i0 = Math.Max(0, Math.Min(chosenItems.Count - 1, idx - 1));
        var item = (AutomationElement)chosenItems[i0];
        bool selected = false;
        try
        {
            var sp = item.GetCurrentPattern(SelectionItemPattern.Pattern) as SelectionItemPattern;
            if (sp != null) { sp.Select(); selected = true; }
        }
        catch { }
        if (!selected)
        {
            try
            {
                var ip = item.GetCurrentPattern(InvokePattern.Pattern) as InvokePattern;
                if (ip != null) { ip.Invoke(); selected = true; }
            }
            catch { }
        }
        if (chosenHwnd != IntPtr.Zero) SetForegroundWindow(chosenHwnd);
        Thread.Sleep(150);
        if (act == "close")
        {
            SendKeys.SendWait("^w");
            return "{\"ok\":true,\"app\":\"" + JsonEsc(chosenApp) + "\",\"action\":\"close\",\"index\":" + (i0 + 1)
                + ",\"title\":\"" + JsonEsc(item.Current.Name) + "\",\"source\":\"uia\"}";
        }
        return "{\"ok\":" + (selected ? "true" : "false") + ",\"app\":\"" + JsonEsc(chosenApp) + "\",\"action\":\"switch\",\"index\":" + (i0 + 1)
            + ",\"title\":\"" + JsonEsc(item.Current.Name) + "\",\"source\":\"uia\"}";
    }

    static string ExtractTabsJson(string windowJson)
    {
        int k = windowJson.IndexOf("\"tabs\":");
        if (k < 0) return "[]";
        int start = k + 7;
        int depth = 0;
        for (int i = start; i < windowJson.Length; i++)
        {
            char c = windowJson[i];
            if (c == '[') depth++;
            else if (c == ']') { depth--; if (depth == 0) return windowJson.Substring(start, i - start + 1); }
        }
        return "[]";
    }
}
