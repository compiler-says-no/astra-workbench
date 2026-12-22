#!/usr/bin/env node
/*
 * Astra Windows UI Automation helper（对齐 src/ax-mac.swift 的能力）
 * 输出 JSON 到 stdout。用法：
 *   node uia-win.js [maxNodes] [--app 名称] [--pid 123]
 *   模式：--status | --list-apps | --windows | --geometry | --activate
 *        --press x,y | --focus x,y | --set-value 文本 [--at x,y]
 *        --key ctrl+c | --scroll down --amount 3 [--at x,y]
 *        --bg-click x,y [--button left|right] [--count 1]
 *        --bg-drag fx,fy,tx,ty
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const args = process.argv.slice(2);
function has(f) { return args.includes(f); }
function val(f) {
  const i = args.indexOf(f);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}
let mode = 'dump';
for (const [flag, name] of [
  ['--status', 'status'], ['--list-apps', 'list-apps'], ['--windows', 'windows'],
  ['--geometry', 'geometry'], ['--activate', 'activate'], ['--press', 'press'],
  ['--focus', 'focus'], ['--set-value', 'set-value'], ['--key', 'key'],
  ['--scroll', 'scroll'], ['--bg-click', 'bg-click'], ['--bg-drag', 'bg-drag'],
]) { if (has(flag)) { mode = name; break; } }
let maxNodes = 160;
if (args[0] && !args[0].startsWith('--') && /^\d+$/.test(args[0])) maxNodes = Math.max(20, Math.min(600, Number(args[0])));

const p = {
  mode,
  maxNodes,
  pid: val('--pid') ? Number(val('--pid')) : 0,
  app: val('--app') || '',
  window: val('--window') || '',
  point: val('--press') || val('--focus') || '',
  value: val('--set-value') || '',
  at: val('--at') || '',
  key: val('--key') || '',
  scroll: val('--scroll') || 'down',
  amount: val('--amount') ? Number(val('--amount')) : 3,
  button: val('--button') || 'left',
  count: val('--count') ? Number(val('--count')) : 1,
  drag: val('--bg-drag') || '',
  click: val('--bg-click') || '',
};
const b64 = Buffer.from(JSON.stringify(p), 'utf8').toString('base64');

const ps = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName Microsoft.VisualBasic
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class AstraWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hWnd, ref POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
}
"@

$P = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')) | ConvertFrom-Json

function Emit($obj) {
  $json = $obj | ConvertTo-Json -Depth 8 -Compress
  [Console]::Out.WriteLine($json)
  exit 0
}

function Get-Windows([int]$targetPid) {
  $list = New-Object System.Collections.ArrayList
  $cb = [AstraWin+EnumWindowsProc]{
    param($h, $l)
    [uint32]$wpid = 0
    [AstraWin]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
    if ($wpid -eq $targetPid) {
      $r = New-Object AstraWin+RECT
      if ([AstraWin]::GetWindowRect($h, [ref]$r)) {
        $w = $r.Right - $r.Left; $hgt = $r.Bottom - $r.Top
        if ($w -ge 80 -and $hgt -ge 80) {
          $sb = New-Object Text.StringBuilder 512
          [AstraWin]::GetWindowText($h, $sb, 512) | Out-Null
          $vis = [AstraWin]::IsWindowVisible($h)
          [void]$list.Add([ordered]@{ id = [int64]$h; title = $sb.ToString(); x = $r.Left; y = $r.Top; w = $w; h = $hgt; onscreen = [bool]$vis; area = $w * $hgt })
        }
      }
    }
    return $true
  }
  [AstraWin]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
  return @($list | Sort-Object @{Expression={$_.onscreen};Descending=$true}, @{Expression={$_.area};Descending=$true})
}

function Get-Screens() {
  $out = @()
  foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
    $out += @{ x = $s.Bounds.X; y = $s.Bounds.Y; w = $s.Bounds.Width; h = $s.Bounds.Height; scale = 100 }
  }
  return $out
}

function Find-Process([string]$name, [int]$wantedPid) {
  if ($wantedPid -gt 0) { return Get-Process -Id $wantedPid -ErrorAction SilentlyContinue }
  if (-not $name) {
    # 未指定 app 时默认取前台窗口进程；前台窗口为空（桌面焦点）则回退到当前可见的大窗口
    $fgH = [AstraWin]::GetForegroundWindow()
    if ($fgH -ne [IntPtr]::Zero) {
      [uint32]$fgPid = 0
      [AstraWin]::GetWindowThreadProcessId($fgH, [ref]$fgPid) | Out-Null
      if ($fgPid -gt 0) {
        $fp = Get-Process -Id $fgPid -ErrorAction SilentlyContinue
        if ($fp) { return $fp }
      }
    }
    $cands = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and @('TextInputHost','ApplicationFrameHost') -notcontains $_.ProcessName }
    $best = $null; $bestArea = 0
    foreach ($cand in $cands) {
      $rr = New-Object AstraWin+RECT
      if ([AstraWin]::GetWindowRect($cand.MainWindowHandle, [ref]$rr)) {
        $ww = $rr.Right - $rr.Left; $hh = $rr.Bottom - $rr.Top
        if ($ww -ge 200 -and $hh -ge 120 -and ($ww * $hh) -gt $bestArea) { $best = $cand; $bestArea = $ww * $hh }
      }
    }
    if ($best) { return $best }
    return ($cands | Select-Object -First 1)
  }
  $q = $name.ToLower()
  $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 }
  $hit = $procs | Where-Object { $_.ProcessName.ToLower() -eq $q -or $_.MainWindowTitle.ToLower().Contains($q) } | Select-Object -First 1
  if (-not $hit) { $hit = $procs | Where-Object { $_.ProcessName.ToLower().Contains($q) -or $_.MainWindowTitle.ToLower().Contains($q) } | Select-Object -First 1 }
  return $hit
}

function Select-Window($wins, [string]$selector) {
  if (-not $wins -or $wins.Count -eq 0) { return $null }
  if (-not $selector -or $selector.ToLower() -eq 'auto') { return $wins[0] }
  $sel = $selector.Trim()
  $n = 0
  if ([int]::TryParse($sel, [ref]$n)) {
    $byId = $wins | Where-Object { $_.id -eq $n } | Select-Object -First 1
    if ($byId) { return $byId }
    if ($n -ge 0 -and $n -lt $wins.Count) { return $wins[$n] }
  }
  return ($wins | Where-Object { $_.title.ToLower().Contains($sel.ToLower()) } | Select-Object -First 1)
}

function RoleName($ct) {
  $n = $ct.ProgrammaticName
  if ($n.StartsWith('ControlType.')) { return $n.Substring(12) }
  return $n
}
$interactive = @('Button','Edit','Hyperlink','CheckBox','RadioButton','ComboBox','MenuItem','TabItem','Slider','Spinner')
$textRoles = @('Edit','Document')

if ($P.mode -eq 'status') {
  $fgH = [AstraWin]::GetForegroundWindow()
  $front = $null
  if ($fgH -ne [IntPtr]::Zero) {
    [uint32]$fgPid = 0
    [AstraWin]::GetWindowThreadProcessId($fgH, [ref]$fgPid) | Out-Null
    if ($fgPid -gt 0) { $front = Get-Process -Id $fgPid -ErrorAction SilentlyContinue }
  }
  $scr = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  Emit @{ ok = $true; platform = 'win32'; trusted = $true; screenRecording = $true; screen = @{ w = $scr.Width; h = $scr.Height }; screens = (Get-Screens); frontApp = $front.ProcessName; frontPid = $front.Id }
}

if ($P.mode -eq 'list-apps') {
  $apps = @()
  foreach ($pr in (Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName -ne 'ApplicationFrameHost' } | Select-Object -First 120)) {
    $r = New-Object AstraWin+RECT
    $win = @{ id = [int64]$pr.MainWindowHandle; title = $pr.MainWindowTitle }
    if ([AstraWin]::GetWindowRect($pr.MainWindowHandle, [ref]$r)) { $win += @{ x = $r.Left; y = $r.Top; w = ($r.Right - $r.Left); h = ($r.Bottom - $r.Top) } }
    $apps += @{ name = $pr.ProcessName; pid = $pr.Id; bundleId = $pr.ProcessName; active = ($pr.MainWindowHandle -eq [AstraWin]::GetForegroundWindow()); windowId = [int64]$pr.MainWindowHandle; window = $win }
  }
  Emit @{ ok = $true; apps = $apps }
}

$proc = Find-Process $P.app $P.pid
if (-not $proc) {
  if ($P.app) {
    $names = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -ExpandProperty ProcessName | Sort-Object -Unique
    Emit @{ ok = $false; error = 'app-not-running'; app = $P.app; apps = @($names) }
  }
  Emit @{ ok = $false; error = 'no-target-app' }
}
$targetPid = [int]$proc.Id
$wins = Get-Windows $targetPid
$sel = Select-Window $wins $P.window
$winId = if ($sel) { [int64]$sel.id } else { [int64]$proc.MainWindowHandle }
$winBounds = if ($sel) { @{ x = $sel.x; y = $sel.y; w = $sel.w; h = $sel.h } } else { @{ x = 0; y = 0; w = 0; h = 0 } }
$isActive = ($winId -eq [AstraWin]::GetForegroundWindow()) -or ($proc.MainWindowHandle -eq [AstraWin]::GetForegroundWindow())

if ($P.mode -eq 'windows') {
  Emit @{ ok = $true; app = $proc.ProcessName; pid = $targetPid; windows = $wins; screens = (Get-Screens) }
}

if ($P.mode -eq 'geometry') {
  Emit @{ app = $proc.ProcessName; bundleId = $proc.ProcessName; pid = $targetPid; active = $isActive; trusted = $true; screen = @{ w = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width; h = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height }; screens = (Get-Screens); window = $winBounds; windowId = $winId; windows = $wins }
}

if ($P.mode -eq 'activate') {
  if ($winId -ne 0) { [AstraWin]::ShowWindow([IntPtr]$winId, 9) | Out-Null; $ok = [AstraWin]::SetForegroundWindow([IntPtr]$winId) } else { $ok = $false }
  Emit @{ ok = [bool]$ok; method = 'activate'; app = $proc.ProcessName; pid = $targetPid; error = $(if ($ok) { '' } else { 'activate-failed' }) }
}

if ($P.mode -eq 'press' -or $P.mode -eq 'focus' -or $P.mode -eq 'set-value') {
  $pt = $null
  if ($P.mode -eq 'set-value') { if ($P.at) { $pt = $P.at } }
  else { $pt = $P.point }
  if ($pt) {
    $xy = $pt.Split(',')
    if ($xy.Count -ne 2) { Emit @{ ok = $false; error = 'bad-point' } }
    $ptObj = New-Object System.Windows.Point([double]$xy[0], [double]$xy[1])
    $el = [System.Windows.Automation.AutomationElement]::FromPoint($ptObj)
  } else {
    $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $targetPid)
    $el = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
  }
  if (-not $el) { Emit @{ ok = $false; error = 'no-element-at-point' } }
  if ($P.mode -eq 'press' -or $P.mode -eq 'focus') {
    $cur = $el
    for ($i = 0; $i -lt 6 -and $cur; $i++) {
      try {
        $pat = $cur.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        if ($P.mode -eq 'press' -and $pat) { $pat.Invoke(); Emit @{ ok = $true; method = 'invoke'; role = (RoleName $cur.Current.ControlType); title = $cur.Current.Name } }
      } catch {}
      try { if ($P.mode -eq 'focus') { $cur.SetFocus(); Emit @{ ok = $true; method = 'focus'; role = (RoleName $cur.Current.ControlType); title = $cur.Current.Name } } } catch {}
      try { $cur = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($cur) } catch { $cur = $null }
    }
    Emit @{ ok = $false; error = 'ax-action-failed' }
  }
  $cur = $el
  for ($i = 0; $i -lt 6 -and $cur; $i++) {
    try {
      $vp = $cur.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
      if ($vp -and -not $vp.Current.IsReadOnly) { $vp.SetValue([string]$P.value); Emit @{ ok = $true; method = 'set-value-at'; role = (RoleName $cur.Current.ControlType) } }
    } catch {}
    try { $cur = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($cur) } catch { $cur = $null }
  }
  Emit @{ ok = $false; error = 'no-editable-at-point' }
}

function Send-Key([string]$spec, [int64]$hWnd, [int]$targetPid) {
  $parts = $spec.ToLower().Split('+')
  $key = $parts[$parts.Length - 1]
  $map = @{ 'enter'=13; 'return'=13; 'tab'=9; 'esc'=27; 'escape'=27; 'space'=32; 'backspace'=8; 'delete'=46;
    'left'=37; 'up'=38; 'right'=39; 'down'=40; 'home'=36; 'end'=35; 'pageup'=33; 'pagedown'=34;
    'f1'=112; 'f2'=113; 'f3'=114; 'f4'=115; 'f5'=116; 'f6'=117; 'f7'=118; 'f8'=119; 'f9'=120; 'f10'=121; 'f11'=122; 'f12'=123 }
  $vk = 0
  if ($map.ContainsKey($key)) { $vk = $map[$key] }
  elseif ($key.Length -eq 1) { $vk = [int][char]::ToUpper($key[0]) }
  else { return $false }
  $mods = @()
  for ($i = 0; $i -lt $parts.Length - 1; $i++) {
    switch ($parts[$i]) { 'ctrl' { $mods += 17 } 'control' { $mods += 17 } 'shift' { $mods += 16 } 'alt' { $mods += 18 } 'win' { $mods += 91 } 'cmd' { $mods += 17 } }
  }
  if ($mods.Count -gt 0) {
    foreach ($m in $mods) { [AstraWin]::keybd_event([byte]$m, 0, 0, [UIntPtr]::Zero) }
    [AstraWin]::keybd_event([byte]$vk, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 25
    [AstraWin]::keybd_event([byte]$vk, 0, 2, [UIntPtr]::Zero)
    foreach ($m in ($mods | Select-Object -Reverse)) { [AstraWin]::keybd_event([byte]$m, 0, 2, [UIntPtr]::Zero) }
  } else {
    [AstraWin]::PostMessage([IntPtr]$hWnd, 0x0100, [IntPtr]$vk, [IntPtr]::Zero) | Out-Null
    Start-Sleep -Milliseconds 25
    [AstraWin]::PostMessage([IntPtr]$hWnd, 0x0101, [IntPtr]$vk, [IntPtr]::Zero) | Out-Null
  }
  return $true
}

if ($P.mode -eq 'key') {
  if (-not $winId) { Emit @{ ok = $false; error = 'no-target-window' } }
  $ok = Send-Key $P.key $winId $targetPid
  Emit @{ ok = [bool]$ok; method = 'key'; key = $P.key; pid = $targetPid; error = $(if ($ok) { '' } else { 'unknown-key' }) }
}

if ($P.mode -eq 'scroll') {
  if (-not $winId) { Emit @{ ok = $false; error = 'no-target-window' } }
  $cx = [int]($winBounds.x + $winBounds.w / 2); $cy = [int]($winBounds.y + $winBounds.h / 2)
  if ($P.at) { $xy = $P.at.Split(','); $cx = [int]$xy[0]; $cy = [int]$xy[1] }
  $dir = $P.scroll.ToLower(); $delta = 120 * [Math]::Max(1, [Math]::Min(50, [int]$P.amount))
  if ($dir -eq 'up') { $delta = $delta } elseif ($dir -eq 'down') { $delta = -$delta } else { $delta = -$delta }
  # WM_MOUSEWHEEL: wParam 高 16 位为 delta；lParam 为屏幕坐标
  $wp = [IntPtr]((([int]$delta -band 0xFFFF) -shl 16))
  $lp = [IntPtr]((($cy -band 0xFFFF) -shl 16) -bor ($cx -band 0xFFFF))
  for ($i = 0; $i -lt [Math]::Min(10, [Math]::Max(1, [int]$P.amount)); $i++) {
    [AstraWin]::PostMessage([IntPtr]$winId, 0x020A, $wp, $lp) | Out-Null
    Start-Sleep -Milliseconds 20
  }
  Emit @{ ok = $true; method = 'scroll'; direction = $dir; amount = $P.amount; pid = $targetPid }
}

function ToClient([int64]$hWnd, [int]$sx, [int]$sy) {
  $pt = New-Object AstraWin+POINT; $pt.X = $sx; $pt.Y = $sy
  [AstraWin]::ScreenToClient([IntPtr]$hWnd, [ref]$pt) | Out-Null
  return ((($pt.Y -band 0xFFFF) -shl 16) -bor ($pt.X -band 0xFFFF))
}

if ($P.mode -eq 'bg-click') {
  if (-not $winId) { Emit @{ ok = $false; error = 'no-target-window' } }
  $xy = $P.click.Split(','); if ($xy.Count -ne 2) { Emit @{ ok = $false; error = 'bad-point' } }
  $lp = ToClient $winId ([int]$xy[0]) ([int]$xy[1])
  $down = 0x0201; $up = 0x0202
  if ($P.button -eq 'right') { $down = 0x0204; $up = 0x0205 }
  $cnt = [Math]::Max(1, [Math]::Min(3, [int]$P.count))
  for ($i = 0; $i -lt $cnt; $i++) {
    [AstraWin]::PostMessage([IntPtr]$winId, $down, [IntPtr]1, [IntPtr]$lp) | Out-Null
    Start-Sleep -Milliseconds 30
    [AstraWin]::PostMessage([IntPtr]$winId, $up, [IntPtr]0, [IntPtr]$lp) | Out-Null
    Start-Sleep -Milliseconds 45
  }
  Emit @{ ok = $true; method = 'bg-click'; button = $P.button; count = $cnt; pid = $targetPid }
}

if ($P.mode -eq 'bg-drag') {
  if (-not $winId) { Emit @{ ok = $false; error = 'no-target-window' } }
  $v = $P.drag.Split(','); if ($v.Count -ne 4) { Emit @{ ok = $false; error = 'bad-drag-points' } }
  $fx=[double]$v[0]; $fy=[double]$v[1]; $tx=[double]$v[2]; $ty=[double]$v[3]
  $lp0 = ToClient $winId ([int]$fx) ([int]$fy)
  [AstraWin]::PostMessage([IntPtr]$winId, 0x0201, [IntPtr]1, [IntPtr]$lp0) | Out-Null
  Start-Sleep -Milliseconds 40
  for ($i = 1; $i -le 14; $i++) {
    $t = $i / 14.0; $x = [int]($fx + ($tx-$fx)*$t); $y = [int]($fy + ($ty-$fy)*$t)
    $lp = ToClient $winId $x $y
    [AstraWin]::PostMessage([IntPtr]$winId, 0x0200, [IntPtr]1, [IntPtr]$lp) | Out-Null
    Start-Sleep -Milliseconds 16
  }
  $lp1 = ToClient $winId ([int]$tx) ([int]$ty)
  [AstraWin]::PostMessage([IntPtr]$winId, 0x0202, [IntPtr]0, [IntPtr]$lp1) | Out-Null
  Emit @{ ok = $true; method = 'bg-drag'; pid = $targetPid }
}

# dump
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $targetPid)
$appEl = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
if (-not $appEl) { Emit @{ ok = $false; error = 'app-not-running'; app = $proc.ProcessName; pid = $targetPid } }
try { $all = $appEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) } catch { $all = @() }
$inter = New-Object System.Collections.ArrayList
$statics = New-Object System.Collections.ArrayList
$seen = @{}
$staticCount = 0
$count = 0
$inExplicitWindow = ($P.window -and $P.window.ToLower() -ne 'auto' -and $sel)
foreach ($el in $all) {
  if ($count -ge 4500) { break }
  $count++
  try {
    $ct = RoleName $el.Current.ControlType
    if ($ct -in @('Pane','Group','Custom','Window','TitleBar','MenuBar','ScrollBar','Thumb','ToolBar','Header','HeaderItem','Separator','Image')) { continue }
    $name = [string]$el.Current.Name
    $val = ''
    try { $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); if ($vp) { $val = [string]$vp.Current.Value } } catch {}
    $ph = ''
    try { $hp = $el.GetCurrentPattern([System.Windows.Automation.HelpTextProperty]) } catch {}
    if (-not $name -and -not $val) { continue }
    $b = $el.Current.BoundingRectangle
    if ($b.IsEmpty -or $b.Width -lt 4 -or $b.Height -lt 4) { continue }
    if ($inExplicitWindow) {
      if ($b.Right -lt $winBounds.x -or $b.Left -gt ($winBounds.x + $winBounds.w) -or $b.Bottom -lt $winBounds.y -or $b.Top -gt ($winBounds.y + $winBounds.h)) { continue }
    }
    $key = "$ct|$($name.Substring(0,[Math]::Min(60,$name.Length)))|$($val.Substring(0,[Math]::Min(50,$val.Length)))|$([int]$b.X)|$([int]$b.Y)|$([int]$b.Width)|$([int]$b.Height)"
    if ($seen.ContainsKey($key)) { continue }
    $seen[$key] = $true
    $isStatic = $ct -in @('Text','ListItem','DataItem','TreeItem','Table','List','Group')
    if ($isStatic -and $staticCount -ge 40) { continue }
    $item = [ordered]@{
      role = $ct; title = $name.Substring(0, [Math]::Min(70, $name.Length));
      x = [int]$b.X; y = [int]$b.Y; w = [int]$b.Width; h = [int]$b.Height;
      interactive = ($ct -in $interactive);
      enabled = [bool]$el.Current.IsEnabled; focused = [bool]$el.Current.HasKeyboardFocus;
    }
    if ($val -and $val -ne $name) { $item.value = $val.Substring(0, [Math]::Min(120, $val.Length)) }
    $autoId = [string]$el.Current.AutomationId; if ($autoId) { $item.id = $autoId.Substring(0, [Math]::Min(40, $autoId.Length)) }
    if ($ct -in $textRoles -or $ct -eq 'ComboBox') { $item.editable = $true }
    if ($isStatic) { [void]$statics.Add($item); $staticCount++ } else { [void]$inter.Add($item) }
  } catch {}
}
$elements = @()
$elements += @($inter | Select-Object -First $P.maxNodes)
$remain = [Math]::Max(0, $P.maxNodes - $elements.Count)
if ($remain -gt 0) { $elements += @($statics | Select-Object -First $remain) }
Emit @{ ok = $true; app = $proc.ProcessName; bundleId = $proc.ProcessName; pid = $targetPid; active = $isActive; trusted = $true; elements = $elements; screen = @{ w = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width; h = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height }; screens = (Get-Screens); window = $winBounds; windowId = $winId; windows = $wins }
`;

function runPs(script) {
  // Windows 命令行上限约 32KB，大型 UIA 脚本用 -EncodedCommand 会 ENAMETOOLONG；
  // 改为写入临时 .ps1（带 BOM 保证 PowerShell 5.1 正确识别 UTF-8）后用 -File 执行。
  const tmp = path.join(os.tmpdir(), `astra-uia-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
  try {
    fs.writeFileSync(tmp, '\ufeff' + script, 'utf8');
    return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmp], {
      encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    });
  } catch (e) {
    return { error: e };
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
}
const r = runPs(ps);
if (r.error) {
  process.stdout.write(JSON.stringify({ ok: false, error: 'uia-helper-failed', detail: String(r.error.message || r.error) }));
  process.exit(0);
}
const out = String(r.stdout || '').trim();
if (out) process.stdout.write(out.split(/\r?\n/).pop());
else process.stdout.write(JSON.stringify({ ok: false, error: 'uia-helper-empty', detail: String(r.stderr || '').slice(0, 300) }));
