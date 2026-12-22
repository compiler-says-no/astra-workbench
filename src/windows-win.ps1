[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
Add-Type @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public class AstraWindows {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static string[] List() {
    var rows = new List<string>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      var title = (sb.ToString() ?? "").Replace("\t", " ").Replace("\r", " ").Replace("\n", " ");
      if (title.Length == 0) return true;
      RECT r; if (!GetWindowRect(h, out r)) return true;
      int w = r.Right - r.Left, hgt = r.Bottom - r.Top;
      if (w < 120 || hgt < 80) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      string app = "";
      try { app = Process.GetProcessById((int)pid).ProcessName; } catch {}
      app = (app ?? "").Replace("\t", " ");
      rows.Add(((long)h) + "\t" + r.Left + "\t" + r.Top + "\t" + w + "\t" + hgt + "\t" + pid + "\t" + app + "\t" + title);
      return rows.Count < 40;
    }, IntPtr.Zero);
    return rows.ToArray();
  }
}
'@
foreach ($row in [AstraWindows]::List()) {
  $p = $row -split "`t", 8
  if ($p.Length -lt 8) { continue }
  [ordered]@{ id = [int64]$p[0]; x = [int]$p[1]; y = [int]$p[2]; w = [int]$p[3]; h = [int]$p[4]; pid = [int]$p[5]; app = $p[6]; title = $p[7] } | ConvertTo-Json -Compress
}