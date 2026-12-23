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
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;
using System.Windows.Forms;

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
            case "ping": return "{\"ok\":true,\"helper\":\"astra-win-helper\"}";
            default: return Err("未知子命令：" + cmd + "（可用：screenshot/click/move/position/drag/type/keys/scroll/clipread/clipwrite/winshow/wintile/certs/status/apps/ping）");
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
}
