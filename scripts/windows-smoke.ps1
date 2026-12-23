param(
  [switch]$Ci,
  [switch]$Interactive,
  [int]$Port = 3217
)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$root = Split-Path -Parent $PSScriptRoot
$report = [ordered]@{ schemaVersion = 1; platform = 'windows'; arch = $env:PROCESSOR_ARCHITECTURE; os = [System.Environment]::OSVersion.VersionString; startedAt = (Get-Date).ToString('o'); ci = [bool]$Ci; interactive = [bool]$Interactive; checks = @() }
$script:failed = 0
function Add-Check([string]$Name, [bool]$Ok, [string]$Detail, [bool]$Required = $true) {
  $script:report.checks += [ordered]@{ name = $Name; ok = $Ok; required = $Required; detail = $Detail; at = (Get-Date).ToString('o') }
  if (-not $Ok -and $Required) { $script:failed += 1 }
  $mark = if ($Ok) { 'PASS' } elseif ($Required) { 'FAIL' } else { 'WARN' }
  Write-Output ("[{0}] {1}: {2}" -f $mark, $Name, $Detail)
}
function Invoke-Api([string]$Method, [string]$Path, $Body) {
  $uri = "http://127.0.0.1:$Port$Path"
  $json = $null
  if ($null -ne $Body) { $json = $Body | ConvertTo-Json -Depth 12 -Compress }
  return Invoke-RestMethod -Method $Method -Uri $uri -ContentType 'application/json; charset=utf-8' -Body $json -TimeoutSec 90
}

Add-Check 'Windows platform' ($env:OS -eq 'Windows_NT') "OS=$($env:OS); ARCH=$($env:PROCESSOR_ARCHITECTURE)"
$node = & node --version 2>$null
Add-Check 'Node runtime' ($LASTEXITCODE -eq 0) "node=$node"
$pkg = Get-Content -Raw -Encoding UTF8 (Join-Path $root 'package.json') | ConvertFrom-Json
Add-Check 'UTF-8 project metadata' ($pkg.name -eq 'astra-workbench') "name=$($pkg.name); version=$($pkg.version)"
Add-Check 'UTF-8 Chinese source' ((Get-Content -Raw -Encoding UTF8 (Join-Path $root 'server.js')) -match '工作台') 'server.js 中文读取正常'

# 编译助手产物完整性：构建前 src 下应已有 exe（冒烟先于打包跑；缺 exe 记 WARN，打包阶段有硬门禁）
$sttHelper = Join-Path $root 'src\astra-stt-win.exe'
$screenHelper = Join-Path $root 'src\astra-win-helper.exe'
Add-Check 'STT helper binary' (Test-Path $sttHelper) "astra-stt-win.exe 存在=$((Test-Path $sttHelper)); 大小=$((Get-Item $sttHelper -ErrorAction SilentlyContinue).Length) 字节" $false
Add-Check 'Screen helper binary' (Test-Path $screenHelper) "astra-win-helper.exe 存在=$((Test-Path $screenHelper)); 大小=$((Get-Item $screenHelper -ErrorAction SilentlyContinue).Length) 字节" $false

