# Astra Bridge · OpenSkydive 风格的本地电脑操作 MCP 服务（v0.4.0）

参考 [OpenSkydive.bot](https://openskydive.bot) 实现：把 Astra 工作台的屏幕读取、无障碍控件树和键鼠能力封装成一个**独立运行的本地 MCP 服务**，供任意支持 MCP 的 Agent 接入——Claude Code、WorkBuddy、豆包工作、DeepSeek Harness、TRAE、Cursor、VS Code 等。

核心思路和 OpenSkydive 一致：**一次意图、一次调用**。Bridge 现在提供 41 个 MCP 工具（保留 `observe / act / control`，包含 `computer_* / window_* / session_* / overlay_*` 与细粒度 `screen_* / mouse_* / keyboard_* / element_* / session_*`、`computer_batch`）：

| 工具 | 作用 |
| --- | --- |
| `observe` | 读取目标应用：多窗口/多屏信息、去重且「可交互控件优先」的控件树、窗口截图、可选截图 OCR（返回带整屏坐标的 `ocr_boxes`）。传 `app` 可后台读取指定应用，不切换前台。 |
| `act` | 一次提交完整操作计划（`steps` 数组）：click / double_click / right_click / click_text / type / key / scroll / drag / wait / wait_for / open_app / activate / verify。本机逐步执行、每步本地刷新校验，最后只返回一次汇总。 |
| `control` | 全局控制：`status` 查看运行状态、`stop` 全局停止（拒绝后续 act）、`resume` 恢复、`cancel` 取消当前操作。 |

## v0.2.0 新增能力（14 项优化）

1. **AX/UIA 首读为空自动重试 + OCR 降级**：控件树首次为空时按 0/150/300ms 重试 3 次；仍为空则标记 `incomplete: true` 并自动截图 + OCR 返回 `ocr_boxes`，给出提示。
2. **全局操作锁与互斥排队**：同一时刻只执行一个 `act`，其他请求排队（默认最多等 30s，可用 `lock_timeout_ms` 调整）；`cancel` 可立即中止正在执行的动作与 `wait_for`；`stop` 全局停止，`resume` 恢复。
3. **条件等待与校验重试**：新增 `{ "type": "wait_for", ... }` 步骤（`element_exists` / `element_gone` / `contains` / `not_contains` / `ocr_contains` / `ocr_not_contains` / `window_changed` / `screenshot_changed` / `min_elements` / `element_attr` / `focused_title` / `pixel_diff`，支持 `timeout_ms` 与 `interval_ms`）；每步 `verify` 带超时重试（顶层 `verify_timeout_ms`）。
4. **OCR 坐标化与按文字点击**：`observe` 传 `ocr: true` 后返回每个 OCR 文字的整屏坐标 `x/y/w/h/cx/cy`；`act` 可直接 `{ "type": "click_text", "text": "登录" }`（或 `ocr_text`），未预先 OCR 时会自动截图识别。
5. **安全与审计**：`data/bridge-config.json` 管理 `enabled / read_only / require_approval / host / port / token / audit_max_mb`；`data/bridge-audit.log` 记录 observe / act / control / config（不记录输入正文），超限自动轮转 `.1`；`read_only` 只允许 verify / wait / wait_for / dry_run；`require_approval` 会拦截危险动作（`cmd/ctrl+q/w`、`alt+f4` 等）并要求 `approve: true`；支持 Token（`Authorization: Bearer` 或 `x-astra-token`）。
6. **后台动作补齐**：macOS 后台支持双击（单击定向 + AXPress x2 回退）、右键、拖拽（`CGEvent.postToPid`，不移动真实指针）；`type` 支持 `mode: replace | append | clear`，后台优先 `AX set-value`，失败自动回退「保存剪贴板 → 粘贴 → 恢复剪贴板」；Windows 走 UIA/剪贴板对齐。
7. **多窗口 / 多显示器 / 隐藏窗口**：`observe` 返回 `windows`（含隐藏窗口）、`screens`；`observe` / `act` 可传 `window`（窗口序号、窗口 id、标题片段，或 `list` 仅列窗口）；Windows 同样支持窗口枚举与指定。
8. **控件树更干净**：可交互控件优先排序、按属性去重；`interactive_only: true` 只返回可交互控件；`fields` 裁剪返回字段；新增 `interactive / value / placeholder / enabled / focused / editable` 字段（禁用、聚焦、可编辑状态一目了然）。
9. **输入精细模式与输入后校验**：`type` 的 `mode: replace | append | clear`；`expect_text` / `verify_input` 在输入后校验控件值（默认只警告 `input_verified`，`strict_input_verify: true` 才判失败）。
10. **校验增强与失败诊断**：校验支持截图 `hash` 对比（`screenshot_changed` / `pixel_diff`）、OCR 断言（`ocr_contains` / `ocr_not_contains`）、元素属性断言（`element_attr: { title/role/value/enabled/..., equals/contains/truthy }`）与 `focused_title`；失败时自动附最新控件树前 12 条、当前窗口和诊断截图（`include_diagnostics` 默认开启）。
11. **MCP 协议完善**：支持 `notifications/progress` 进度通知（请求带 `_meta.progressToken`）、`notifications/cancelled` 实时取消、会话上限 32 / 30 分钟空闲清理、`DELETE /mcp` 清理会话、`capabilities.tools.listChanged: true`、POST 与 GET 的 Streamable HTTP SSE；stdio 通知即时处理、请求并发。
12. **Windows UIAutomation 对齐**：新增 `src/uia-win.js`（PowerShell + UIAutomationClient），`--status / --list-apps / --windows / --geometry / --activate / --press / --focus / --set-value / --key / --scroll / --bg-click / --bg-drag`，与 macOS AX helper 参数对齐；后台点击/拖拽走 PostMessage。
13. **设置界面**：Astra 工作台「设置 → Astra Bridge」页签可直接查看状态/权限检查、开关启用/只读/审批、改端口与 Token、保存并自动重启、停止/恢复/取消、复制各 Agent HTTP/stdio 配置、查看审计日志。
14. **Skydive 统一**：Skydive 的「后台静默」模式优先复用 Bridge 的 `act` 引擎（定位、AX/UIA、定向事件、校验），Bridge 不可用时自动回退原有工具。


## v0.4.0 新增能力（细粒度工具集）

| 分类 | 新增工具 |
| --- | --- |
| 屏幕感知 | `screen_capture_region`、`screen_ocr`、`screen_find`、`screen_wait_for_change` |
| 鼠标控制 | `mouse_move`、`mouse_click`、`mouse_scroll`、`mouse_drag` |
| 键盘控制 | `keyboard_type`、`keyboard_hotkey` |
| 元素控制 | `element_click`、`element_set_value` |
| 会话控制 | `session_set_mode`、`session_pause`、`session_resume`、`session_get_status`（`session_status` 别名） |
| 组合批处理 | `computer_batch`（支持 `steps` 或 `actions` 数组） |

- `session_pause` 暂停期间拒绝 `observe/act`（`session-paused`），`session_resume` 恢复且暂停时长不计入 `max_duration_ms`。
- `mouse_move` 使用整屏坐标；macOS 通过 CoreGraphics 事件移动系统指针，Windows 通过 `Cursor.Position`。
- 全部细粒度键鼠工具仍受 Watch/Guide 会话只读限制，并共享 Skydive 的全局停止/审计。

## v0.3.0 新增能力（Computer Use 需求文档 v0.1）

| 分类 | 新增工具 |
| --- | --- |
| 组合工具 | `computer_observe`（= observe）、`computer_act`（= act）、`computer_wait`、`computer_verify`、`computer_guide` |
| 窗口管理 | `window_list`、`window_focus`、`window_resize`、`window_move` |
| 会话与安全 | `session_start`、`session_status`、`session_stop`、`session_history` |
| 通用标注层 | `overlay_highlight`、`overlay_circle`、`overlay_rectangle`、`overlay_arrow`、`overlay_text`、`overlay_pointer`、`overlay_spotlight`、`overlay_clear` |

- `session_start` 支持 `mode: act | watch | guide`、`allowed_apps`、`allowed_windows`、`max_duration_ms`、`max_actions`、`approval_callback_url`；watch/guide 会话强制禁止键鼠输入，超出预算/时长自动停止，停止后拒绝后续操作直到新会话。
- 危险步骤审批：配置 `approval_callback_url` 时 POST `{session_id, mode, dangerous_steps, steps}` 并等待 `{approved:true|false}`；未配置仍返回 `needs-approval`。
- 隐私保护：`observe` 默认 `redact_passwords: true`，密码类控件值替换为 `••••••`，与其重叠的 OCR 框丢弃，含密码控件时截图隐藏；返回文本包含 `untrusted_content` 提示，明确屏幕内容只是数据。
- 性能统计：`session_status` 返回 `timings.observe / act / overlay` 的 `p50_ms / p95_ms / avg_ms`。
- `overlay_*` 通过 Astra 本地服务 `/api/overlay/annotate|clear` 与 Electron 透明叠加层联通；标注支持 `duration_ms` 自动消失，并在窗口聚焦/移动/切换目标时自动清除。独立运行 Bridge（没有 Astra 桌面应用）时返回 `overlay-unavailable`。
- 测试：`node bridge/test/features.js`（语义化工具、会话安全）与 `node bridge/test/smoke.js`。

## 快速开始

### 方式一：启动 Astra 工作台时自动启动（推荐）

启动 **Astra 工作台** 应用（桌面版或 `npm start`）后，Astra 本地服务会自动在 `http://127.0.0.1:18791/mcp` 启动 Astra Bridge。终端日志会打印 `✦ Astra Bridge 已自动启动`。

- 如果 Bridge 已经在运行，应用会检测到并直接复用，不会重复占用端口；
- 可在「设置 → Astra Bridge」里禁用自动启动 / 修改端口 / 开启只读或审批 / 设置 Token；
- 环境变量优先级更高：`ASTRA_NO_BRIDGE=1` 关闭自动启动，`ASTRA_BRIDGE_PORT=18792` 改端口，`ASTRA_BRIDGE_TOKEN=...` 改 Token。

### 方式二：脚本独立启动

```bash
cd astra-workbench
./start-bridge.command          # macOS 双击启动；Windows 用 start-bridge.bat
node bridge/bin/astra-bridge.js serve --port 18791   # 或 npm run bridge
node bridge/bin/astra-bridge.js doctor               # 权限/环境自检
```

macOS 首次使用需在「系统设置 → 隐私与安全性」给运行服务的终端 / Node / Astra 工作台勾选 **辅助功能** 和 **屏幕录制**，授权后重启服务。Windows 需在 PowerShell 可用 UIAutomation（系统自带）。

## CLI 子命令

```bash
node bridge/bin/astra-bridge.js serve [--port 18791] [--host 127.0.0.1]  # 启动 HTTP MCP 服务
node bridge/bin/astra-bridge.js stdio                                    # stdio 传输
node bridge/bin/astra-bridge.js doctor                                   # 自检
node bridge/bin/astra-bridge.js apps                                     # 列出运行中的应用/窗口
node bridge/bin/astra-bridge.js status                                   # 查看运行状态（含 busy/stopped/config）
node bridge/bin/astra-bridge.js stop [--reason "急停"]                   # 全局停止（拒绝后续 act）
node bridge/bin/astra-bridge.js resume                                   # 恢复执行
node bridge/bin/astra-bridge.js cancel [--reason "取消"]                 # 取消当前运行中的 act
node bridge/bin/astra-bridge.js audit [--limit 50]                       # 查看审计日志
node bridge/bin/astra-bridge.js config <client> [--write] [--stdio]      # 生成客户端配置
```

`status / stop / resume / cancel / audit` 默认访问本机运行中的 Bridge，自动携带配置里的 Token。

## HTTP 接口（本机）

| 接口 | 说明 |
| --- | --- |
| `POST /mcp` | MCP JSON-RPC（`Accept: text/event-stream` 时以 SSE 返回进度通知 + 结果）；`GET /mcp` 可建立 SSE 保活流或查看端点说明；`DELETE /mcp` 清理会话 |
| `GET /health` | 免 Token：版本、工具列表、`action` 状态、`config` 摘要、会话数、权限状态 |
| `GET /control/status` | 当前操作状态 |
| `POST /control/stop` / `resume` / `cancel` | 全局停止 / 恢复 / 取消当前操作 |
| `GET /audit?limit=50` | 读取审计日志 |
| `GET /config` / `POST /config` | 读取 / 修改配置（`enabled / read_only / require_approval / host / port / token / audit_max_mb`） |

## 接入各个 Agent

先确认服务已启动（`curl http://127.0.0.1:18791/health`）。也可在 Astra「设置 → Astra Bridge → 客户端接入」里选客户端一键复制配置。

### Claude Code

```bash
claude mcp add --transport http astra-bridge http://127.0.0.1:18791/mcp
# 或 stdio：
claude mcp add astra-bridge -- node "/你的绝对路径/astra-workbench/bridge/bin/astra-bridge.js" stdio
```

### TRAE / WorkBuddy / 豆包工作 / DeepSeek Harness / Cursor / 其它

HTTP（推荐，常驻共用）：

```json
{
  "mcpServers": {
    "astra-bridge": { "url": "http://127.0.0.1:18791/mcp" }
  }
}
```

stdio（客户端自己拉起进程）：

```json
{
  "mcpServers": {
    "astra-bridge": {
      "command": "node",
      "args": ["/你的绝对路径/astra-workbench/bridge/bin/astra-bridge.js", "stdio"]
    }
  }
}
```

若配置了 Token，HTTP 客户端请求需带 `Authorization: Bearer <token>`。`node bridge/bin/astra-bridge.js config <client>` 可输出对应配置（`claude-code / trae / workbuddy / 豆包工作 / deepseek / cursor / vscode / generic`）。

## 工具用法示例

### 1. observe（窗口列表 / 多屏 / 裁剪 / OCR）

```json
{ "app": "计算器", "include_screenshot": false, "list_windows": true }
{ "app": "Safari浏览器", "window": "文档", "interactive_only": true, "fields": ["role","title","value","enabled","focused","editable","x","y","w","h"] }
{ "app": "计算器", "include_screenshot": true, "ocr": true, "max_elements": 30 }
```

返回示例（节选）：

```text
observation_id: obs_0001
target: app="计算器" pid=1783 (后台，未切换前台)
window: x=285 y=439 w=230 h=408 windowId=6232
windows (1)：可把序号/窗口 id/标题片段传给 observe.window 或 act.window
[0] id=6232 "计算器" x=285 y=439 w=230 h=408
elements (23/23):
[9] Button desc="5" @(349,680) 48x48
[ocr:5] "8" 中心(373,651) 区域(365,643) 16x16
```

### 2. act（完整计划，含等待/OCR 点击/输入模式/校验）

```json
{
  "app": "计算器",
  "steps": [
    { "type": "wait_for", "contains": "0", "timeout_ms": 2000 },
    { "type": "click", "element": { "role": "Button", "title": "5" } },
    { "type": "key", "keys": "7" },
    { "type": "verify", "contains": "57" }
  ],
  "verify": true
}
```

OCR 按文字点击（未先 `observe ocr:true` 时会自动截图识别）：

```json
{ "app": "计算器", "steps": [ { "type": "click_text", "text": "8" } ] }
```

输入模式（replace / append / clear）与输入后校验：

```json
{
  "steps": [
    { "type": "type", "element": { "role": "TextArea" }, "text": "hello", "mode": "replace", "expect_text": "hello" },
    { "type": "type", "element": { "role": "TextArea" }, "text": " world", "mode": "append" }
  ]
}
```

危险动作审批：开启 `require_approval` 后，含 `cmd+q` / `cmd+w` / `ctrl+alt+delete` 等步骤会返回 `needs_approval`；确认后传入 `approve: true` 再执行。

### 步骤字段

| 字段 | 说明 |
| --- | --- |
| `type` | `click` / `double_click` / `right_click` / `click_text` / `type` / `key` / `scroll` / `drag` / `wait` / `wait_for` / `open_app` / `activate` / `verify` |
| `element` | 控件序号，或选择器 `{role, title}` / `{ocr_text}`；匹配时可交互控件优先、面积更小优先 |
| `ocr_text` / `click_text` | 按 OCR 文字匹配并点击（`click_text` 可直接 `text`） |
| `x` / `y` | 整屏坐标；`coord: "image"` 时按 `observe` 截图坐标换算（支持 offset/scale） |
| `mode` | `type` 输入模式：`replace`（默认）/ `append` / `clear` |
| `expect_text` / `verify_input` | 输入后在控件树中校验输入内容；默认只警告，`strict_input_verify: true` 判失败 |
| `keys` | 按键，如 `Return`、`Tab`、`Escape`、`cmd+c`、`cmd+shift+t`、`7` |
| `from_x/from_y/to_x/to_y` | `drag` 起终点（macOS/Windows 均支持后台定向拖拽） |
| `timeout_ms` / `interval_ms` | `wait_for` 超时（默认 5000）与轮询间隔（默认 180） |
| `background` | 单步覆盖后台/前台；macOS 默认后台、Windows 默认后台（UIA/PostMessage，失败可 `fallback_foreground: true`） |
| `verify` | 本步断言：`contains / not_contains / app / element_exists / element_gone / window_changed / min_elements / focused_title / ocr_contains / ocr_not_contains / screenshot_changed / pixel_diff / element_attr` |
| `dangerous` | 标记为危险动作，开启审批时需 `approve: true` |

顶层参数：`observation_id`、`app`、`window`、`background`、`fallback_foreground`、`dry_run`、`verify`、`verify_timeout_ms`、`settle_ms`、`stop_on_error`、`lock_timeout_ms`、`approve`、`include_screenshot`、`include_diagnostics`、`coord_space`、`max_elements`。

### 3. control

```json
{ "action": "status" }
{ "action": "stop", "reason": "急停" }
{ "action": "resume" }
{ "action": "cancel", "reason": "用户取消" }
```

## 安全配置与审计

- 配置文件：`<DATA_DIR>/bridge-config.json`（桌面 App 与 `npm start` 默认是项目 `data/` 目录；可用 `ASTRA_DATA_DIR` 覆盖），也可在「设置 → Astra Bridge」修改。
- 审计日志：`<DATA_DIR>/bridge-audit.log`（JSON Lines），记录时间、工具、应用、步骤类型、成功数、耗时、来源/客户端/Owner；不记录输入正文。超过 `audit_max_mb` 自动轮转为 `.1`。
- 只读模式：`read_only: true` 时只允许 verify / wait / wait_for 步骤与 `dry_run: true`，任何真实操作被拒绝（`code: read-only`）。
- 危险动作审批：`require_approval: true` 时检测 `step.dangerous`、`cmd/ctrl+q/w`、`alt+f4`、`ctrl+alt+delete`，未传 `approve: true` 返回 `needs_approval`。
- Token：`token` 非空或环境变量 `ASTRA_BRIDGE_TOKEN` 时，除 `/health` 外所有接口需要 `Authorization: Bearer <token>` 或 `x-astra-token`。

## 排错

```bash
node bridge/bin/astra-bridge.js doctor
node bridge/bin/astra-bridge.js status
node bridge/bin/astra-bridge.js audit --limit 20
curl http://127.0.0.1:18791/health
```

- **Accessibility / 屏幕录制未授权**：系统设置 → 隐私与安全性，勾选运行服务的终端 / Node / Astra 工作台并重启服务。
- **找不到应用名**：`apps` 查看准确名称（如 Calculator 的本地化名「计算器」），`app` 支持名称/bundle id 模糊匹配。
- **后台点击没反应**：目标控件可能不支持 AXPress，给该步骤加 `fallback_foreground: true` 或 `background: false`；也可先 `observe` 查看 `interactive` 标记。
- **多窗口选错**：先 `observe { list_windows: true }`，再用 `window` 传窗口序号/id/标题片段。
- **端口占用**：换 `--port 18792` 或设置里改端口并重启 Bridge。

## 自测

```bash
node bridge/test/smoke.js     # 39 项：3 工具/新 schema/control/stop-resume/只读/审批/审计/SSE progress/cancel/Token/stdio/配置
npm test                      # 工作台主测试套件（62 项）
```

冒烟测试使用隔离的临时数据目录，不会污染真实配置与审计日志，也不会移动鼠标或点击真实界面。

## 文件结构

```text
bridge/
├── bin/astra-bridge.js       # CLI：serve / stdio / doctor / apps / status / stop / resume / cancel / audit / config
├── lib/
│   ├── engine.js             # observe / act / control 引擎（AX/UIA + 多窗口 + OCR + 锁 + 校验 + 诊断）
│   ├── protocol.js           # MCP 工具 schema（observe/act/control）与 JSON-RPC 分发（progress/cancel）
│   ├── http-server.js        # HTTP MCP（Streamable JSON + SSE、会话管理、control/config/audit）
│   ├── stdio-server.js       # stdio MCP 服务（通知即时处理、并发请求）
│   ├── settings.js           # bridge-config.json 与 bridge-audit.log 读写/轮转
│   └── config.js             # 各 Agent 客户端配置生成
├── test/smoke.js             # 冒烟测试（39 项）
└── README.md
```

配套 helper：`src/ax-mac.swift`（macOS AX：后台点击/双击/右键/拖拽、窗口列表、多屏、控件去重与字段、`--window` 过滤）与 `src/uia-win.js`（Windows UIAutomation + PostMessage 后台输入，参数与 macOS 对齐）。


## v0.5.0 补充（需求文档 P0/P1/P2 对齐）

- MCP 工具由 41 个扩展到 **61** 个：新增 `screen_capture / screen_observe / screen_get_info / screen_wait_for / mouse_double_click / mouse_get_position / keyboard_press / window_active / window_set_state / window_tile / app_launch / list_apps / app_close / clipboard_read / clipboard_write / browser_tabs / data_transfer / working_context / session_get_history / session_request_confirmation`，`mouse_move` 支持 `duration_ms` 自然轨迹；
- `act` 新增强制焦点校验（`focus-changed`）、重要动作语义审批与 `confirmation_token`、跨进程共享运行时锁（`data/runtime-control.lock.json`，冲突返回 `runtime-busy`）；
- 截图与 OCR 临时文件用完即删，不落盘；
- 新增引擎方法：`windowActive / windowTile / windowState / appClose / clipboard / browserTabs / dataTransfer / workingContext / screenInfo / requestConfirmation`；
- 提供 OpenCode Skill 集成包：`skill/computer-use/SKILL.md` 与 `opencode.example.json`（启动命令 `node bridge/bin/astra-bridge.js stdio`）。

版本：Bridge **0.5.0**；`npm run bridge:test` 全部通过。
