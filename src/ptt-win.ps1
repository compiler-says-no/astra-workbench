Add-Type @'
using System;
using System.Runtime.InteropServices;
public class AstraPtt {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
}
'@
function Emit($obj) { $obj | ConvertTo-Json -Compress -Depth 4 | Write-Output }
$prev = $false
while ($true) {
  $ctrl = ([AstraPtt]::GetAsyncKeyState(0x11) -band 0x8000) -ne 0
  $shift = ([AstraPtt]::GetAsyncKeyState(0x10) -band 0x8000) -ne 0
  $u = ([AstraPtt]::GetAsyncKeyState(0x55) -band 0x8000) -ne 0
  $down = $ctrl -and $shift -and $u
  if ($down -and -not $prev) { Emit @{ type = 'ptt-down' } }
  elseif (-not $down -and $prev) { Emit @{ type = 'ptt-up' } }
  $prev = $down
  Start-Sleep -Milliseconds 25
}