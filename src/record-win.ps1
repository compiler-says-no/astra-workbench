Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class AstraRec {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  public static string FrontWindow() { var sb = new StringBuilder(256); GetWindowText(GetForegroundWindow(), sb, 256); return sb.ToString(); }
}
'@
function Emit($obj) { $obj | ConvertTo-Json -Compress -Depth 5 | Write-Output }
$prevL = $false; $prevR = $false; $keys = @{}
$prevWin = ''
$t0 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
while ($true) {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $pt = New-Object AstraRec+POINT
  [void][AstraRec]::GetCursorPos([ref]$pt)
  $l = ([AstraRec]::GetAsyncKeyState(0x01) -band 0x8000) -ne 0
  $r = ([AstraRec]::GetAsyncKeyState(0x02) -band 0x8000) -ne 0
  if ($l -and -not $prevL) { Emit @{ ts=$now; type='click'; x=$pt.X; y=$pt.Y; clicks=1 } }
  if ($r -and -not $prevR) { Emit @{ ts=$now; type='right_click'; x=$pt.X; y=$pt.Y; clicks=1 } }
  $prevL = $l; $prevR = $r
  $win = [AstraRec]::FrontWindow()
  if ($win -and $win -ne $prevWin) { $prevWin = $win; Emit @{ ts=$now; type='window_switch'; app=$win } }
  # 常见按键（字母/数字/回车/空格/退格/组合键）
  for ($vk=0x08; $vk -le 0x5A; $vk++) {
    $down = ([AstraRec]::GetAsyncKeyState($vk) -band 0x8000) -ne 0
    if ($down -and -not $keys.ContainsKey($vk)) {
      $keys[$vk] = $true
      if ($vk -eq 0x08 -or $vk -eq 0x0D -or $vk -eq 0x20 -or ($vk -ge 0x30 -and $vk -le 0x39) -or ($vk -ge 0x41 -and $vk -le 0x5A)) {
        $mods = @()
        if (([AstraRec]::GetAsyncKeyState(0x11) -band 0x8000) -ne 0) { $mods += 'ctrl' }
        if (([AstraRec]::GetAsyncKeyState(0x10) -band 0x8000) -ne 0) { $mods += 'shift' }
        if (([AstraRec]::GetAsyncKeyState(0x12) -band 0x8000) -ne 0) { $mods += 'alt' }
        Emit @{ ts=$now; type='key'; vk=$vk; mods=$mods }
      }
    } elseif (-not $down -and $keys.ContainsKey($vk)) { $keys.Remove($vk) }
  }
  Start-Sleep -Milliseconds 35
}