$serverProcess = $null
$alive = $false
try { $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/info" -TimeoutSec 2; $alive = $true } catch {}
if (-not $alive) {
  $env:PORT = "$Port"
  $serverProcess = Start-Process -FilePath node -ArgumentList 'server.js' -WorkingDirectory $root -PassThru -WindowStyle Hidden
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    try { $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/info" -TimeoutSec 2; $alive = $true; break } catch {}
  }
}
Add-Check 'Local service startup' $alive "http://127.0.0.1:$Port/api/info"
if ($alive) {
  try {
    $info = Invoke-Api GET '/api/info' $null
    Add-Check 'Service metadata' ($info.platform -eq 'win32') "platform=$($info.platform); version=$($info.version)"
    $tools = Invoke-Api GET '/api/tools' $null
    $projectTool = @($tools.tools | Where-Object { $_.name -eq 'project_analyze' }).Count -eq 1
    Add-Check 'Unified tool schema' ($tools.schemaVersion -eq 1 -and $projectTool) "tools=$(@($tools.tools).Count); project_analyze=$projectTool"
    $cn = Invoke-Api POST '/api/tool' @{ name = 'run_command'; args = @{ command = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new(`$false); Write-Output '中文乱码测试：Astra 工作台'"; timeout = 15 }; workspace = $root }
    $cnText = [string]$cn.result
    Add-Check 'Chinese command output' ($cnText -match '中文乱码测试') $cnText.Substring(0, [Math]::Min(220, $cnText.Length))
    $pointer = Invoke-Api POST '/api/tool' @{ name = 'window_active'; args = @{}; workspace = $root }
    $pointerText = [string]$pointer.result
    Add-Check 'Mouse interface' (-not $pointer.error -and $pointerText -match '鼠标位置') $pointerText
    $windows = Invoke-Api POST '/api/tool' @{ name = 'run_command'; args = @{ command = 'node src/uia-win.js --list-apps'; timeout = 30 }; workspace = $root }
    $windowsText = [string]$windows.result
    Add-Check 'UIA window enumeration' (-not $windows.error -and $windowsText -match 'exit_code: 0' -and $windowsText -match '"ok"\s*:\s*true' -and $windowsText -match '"apps"') $windowsText.Substring(0, [Math]::Min(300, $windowsText.Length))
    $diag = Invoke-Api GET '/api/diagnostics?deep=1' $null
    Add-Check 'Real screenshot' ($diag.checks.screenshot.ok -eq $true -and $diag.checks.screenshot.bytes -gt 1000) "bytes=$($diag.checks.screenshot.bytes); error=$($diag.checks.screenshot.error)"
    Add-Check 'Screen/multi-display metrics' ($diag.checks.screenSize.ok -eq $true) ($diag.checks.screenSize.value | ConvertTo-Json -Compress)
    $ocrTool = @($tools.tools | Where-Object { $_.name -eq 'ocr_image' }).Count -eq 1
    Add-Check 'OCR interface registered' $ocrTool 'ocr_image 已注册；真实 OCR 在交互验收中识别截图文字'
    $keyboard = @($tools.tools | Where-Object { $_.name -eq 'key_press' }).Count -eq 1
    Add-Check 'Keyboard interface registered' $keyboard 'key_press 已注册；不在 CI 中发送破坏性按键'
  } catch {
    Add-Check 'API smoke execution' $false $_.Exception.Message
  }
}

try {
  Add-Type -AssemblyName System.Speech -ErrorAction Stop
  $recognizers = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
  Add-Check 'Windows speech engine' ($null -ne $recognizers) "System.Speech 可加载；识别器=$(@($recognizers).Count)；WinRT 回退由应用运行时启用" ($false -eq $true)
} catch { Add-Check 'Windows speech engine' $false $_.Exception.Message $false }

if ($Interactive) {
  Add-Check 'Interactive microphone reminder' $true '请手动对麦克风说“打开记事本”，确认识别文本与收音状态；再测试一次记事本输入与关闭（不要保存）' $false
  Add-Check 'Interactive OCR reminder' $true '请在 Skydive 对记事本文字执行 OCR/click_text，并测试窗口移动后的坐标复核' $false
}
$report.finishedAt = (Get-Date).ToString('o')
$report.passed = ($script:failed -eq 0)
$outDir = Join-Path $root 'dist/smoke'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$outPath = Join-Path $outDir 'windows-smoke.json'
$report | ConvertTo-Json -Depth 12 | Set-Content -Encoding UTF8 $outPath
Write-Output "Report: $outPath"
if ($serverProcess -and -not $serverProcess.HasExited) { Stop-Process -Id $serverProcess.Id -Force }
if ($script:failed -gt 0) { exit 1 }
