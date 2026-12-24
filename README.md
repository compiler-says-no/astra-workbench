# Astra 工作台（astra-workbench）

一个跑在本机的「全能 Agent 工作台」：像 GPT-6.3 Astra 那样让模型**自己动手干活**——执行终端命令、读写本地文件、浏览目录、抓取网页、联网搜索，还能**直接控制屏幕**（截图、鼠标、键盘），回答**边生成边显示（流式输出）**。

底层不绑定单一厂商，支持 **Anthropic Claude、Google Gemini、DeepSeek、通义千问、Kimi、智谱 GLM、GitHub Copilot、OpenAI 及任意 OpenAI 兼容接口**，在界面里一键切换。

> 说明：这是一个独立实现的本地 Agent 应用，与 OpenAI 无关。模型能力取决于你接入的 LLM 与 Key。

---

## 一、它长什么样、能干什么

| 能力 | 说明 |
| --- | --- |
| 流式输出 | 模型回答逐字实时显示（三类协议均支持 SSE 流式，连工具调用参数也是流式拼装） |
| 对话式 Agent | 输入任务目标，模型自动规划并多轮调用工具，直到完成 |
| 终端命令 | `run_command`：macOS/Linux 用 bash，Windows 用 PowerShell |
| 文件读写 | `read_file` / `write_file` / `edit_file` / `list_dir` |
| 联网 | `web_fetch` 抓网页正文、`web_search` 关键词搜索（DuckDuckGo） |
| **屏幕控制** | `screenshot` 截屏/可选区域截图、`mouse_click` 点击/双击/右键、`mouse_drag` 拖拽、`type_text` 输入文字（支持中文）、`key_press` 快捷键、`scroll` 滚动、`wait` 等待；**按 Esc 可随时紧急停止** |
| 任务清单与规划 | `update_todos` 让模型维护分步任务清单，界面顶部实时显示进度，适合多步骤长任务 |
| 上下文压缩 | 对话过长时自动把较早内容压缩成摘要（阈值可配），避免超出模型窗口、丢目标 |
| 失败自动切换 | 主模型请求失败时自动按顺序换用其他已配好 Key 的模型重试（最多 3 个） |
| 用量统计 | 顶栏显示本次对话累计输入 / 输出 tokens（模型没返回用量时标注“估”）；在模型配置里填入输入/输出价格（元/百万 tokens）后，还会估算当前对话花费（如 `约 ¥0.0030`） |
| 按难度路由 | 设置里可指定一个「轻量任务模型」：新对话里简短、不涉及工具的小问题自动路由到它回答，其余复杂任务仍走主模型，省钱又省时 |
| 并行子 Agent | `spawn_subagents`：一次派发最多 4 个只读子 Agent 并行调研（各自可用读文件、列目录、联网搜索/抓取、读文档），最后汇总结果返回主 Agent |
| 屏幕文字识别（OCR） | `ocr_image` 对图片/截图做 OCR 识别文字；`screenshot` 传入 `ocr=true` 可在截图后顺便把屏幕上的文字读出来（macOS 用系统 Vision，Windows 用系统 OCR，Linux 需装 tesseract） |
| 文档读写 | `read_document` 读取 docx / xlsx / pptx / pdf / txt / md / html / csv 等；`create_document` 生成 docx / xlsx / md / html / pdf（macOS）等文档，覆盖前自动快照可撤销 |
| 浏览器自动化（可选） | 目录里装了 Playwright 后自动解锁 `browser_open` / `browser_click` / `browser_type` / `browser_screenshot` / `browser_close`，设置里会显示是否已启用；双击 `scripts/setup-browser` 一键安装。另内置 `open_url` 用系统默认浏览器打开网址 |
| 桌面化（PWA / 快捷方式） | 自带 `manifest.webmanifest` 与 Service Worker：在 Chrome / Edge 打开后地址栏右侧可点「安装 Astra 工作台」变成独立桌面应用；`scripts/install-desktop-shortcut` 可创建桌面快捷方式，加 `autostart` 参数还能开机/登录自启 |
| 项目记忆 | 工作目录下的 `AGENTS.md` 会作为长期记忆自动发给模型，可在设置里编辑保存 |
| 安全审批 | 「允许执行 / 本会话总是允许此工具 / 拒绝」；支持命令黑名单（命中直接禁止）与自动放行前缀；写文件/改文件前自动快照，可用 `undo_file` 还原 |
| 操作日志 | 每次工具调用记录到 `data/audit.log`，设置里可查看最近 50 条 |
| MCP 扩展 | 设置里填入本地 MCP Server（stdio）的 JSON 配置，自动把其工具暴露给模型 |
| 浏览器自动化（可选） | 目录里装了 Playwright 后自动解锁 `browser_open` / `browser_click` / `browser_type` / `browser_screenshot` / `browser_close`；另内置 `open_url` 用系统默认浏览器打开网址 |
| 附件与导出 | 输入框可添加图片（多模态模型会看图）和常见文本/代码文件；支持导出当前对话 Markdown / JSON；侧边栏可搜索历史对话 |
| 多模型切换 | 顶栏下拉框随时切换模型；同一连接下可点「拉取模型列表」获取该接口的所有可用模型（例如 GitHub Copilot 下的多个模型），保存后在顶栏按连接分组直接切换；每个模型可单独设置「是否支持图片输入」 |
| 本地隐私 | API Key、对话记录只保存在你本机浏览器（localStorage），服务只监听 127.0.0.1 且校验 Host/Origin 与 Content-Type，其他网页无法调用本机接口 |
| 工作目录 | 默认读写/执行都在你指定的工作目录，可在设置里改 |
| 数据边界披露 | 设置 →「数据边界」按运行模式列出哪些数据离开本机、发往哪里 |

### 数据边界（按运行模式）

服务只监听 `127.0.0.1` 并校验 Host / Origin / Content-Type，API Key 与对话记录只保存在本机浏览器。下表按运行模式列出可能被发送到外部的数据（设置 →「数据边界」同样可查）：

| 运行模式 | 离开本机的数据 | 发送去向 |
| --- | --- | --- |
| 模型与设置 / 自检 / 诊断 | 仅对已配置端点做连通探测，不发送屏幕或对话内容 | 仅本机 |
| 本地 Ollama（若配置） | 提示词、截图（如开启视觉）、文档文本 | `127.0.0.1` 或局域网地址，可完全离线 |
| 回合制 API（DeepSeek / 通义 / Kimi / GLM / OpenAI 兼容） | 对话文本、工具结果、按需截图（仅视觉模型）、文档片段 | 你填写的 Base URL |
| Anthropic Claude / Google Gemini | 同上，按各自协议发送 | 对应厂商官方接口 |
| GitHub Copilot（账号授权） | 对话文本与代码上下文；授权令牌只保存在本机 | GitHub Copilot 官方接口 |
| Skydive 语音（全双工） | 麦克风音频、周期性画面、控件树/DOM 文本 | 当前所选模型接口 |
| Astra Bridge 外部调用 | 外部客户端提交的指令与返回的屏幕/操作结果 | `127.0.0.1:18791`（可配 token 鉴权） |
| 联网搜索 / 抓网页 | 搜索关键词、目标 URL | DuckDuckGo / 目标网站 |

截图不落盘（临时文件用完即删）；含密码控件的截图不返回、密码值自动打码；可在工作区设置里开启「私有模式」进一步限制屏幕采集范围。数据边界由你在模型配置里选择的端点决定，本表仅作披露，不改动任何行为。

## 二、运行要求

- 只需要 **Node.js ≥ 18**（开发与测试环境为 Node 22），**零第三方依赖**，不需要 `npm install`。
- 跨平台：Windows / macOS / Linux 均可运行（屏幕控制支持 Windows、macOS 与 Linux X11；Linux 下需安装 `xdotool` 与 `import`/`scrot`，Wayland 仅只读观察、不注入输入）。

## 三、启动方式

### Windows
双击 `start.bat`，或在命令行执行：

```bat
cd astra-workbench
node server.js
```

### macOS / Linux
双击 `start.command`，或在终端执行：

```bash
cd astra-workbench
node server.js
```

启动后会自动打开浏览器访问 `http://127.0.0.1:3210`（端口占用时可设环境变量 `PORT=3300 node server.js`）。

## 四、第一次使用（3 步）

1. 点击左下角 **⚙ 模型与设置**，选中一个模型（默认已预置 DeepSeek / 通义千问 / Kimi / 智谱 GLM / Claude / Gemini）。
2. 填入对应平台的 **API Key**（模型名称和 Base URL 已预填，可自行修改），点 **测试连接** 看到「连接成功」，再点 **保存配置**。
3. 回到对话区，描述任务即可。例如：
   - 「截屏看看我现在的屏幕，告诉我有哪些窗口」
   - 「打开备忘录（或某个软件），把今天的日程记下来」
   - 「看看当前工作目录有哪些文件，总结项目结构」
   - 「写一个统计目录大小的 Python 脚本，保存并运行它」

### 预置模型与默认接口

| 预设 | 接口类型 | 默认 Base URL | 默认模型 | 默认图片输入 |
| --- | --- | --- | --- | --- |
| GitHub Copilot | GitHub Copilot（官方账号授权） | 官方接口（自动获取） | `gpt-6.3-astra` | 开 |
| DeepSeek | OpenAI 兼容 | `https://api.deepseek.com/v1` | `deepseek-flash` | 开 |
| 通义千问 | OpenAI 兼容 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen4-max` | 开 |
| Kimi | OpenAI 兼容 | `https://api.moonshot.cn/v1` | `kimi-k3.1-pro` | 开 |
| 智谱 GLM | OpenAI 兼容 | `https://open.bigmodel.cn/api/paas/v4` | `glm-5.4` | 开 |
| Anthropic Claude | Anthropic | `https://api.anthropic.com/v1` | `claude-sonnet-5-5` | 开 |
| Google Gemini | Gemini | `https://generativelanguage.googleapis.com/v1beta` | `gemini-4-carbon` | 开 |
| OpenAI | OpenAI 兼容 | `https://api.openai.com/v1` | `gpt-6.3-astra` | 开 |
| 自定义接口 | OpenAI 兼容 | `http://localhost:11434/v1` | 可填本地 Ollama 模型 | 关 |

模型名称、Base URL、最大输出 Tokens 都可以在设置里随时改，方便跟上各家新版本的迭代；旧版本保存的旧模型名（如 `deepseek-chat`、`qwen-plus`、`claude-sonnet-4-5`）打开新版本时会自动升级成上表的新名字。

### 接入 GitHub Copilot（GitHub 账号授权，无需本地代理）

GitHub Copilot 属于需要账号授权的云端服务（不是本地模型）：Astra 工作台内置 GitHub OAuth 设备授权流程，直接用你的 GitHub 账号登录，换取短效 Copilot Token 后访问官方 `api.githubcopilot.com` 接口，**不再需要安装 `copilot-api`、也不用启动 `localhost:4141` 本地代理**。

1. **订阅要求**：GPT-6.3 Astra 仅对 Copilot **Pro+ / Max / Business / Enterprise** 开放（Pro、Free、Student 选不到）；公司 Business / Enterprise 账号需要管理员在 Copilot 模型策略里启用该模型。若看不到这个模型，可先用 `gpt-6.2-astra` 或 Claude Sonnet 试。
2. **登录授权**：打开 ⚙「模型与设置 → 模型配置 → GitHub Copilot」（首次向导的模型页也支持），接口类型选 **GitHub Copilot（GitHub 账号授权）**，点「使用 GitHub 账号登录」，页面会显示 8 位验证码和「打开 GitHub 验证页面」按钮；在 GitHub 输入验证码并授权后，工作台会自动填入 GitHub 授权令牌并保存（令牌只保存在本机）。
3. **拉取模型并测试**：点「拉取模型列表」会从 Copilot 官方接口拉取你账号可用的模型（如 `gpt-6.3-astra`、`gpt-6.2-astra`、`claude-sonnet-4-6` 等），在下拉框选择或手动填写模型名，点「测试连接」看到 pong 后保存配置，顶部模型菜单即可切换使用。
4. 也可以手动粘贴已有的 GitHub Token（`ghu_…` / `ghp_…`）到「GitHub 授权令牌」输入框；如果令牌过期或切换账号，重新点「使用 GitHub 账号登录」即可。旧版本保存的 `localhost:4141` Copilot 配置打开新版本时会自动迁移为官方授权配置，继续使用旧本地代理的用户可以自行按「自定义接口」新建 OpenAI 兼容配置。

> 常见问题：
> - 提示「当前 GitHub 账号没有可用的 Copilot 权限（HTTP 403）」或「未开通 GitHub Copilot」：请确认浏览器登录的是已被分配 Copilot 席位的 GitHub 账号，并且该账号的 Copilot 订阅仍有效。
> - 提示「GitHub 授权已失效」：令牌过期或被撤销，重新点击「使用 GitHub 账号登录」。
> - 公司网络访问 GitHub 需要代理时，请确保系统/应用代理已配置；设备授权和 Copilot 官方接口都走 HTTPS。
> - `start-copilot.bat` / `start-copilot.command` 仅保留给仍想使用社区 `copilot-api` 本地代理的用户，官方授权接入不需要运行它们。

> **关于「图片输入」开关**：屏幕控制依赖模型「看图」。预置的最新模型（`gpt-6.3-astra`、`deepseek-flash`、`qwen4-max`、`kimi-k3.1-pro`、`glm-5.4`、`claude-sonnet-5-5`、`gemini-4-carbon` 等）都原生支持图片输入，保持勾选即可；如果换成不支持视觉的模型（如本地小模型），在设置里取消勾选该开关，截图只会以文字说明传给模型（能执行点击等操作，但模型看不到画面）。

## 五、屏幕控制的系统权限

- **Windows**：开箱即用，无需额外授权。注意：以管理员身份运行的窗口无法被普通权限的 Node 进程操作（需要的话用管理员身份启动本应用）。
- **macOS**：首次使用需要在「系统设置 → 隐私与安全性」里给运行本应用的终端（或 Node）开启两项权限：
  1. **屏幕录制** —— `screenshot` 截屏用；
  2. **辅助功能** —— 鼠标点击、键盘输入、滚轮用。
  未授权时工具会返回明确的报错和解决提示，不会静默失败。
- **Linux**：暂不支持屏幕控制，其余工具正常。

### 屏幕控制的实现细节

- 截图使用主显示屏；macOS 的 Retina 截图会被压缩到逻辑分辨率（如 2940×1912 → 1470×956，JPEG 约 200KB），保证**截图像素坐标 = 鼠标点击坐标**；Windows 声明 DPI 感知后截图与坐标都用物理像素，坐标同样一致，模型不需要自己换算。
- 截图以 base64 随工具结果发给模型：OpenAI 兼容接口转为 `image_url` 消息，Claude 放进 `tool_result` 的 image 块，Gemini 转为 `inlineData`。
- 文字输入走剪贴板粘贴（macOS `pbcopy`+⌘V，Windows `Set-Clipboard`+Ctrl+V），所以**会覆盖你当前的剪贴板内容**，支持中文、emoji 和换行。
- 快捷键语法：Mac 用 `cmd+space`、`cmd+shift+4`；Windows 用 `ctrl+c`、`alt+tab`、`shift+方向键` 等。

## 六、新功能怎么用（v0.4）

- **省钱路由**：⚙ 模型与设置 → 每个模型页填「输入价格 / 输出价格（元/百万 tokens）」→ 在下方「轻量任务模型」选一个便宜模型 → 保存。之后新对话里的简短闲聊/小问题会走轻量模型，复杂任务仍走主模型；顶栏用量会显示估算花费。
- **并行子 Agent**：直接对模型说「用 spawn_subagents 并行调研 A 和 B」之类的话即可；最多 4 个只读子 Agent 同时跑，耗时约为串行的 1/4。
- **OCR**：让模型调用 `ocr_image(path)`，或截屏时给 `screenshot` 传 `ocr=true`。macOS 首次会自动编译系统小工具（几秒钟，需 Xcode 命令行工具）；Windows 用系统自带 OCR（未实机验证）。
- **文档**：让模型调用 `read_document` / `create_document` 即可读写 docx、xlsx、pptx（读）、pdf、md、html 等；首次读取 PDF 时 macOS 会自动编译 PDFKit 小工具。
- **Playwright 浏览器自动化（可选）**：双击 `scripts/setup-browser.bat`（Windows）或 `scripts/setup-browser.command`（macOS），或手动在项目目录执行 `npm i playwright && npx playwright install chromium`，重启后设置里会显示「已启用」。
- **桌面化**：
  - PWA：用 Chrome / Edge 打开 `http://127.0.0.1:3210`，地址栏右侧点「安装 Astra 工作台」，即可从桌面/开始菜单独立窗口启动。
  - 快捷方式：双击 `scripts/install-desktop-shortcut.bat`（Windows）或 `.command`（macOS）在桌面创建快捷方式；命令行加 `autostart` 参数（如 `scripts\install-desktop-shortcut.bat autostart`）可同时加入开机/登录自启。Windows 会通过 `start-hidden.vbs` 后台运行服务并自动打开浏览器。

## 七、桌面安装包（Electron）

桌面版把界面、Chromium 和本地服务打包成一个独立应用，**不需要另外安装 Node.js**，双击即用；所有工具能力（屏幕控制、OCR、文档读写、子 Agent、MCP 等）与浏览器版完全一致。

| 安装包 | 适用系统 | 用法 |
| --- | --- | --- |
| `Astra-Workbench-<版本>-mac-arm64.dmg` | macOS（Apple 芯片 / M 系列）原生 | 打开 DMG，把「Astra 工作台」拖进「应用程序」。首次打开若提示未验证开发者：右键应用 → 打开。本包优先使用本机 Apple Development 证书签名（保留系统权限），未做苹果公证。Apple 芯片 Mac 请优先选这个包，**不需要 Rosetta**。 |
| `Astra-Workbench-<版本>-mac-x64.dmg` | macOS（Intel）原生 | 同上。若在 Apple 芯片 Mac 上安装本包，运行时由 **Rosetta** 转译（首次打开系统会提示安装 Rosetta，联网按提示确认即可）；Apple 芯片用户建议改用上面的 arm64 包。 |
| `Astra-Workbench-<版本>-win-x64-setup.exe` | Windows 10/11 x64 | 双击按向导安装到 `%LOCALAPPDATA%\Programs\Astra 工作台`，自动创建桌面与开始菜单快捷方式，可在「设置 → 应用」里卸载。SmartScreen 提示未知发布者时点「更多信息 → 仍要运行」。 |
| `Astra-Workbench-<版本>-win-x64-portable.zip` | Windows 10/11 x64 | 免安装版：解压后双击「Astra 工作台.exe」（文件夹里有使用说明）。 |

使用说明：

- 桌面版用内置窗口打开 `http://127.0.0.1:3210`；如果这个端口上已经有 Astra 服务在跑（例如浏览器版），会直接复用它。
- 桌面版的数据（对话、API Key、`AGENTS.md`、操作日志、文件备份）放在 Electron 用户目录：macOS 为 `~/Library/Application Support/Astra 工作台/data`（界面 localStorage 也在该目录下），Windows 为 `%APPDATA%\Astra 工作台\data`。**浏览器版和桌面版的 localStorage 不互通**，第一次用桌面版需要重新填一次 API Key。
- 桌面版本地服务仍只监听 `127.0.0.1`；GitHub Copilot 已改为应用内 GitHub 账号授权（官方接口），无需再单独启动 `copilot-api` 本地代理。
- 自己重新构建：
  ```bash
  npm install          # 安装 Electron 构建依赖；国内网络可前置 ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
  npm run build:mac    # 生成 macOS .dmg（只能在 macOS 上构建）
  npm run build:win    # 生成 Windows 便携 zip；本机有 makensis/NSIS 时同时生成 setup.exe
  npm run build:all    # macOS + Windows 都构建
  ```
- Windows 安装包提供 `scripts/windows-smoke.ps1` 真实环境检查：启动本地服务，验证中文、截图、UIA、语音入口与鼠标键盘接口；GitHub Actions 在 `windows-latest` 执行非交互检查并上传报告。ARM64 虚拟机的语音与键鼠仍需按 `docs/windows-smoke.md` 完成交互验收。
- 当前 Windows 包为 x64；macOS 同时出 `arm64`（Apple 芯片原生）与 `x64`（Intel 原生）两个 DMG。x64 包在 Apple 芯片 Mac 上需借助 Rosetta 运行（见 [Apple 官方说明](https://support.apple.com/zh-cn/102527)）；需要通用单包（universal，同时含两种架构）可在打包脚本把 packager `arch` 改为 `universal`，原生窗口模块已按 arm64 + x86_64 双架构编译。

## 八、Skydive 模式（v0.5 桌面端 · 一期 + 二期 + 三期 + 感知优化）

Skydive 模式参考 OpenAI Skydive 的"实时电脑操控"体验：输入目标后，AI 循环执行「截图看屏 → 视觉模型给出单个动作 → 立即点击/输入/滚动 → 再截图」，不再走逐条审批，并在屏幕上叠加动作光圈、悬浮控制条、全局急停快捷键，支持中途插话纠偏。**仅 Electron 桌面版可用**（浏览器版缺少叠加层和全局快捷键）。

### 启动即 SkyDive 待命模式（悬浮小图标 + 语音聆听）

- 桌面版启动后**主窗口不自动弹出**，屏幕顶部中央出现一个**悬浮小图标**（可按住拖动），并自动进入「待命聆听」状态（青色呼吸光环）：直接说出任务（例如「打开系统设置，把亮度调到一半」），语音识别成文字后会自动填入任务目标并开始执行，执行时小图标变为旋转光环、底部出现悬浮控制条；任务完成/停止后约 4.5 秒自动回到聆听状态（等待 TTS 播报结束，避免把播报当成新指令）。
- **单击小图标**：打开主窗口并弹出 Skydive 面板（SkyDriver 模式），可查看日志、预览、手动输入目标或调整选项。面板打开期间暂停后台聆听，关闭面板后恢复；运行中关闭面板**不会打断任务**（用控制条的停止/接管或快捷键急停），再点小图标可随时打开查看。
- **右键小图标**：打开面板、暂停/继续语音聆听、重置小图标位置、退出应用。语音不可用（没授权/无麦克风/系统不支持）时小图标变红，右键会显示原因，单击打开面板也会在状态栏提示。
- 后台聆听只在 macOS 上可用（系统语音识别）；Windows 下自动聆听会提示不支持，单击小图标改用打字，或右键暂停聆听。首次使用会自动请求「麦克风」「语音识别」权限，若点了拒绝请到「系统设置 → 隐私与安全性 → 麦克风 / 语音识别」允许后重启应用。
- 想恢复「启动直接显示主窗口」：设置环境变量 `ASTRA_SHOW_WINDOW=1` 再启动。

怎么用：

1. 打开桌面版 Astra 工作台，在设置里选一个**支持图片输入**的视觉模型（如 GitHub Copilot 的 `gpt-6.3-astra`、OpenAI 兼容视觉模型等），并确认「支持图片输入」为开启（没配置模型时，语音指令会打开面板并提示先配置）。
2. 启动后直接对着麦克风说出目标即可；也可以单击悬浮小图标（或顶栏光标小图标）打开面板，填写任务目标（例如「打开系统设置 → 显示器，把亮度调到 50%」），设置最大步数（默认 30），点「▶ 开始 Skydive」。
3. 开始后主窗口会自动隐藏/最小化让出屏幕；屏幕底部出现**悬浮控制条**（显示当前步数与动作，支持暂停/继续、停止、接管、输入/语音插话），每个动作前会在目标位置画出发光光圈、拖拽连线和动作标签。
4. 全局快捷键（仅 Skydive 运行期间生效）：**急停 `Ctrl/⌘ + Shift + Space`**，**暂停/继续 `Ctrl/⌘ + Shift + P`**。面板开着时任务结束会把主窗口拉回并保留本次日志与预览；语音后台执行时不弹主窗口，只收起控制条并恢复小图标聆听。

实现要点与边界：

- 快速循环由前端 `public/skydive.js` 驱动：主循环先读取控件树 / 浏览器 DOM / 主屏与前台窗口尺寸，按「截图策略」决定是否截图；需要看屏时优先截取**前台活动窗口区域**（只裁窗口、坐标自动加回整屏偏移，失败回退整屏），再把截图作为图片消息发给当前模型（`/api/llm/stream`，不写工具审计），要求模型只输出一个 JSON 动作（`click / double_click / right_click / drag / type / key / scroll / wait / open_app / click_text / see / say / ask / done`），解析后映射到现有屏幕控制工具执行。
- 主进程 `electron/main.js` 额外管理两个辅助窗口：全屏透明点击穿透的**叠加层**（`electron/overlay.html`）和底部**悬浮控制条**（`electron/controlbar.html`）；两者都开启内容保护，不会被 AI 自己的截图拍到；主窗口关闭后台节流（`backgroundThrottling:false`），最小化后循环仍全速运行。
- 运行中直接模拟鼠标键盘**不再逐条审批**，请务必在旁看护并记住急停快捷键；遇到登录、验证码、系统授权弹窗等仍需人工处理。
- 这是第三方模型的循环，速度和准确率取决于所选视觉模型与网络延迟，和 OpenAI 官方 Skydive 的端侧优化不在同一量级。

二期（语音）与三期（感知 + 批处理）已集成进同一面板：

- **语音输入目标 / 语音插话**：面板的「🎤 语音输入目标」「🎤 语音插话」按钮，以及悬浮控制条上的 🎤 按钮，调用 macOS 系统语音识别（本地小工具 `src/stt-mac.swift`，默认听 8 秒自动停止），首次使用系统会弹出「麦克风」「语音识别」授权；Windows 暂不支持内置语音识别，可在输入框打字。面板和悬浮条支持语音插话，AI 下一步会优先遵守。
- **语音播报**：可勾选「语音播报」，开始 / 完成 / 出错 / 收到插话时用系统 TTS 播报（`speechSynthesis`）。
- **OCR 文字定位 + `click_text`**：每步截图后调用 `/api/perception` 用系统 Vision OCR 输出文字及归一化坐标，模型可以直接输出 `{"action":"click_text","text":"保存"}`，由前端匹配文字中心并点击，不必猜像素坐标。可勾选关闭「OCR 文字定位」。
- **控件树（macOS 辅助功能 AX）**：每步读取前台应用的按钮 / 输入框 / 菜单等控件及屏幕坐标，注入提示词；控件坐标与截图坐标一致，可直接点击中心。非 macOS 自动跳过。可勾选关闭「控件树」。
- **批处理提速**：模型可一次返回 `{"actions":[...]}`（最多 5 个连续确定动作，如 点击输入框 → 输入文字 → 按 Enter），前端顺序执行，某步失败即中止本批剩余动作、下一步重新观察屏幕；收到插话/暂停/停止也会立即中止本批。

**v0.5 computer use 感知优化（P0 / P1 / P2 全部落地）**

- **去掉重复首帧截图**：进入循环前先把主窗口最小化并只完成一次最小化等待，不再「截图 → 最小化 → 再截图」；宏回放与快速通道也会在主窗口最小化后执行，避免操作落到 Astra 自己的窗口上。
- **感知分级、按需截图**：面板「截图策略」提供三档：`自动按需`（默认，控件树/DOM 已经有 ≥2 个可用控件时纯文本推理，不够或上一步失败/模型 `see` 时才截图）、`视觉模式`（每步都截图，兼容复杂界面）、`文本感知`（完全不截图，只靠控件树/DOM，未授予屏幕录制也能跑，只要求辅助功能权限）。模型在文字信息不足时可输出 `{"action":"see"}` 请求下一步截图；文本模式下会忽略 `see` 并提示切换模式。
- **只截活动窗口**：`ax-mac.swift` 增加主屏尺寸与前台应用 `AXFocusedWindow` 的整屏坐标；窗口面积 ≥320×220 且不超过主屏 92% 时只截窗口区域，OCR / 模型 / 控件树统一使用窗口局部坐标，执行点击/拖拽/`click_text`、动作光圈、坐标复核时自动加回整屏偏移；区域截图失败自动回退整屏。
- **截图缓存与变化检测**：用图片数据长度 + 首尾片段生成帧指纹，同尺寸、同窗口偏移、同指纹时复用上一步 OCR 结果，不重复跑 OCR；画面没变化时继续在上下文里提醒模型换方法。
- **输入后用控件树校验**：`type` 动作成功后异步读一次 AX 控件值，若输入内容已出现在控件 `value/title/desc` 中则确认生效，不再为了确认输入去截一张图；读不到时下一步才按需截图确认。
- **智能等待不轮询截图**：`wait` 改为轮询 `/api/perception`（AX 控件树签名 + 前台窗口 + 浏览器 DOM 签名），变化后稳定约 320ms 提前结束；没有 AX/DOM 的平台退回定时等待，不消耗截图。
- **权限降级**：文本感知模式与「纯文本模型 + 只用控件树」场景只要求辅助功能权限；自动/视觉模式才要求屏幕录制权限。
- **模式统计**：面板实时显示「步数 · 截图次数 · 未截图步数 · OCR 次数 · 复用次数 · 截图耗时 · 模型耗时 · AX 校验次数 · 宏步数」。
- **固定流程宏**：非快速通道、非回放、无失败的成功任务会把执行过的动作（点击记录整屏坐标，`click_text` 解析为坐标点击，输入/按键/滚动/打开应用/等待原样记录，最多 40 步）自动保存到 `localStorage` 的 `astra.sd.macros`（最多 30 条）；下次同一目标直接按宏回放，**不调用模型、不截图**；面板有「清空宏」按钮。高风险动作回放时仍会弹出确认。
- macOS 权限（遇到 `截图失败：could not create image from display` 就是这里没授权）：
  1. 完全退出「Astra 工作台」，打开「系统设置 → 隐私与安全性 → 屏幕录制」，把「Astra 工作台」的开关打开（**如果你是先在文件夹里双击 DMG 里的应用，请先把应用拖进「应用程序」再授权；从终端用 `npx electron .` 开发运行时，授权对象是「Electron」或终端**）。若列表里没有，点列表下方「+」手动添加应用，或点 Skydive 面板里的「打开屏幕录制设置」。
  2. 同样在「隐私与安全性 → 辅助功能」里勾选「Astra 工作台」，否则点击/输入会失败。
  3. 授权后必须**完全退出（⌘Q）并重新打开应用**（或点面板里的「重启应用」），权限才生效。
  4. 注意系统设置里「Astra 工作台」那一行右侧的开关必须点到开启状态（蓝色/彩色，需密码或 Touch ID），只选中高亮不算授权；若开关点不开或自动弹回，先在列表里选中它点「−」移除，再点「+」重新添加 `/Applications/Astra 工作台.app` 后开启。
  5. Skydive 面板会自动检测这两项权限并给出按钮；「重新检测」会真实执行一次截图测试来确认是否生效。每次重新安装/重签名应用后，macOS 可能要求重新授权一次。
- **纯文本模型也能跑（自动降级）**：如果所选模型不接受图片（例如智谱 `glm-4-flash` 报 `messages.content.type 参数非法，取值范围 ['text']`），Skydive 会在拿到 OCR / 控件树后自动改为只发文字 + 坐标重试，并把该配置的「支持图片输入」自动关闭（之后直接按纯文本模式运行，不再发送截图）；日志里会给出警告。纯文本模式只看得到屏幕文字，适合「现在几点」「点某某按钮」「输入文字」这类任务，做复杂看屏操作仍建议换视觉模型：智谱 `glm-4v-flash`（免费可用）/ `glm-4.5v`，或本地 `qwen3-vl:8b`。若模型是纯文本且 OCR、控件树都没勾选，开始时会提示无法运行。用户只是提问/闲聊（如「现在几点」「今天星期几」）时，提示词里会带上当前本机时间，模型直接给出 `done` 回答并语音播报，不需要操作电脑。
- 本地模型（Ollama / LM Studio 等）**推荐选支持图片输入的视觉模型**：`ollama pull qwen3-vl:8b`（或 qwen2.5vl:7b、llava 等），在设置里新建「自定义接口」：Base URL 填 `http://localhost:11434/v1`，模型名填 `qwen3-vl:8b`，API Key 留空或随意，并打开「支持图片输入」。`qwen3:8b`、`glm-4-flash` 是纯文本模型，看不了截图，但可从面板勾选「OCR 文字定位 / 控件树」以纯文本模式运行（自动降级见上一条）。
- macOS 语音权限：首次点 🎤 时若提示失败，请到「系统设置 → 隐私与安全性 → 麦克风 / 语音识别」允许「Astra 工作台」，然后重启应用。`src/stt-mac.swift` 能否在 ad-hoc 签名下正常识别未在本机实机验证过（首次运行会触发系统授权弹窗），若系统 Speech 拒绝，可继续用打字插话。
- Windows 需允许屏幕截图与模拟输入（受保护/管理员权限窗口可能无法操作）；Windows 的 OCR 框定位调用 Windows.Media.Ocr（未实机验证），控件树仅 macOS 支持，语音识别暂仅 macOS。



## 九、安全与权限设计

- 服务默认只绑定 `127.0.0.1`，局域网其他设备访问不到；API 层校验 Host、Origin 与 Content-Type，其他网站的页面无法调用本机工具接口。
- 高风险工具（默认每次都要点「允许执行」）：`run_command`、`write_file`、`edit_file`、`mouse_click`、`mouse_drag`、`type_text`、`key_press`、`scroll`、`undo_file`、`open_url`、所有 MCP 工具与可选的浏览器工具。
- 只读 / 低风险工具（自动执行）：`read_file`、`list_dir`、`web_fetch`、`web_search`、`screenshot`、`wait`、`update_todos`、`list_backups`、`ocr_image`、`read_document`、`spawn_subagents`。
- 写文档：`create_document` 属于高风险工具，会先征求同意；覆盖已有文件前自动快照。
- 审批条新增「本会话总是允许此工具」：同一对话里后续同类工具调用不再逐条询问（换新对话或新会话即恢复询问）。
- 命令策略：设置里可配置**命令黑名单**（命令包含任意一行片段就直接拒绝）和**自动放行前缀**（匹配前缀的命令免审批）。
- 文件快照回滚：`write_file` / `edit_file` 修改前自动把旧内容存到 `data/backups/`，模型可调用 `undo_file` 还原到修改前，`list_backups` 查询快照。
- 操作日志：每次工具调用（名称、参数摘要、是否成功、耗时）追加写入 `data/audit.log`，可在设置里查看。
- 紧急停止：任务运行中按 **Esc**（或点「停止」按钮）立即中断当前流式输出与后续工具调用，之后可点「继续上次任务」接着跑。
- 点「拒绝」后模型会收到拒绝结果并调整方案；顶栏「自动批准」开关可关闭逐条审批（**做连续屏幕操作时通常会打开它，请务必在旁看护**）。
- 模型可以访问工作目录之外的路径（例如绝对路径），这是为了让 Agent 能处理任意项目；如需限制，请把工作目录设成你想让它操作的目录。
- 所有对话和 Key 都只存在当前浏览器的 localStorage 中，换浏览器/清缓存会丢失。

## 十、项目结构

```
astra-workbench/
├── server.js            # 零依赖 HTTP 服务：静态文件 + /api/*（含 SSE 流式接口）
├── src/
│   ├── providers.js     # 多模型适配层（OpenAI 兼容 / Anthropic / Gemini，流式 + 非流式 + 图片）
│   ├── tools.js         # 内置工具 Schema 与实现（含任务清单、撤销、快照、打开网址）
│   ├── mcp.js           # 轻量 MCP（stdio）客户端：接入本地 MCP Server 工具
│   ├── browser.js       # 可选 Playwright 浏览器自动化（装了才启用）
│   ├── docs.js          # 零依赖文档读写：docx / xlsx / pptx / pdf / 文本生成与解析（含最小 ZIP 实现）
│   ├── pdf-mac.swift    # macOS 读取 PDF 文本的小工具源码（首次用时自动编译到 data/bin）
│   ├── pdf-gen-mac.swift # macOS 生成 PDF 的小工具源码（CoreGraphics）
│   ├── ocr-mac.swift    # macOS Vision OCR 小工具源码（首次用时自动编译）
│   └── screen.js        # 跨平台屏幕控制（Windows PowerShell / macOS CoreGraphics）+ OCR
├── public/
│   ├── index.html       # 界面结构
│   ├── style.css        # 深色主题样式
│   ├── manifest.webmanifest # PWA 清单（桌面安装）
│   ├── icon-512.png / icon-192.png # 应用图标（PWA / 网页图标）
│   ├── sw.js            # Service Worker（仅缓存界面静态壳，不缓存 /api）
│   ├── app.js           # 前端逻辑：流式 Agent 循环、审批、设置、轻量路由、成本、子 Agent 调度
│   └── skydive.js       # Skydive 模式：实时看屏快速循环、动作解析执行、叠加层/控制条联动
├── electron/
│   ├── main.js          # Electron 桌面端入口：窗口、菜单、内置服务、Skydive 叠加层/控制条/全局快捷键/悬浮小图标与语音待命
│   ├── preload.js       # 主窗口 preload：暴露 window.astraDesktop.skydive API
│   ├── overlay.html / overlay-preload.js   # 全屏动作光圈叠加层页面与 preload
│   └── controlbar.html / bar-preload.js    # 悬浮控制条页面与 preload
├── build/
│   ├── icon.png / icon.icns / icon.ico  # 应用图标（1024 原图 / macOS / Windows）
│   └── installer.nsi    # Windows 安装向导（NSIS）脚本
├── dist/                # 构建产物（dmg / setup.exe / 便携 zip）
├── scripts/
│   ├── setup-browser.bat / .command       # 一键安装可选的 Playwright 浏览器自动化
│   ├── install-desktop-shortcut.bat / .command # 创建桌面快捷方式（加 autostart 加入开机自启）
│   ├── build-desktop.js                   # 构建桌面安装包（Electron 打包 + DMG + NSIS）
│   └── build-windows-installer.bat        # Windows 一键构建脚本
├── start-hidden.vbs     # Windows 无窗口后台启动脚本（快捷方式使用）
├── test/
│   └── smoke.js         # 端到端冒烟测试（Mock 三家协议流式/非流式 + 工具执行）
├── start.bat            # Windows 启动脚本
├── start.command        # macOS 启动脚本
├── start-copilot.bat    # Windows 启动 GitHub Copilot 本地代理
├── start-copilot.command # macOS 启动 GitHub Copilot 本地代理
├── package.json
└── README.md
```

## 十一、接口说明（自行二次开发用）

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/api/info` | GET | 返回平台、Node 版本、默认目录 |
| `/api/tools` | GET | 返回工具定义（名称、描述、JSON Schema、是否高风险） |
| `/api/llm` | POST | 非流式：`{provider, system, messages, tools}` → `{text, toolCalls, usage}` |
| `/api/llm/stream` | POST | 流式（SSE）：事件 `{type:'text', delta}`、`{type:'done', text, toolCalls}`、`{type:'error', error}` |
| `/api/tool` | POST | `{name, args, workspace}` → `{result, images?}` 或 `{error}`（自动写入操作日志） |
| `/api/audit` | GET | `?limit=50` 返回最近的操作日志条目 |
| `/api/memory` | GET / POST | 读取 / 保存工作目录下的 `AGENTS.md` 项目记忆 |
| `/api/mcp/config` | GET / POST | 读取 / 保存 MCP Server 配置并启动（`{config:{servers:{...}}}`） |
| `/api/mcp/reload` | POST | 重新加载磁盘上的 MCP 配置 |
| `/api/mcp/status` | GET | 查看各 MCP Server 启动状态与工具数量 |

## 十二、测试

### v0.24.0：面板终端升级为伪终端（PTY）· 文件上级目录按钮

- **原生伪终端**：右侧面板终端由普通管道子进程升级为 node-pty 伪终端，配合 xterm.js 渲染，支持 readline 行编辑、方向键历史、完整 ANSI 配色与光标控制；窗口尺寸自适应并同步 PTY 行列。node-pty 为原生 NAPI 模块，macOS 包随包带入当前平台 prebuild；加载失败时自动回退到管道方案。（Windows 包内 node-pty 原生模块待后续版本补齐，暂走管道降级。）
- **文件面板**：当前目录处于工作区根目录、无法再返回上级时，「上级」按钮灰化禁用；切换工作目录后按钮状态同步刷新。

### v0.23.1：轨迹回放（继续/分叉/重放）· PTC 脚本沙箱

- **轨迹回放**：轨迹条目可「继续」（截断回到该节点继续聊）、「分叉」（从该节点复制出独立新对话）、「重放」（重新执行该工具调用并把结果追加到当前会话）；事件与消息索引一一对应。
- **PTC 脚本沙箱**：新增 `run_script` 工具，在隔离 JS 沙箱里自由写编排脚本，支持条件、循环、变量；脚本内 `tool(name, args)` 调用工具、`log(...)` 记日志、`args` 读入参数；沙箱访问不到 require/process/全局对象，限时 10 秒，编译/运行异常与嵌套编排均被拦截。PTC 提示词补充脚本编排用法。

### v0.23.0：文件检索 · 目标层 · 轨迹视图 · 四模式 · 指令框能力条与斜杠指令

- **文件检索工具**：新增 `search_files`（按文件名 glob / 子串匹配）与 `grep_content`（按正则 / 子串检索内容，支持 glob 过滤、上下文行、忽略大小写；跳过依赖目录、二进制与超大文件，非法正则回退普通文本），提示词引导模型优先用检索工具而非直接跑 shell grep。
- **Goal 目标层**：新增 `set_goal` 工具（目标 + 验收标准，可回写会话），系统提示注入「当前任务目标」段，聊天区显示目标面板，导出 Markdown 携带目标段。
- **轨迹视图（Trajectory）**：从会话消息派生只读事件流，区分系统/目标、对话、回复、工具、子代理五类来源；支持来源筛选 chips、关键词搜索、Markdown 导出。
- **四种运行模式**：标准（全量工具）/ PTC（`run_tool_batch` 顺序批量编排）/ 极简（仅命令与文件工具集）/ 创造（`inspect_runtime` 检视已注册工具、技能、平台与工作目录后再组合能力）；模式随配方打包，顶栏下拉切换。
- **指令框能力条**：输入框下方一排快捷入口，直达模型切换、工作目录、技能/插件（MCP）、权限（自动批准与命令黑白名单）设置。
- **斜杠指令体系 + 八条快捷指令**：输入 `/` 弹出候选浮层；`/plan` 计划、`/permission` 权限、`/compact` 压缩上下文（可手动强制压缩）、`/file` 文件、`/model` 模型、`/goal` 目标、`/feedback` 反馈（本地持久化反馈队列，可复制）、`/export` 日志导出。

### v0.22.2：浮窗随 Skydive 开关联动 · 主对话支持语音输入

- **浮窗联动**：顶栏 Skydive 开关关闭时，收起桌面待命悬浮小图标并暂停后台待命聆听；重新开启时恢复显示与聆听。小图标不再脱离开关常驻。
- **主对话语音输入**：输入条新增麦克风按钮，普通对话与 Agent 模式均可点击说话，识别结果填入输入框（不自动发送）；桌面端走主进程 STT，网页端回退本地 `/api/stt`。

### v0.22.1：截图链路提速（达到 <200ms 目标）

- **定位耗时大头**：分步实测旧链路约 271ms——`osascript` 取主屏边界约 122ms、`screencapture` 出 PNG 约 134ms、两次 `sips`（转 JPEG + 读尺寸）约 43ms。
- **边界结果进程内缓存**：主屏 `bounds` 首次取到后缓存复用，后续截图不再每次跑 `osascript`；取边界与截图命令并行执行，首轮 osascript 耗时被截图进程掩盖，避免串行叠加。
- **截图直出 JPEG**：`screencapture -t jpeg` 直接出 JPEG，省掉一次 PNG→JPEG 转码；尺寸优先用请求区域 / 缓存边界，去掉第二次单独读像素尺寸的 `sips`；老系统/编码异常时才回退 PNG + `sips` 兜底链路。
- **实测结果**：首轮约 128ms，稳态 86–94ms，p95 低于 200ms 目标；图片仍不落盘、截完即删。

### v0.22.0：本地工作配方 · 文档格式补齐 · 邮件/日历专用工具 · 屏幕控制增强

- **本地工作配方 Preset**：把模型 profile、轻量模型、运行模式与行为开关（自动批准、最大轮次、压缩阈值、系统提示词、路由、时限/成本、命令黑白名单等）打包成本地配方，一键套用、另存为新配方、删除；配方只存本机浏览器 localStorage，不上传。
- **文档格式补齐**：`pptx` 由纯 JS 生成标准 OOXML（`#` 标题分页、`---` 分隔幻灯片，可回读校验）；非 macOS 下 PDF 优先用系统已装的 Chrome / Edge headless 打印，找不到浏览器则如实降级为建议另存 PDF，不做假实现。
- **专用工具**：`mail_compose` 在本机邮件客户端新建草稿（填收件人/抄送/主题/正文，**不自动发送**）；`calendar_create` 新建日程（macOS 直接写入 Calendar，Windows/Linux 复制日程摘要到剪贴板并打开日历应用，需手动新建）；剪贴板读取此前已具备，本轮未重复造。
- **屏幕控制增强**：`list_displays` 枚举所有显示器及其边界；`screenshot` 支持按显示器序号或窗口区域 `bounds` 截图；`mouse_drag_path` 沿多点折线轨迹拖拽（画曲线、绕开遮挡、沿路径拖动）。

### v0.21.0：UI 布局梳理（模式分段 · 功能面板提层 · 高级项分组 · 对话分类）

本轮不改动操作链路，只整理界面信息架构，目标更易用、简洁明朗；原有控件 id、事件绑定与行为保持不变。

- **顶栏模式分段**：Agent 与 Skydive 两个运行模式收进同一个分段控件，自动批准独立为一项；模型、工作目录、用量靠右固定，窄屏下仍不拥挤。
- **功能面板提层**：演示学习录制、AI 同传从「高级选项」折叠中移出，成为弹窗内两个独立面板；高级折叠只保留语音、感知执行、安全边界、快捷键等调试项。
- **高级选项分组**：调试项按「语音 / 感知与执行 / 安全与边界 / 快捷键与流程宏」分组并加小标题，按钮层级统一为主操作、次操作、文字小按钮。
- **侧边栏对话分类**：会话按「桌面操作 / 同传记录 / 对话问答」分组展示并带类型标签；进入 Skydive 任务、开启同传时自动归类，历史会话按内容启发式兜底。

### v0.20.0：四技能遗留补全（模态跟随 · 浏览器编排 · 常驻串流 · 旁白长录音）

操作电脑（规范层 `agent-context.js`，43 项测试）：

- **模态弹窗主动跟随**：`followModal` 由标记升级为真实闭环——同应用弹出模态窗口自动切绑定、模态关闭自动切回主窗、绑定的主窗消失如实标 stale；`agent_context` 工具新增 `follow-modal` 动作。
- **多显示器句柄迁移**：`migrateDisplay` 按窗口矩形中心点判屏，跨屏自动迁移 `displayId` 并换算坐标基准（保留原屏记录）；`agent_context` 新增 `migrate-display` 动作。
- **恢复表执行闭环**：新增 `runWithRecovery`——失败自动按恢复表执行（刷新控件树→重试 / 重新聚焦→重试 / 重绑句柄→重试），歧义失败列出候选交选择、不猜测；权限/未命中/未归类如实终止；`agent_context` 新增 `recover` 动作，可直接包住一次失败操作。

操作浏览器（新模块 `browser-ops.js`，39 项测试）：

- **文件上传**：`browser_upload`（file input + 绝对路径校验，≤10 个、单个 ≤50MB）。
- **直链下载落盘**：`browser_download`（写 `data/downloads/`，文件名清洗防覆盖，Content-Disposition 文件名优先）。
- **标签句柄池**：`browser_open` 支持命名标签跨动作复用（不重复开页），`browser_close` 可只关单标签并即时释放句柄，TTL 自动过期清扫。
- **网络请求 / 控制台日志回看**：`browser_console` / `browser_network`（环形缓冲 300/400 条，按级别 / URL 子串 / 状态码过滤）。
- **iframe 读取**：extract / readall / find / text 四个页面内脚本全部改为跨同源 iframe 收集（结果带 `frames` 计数）。
- **Windows DOM 通道**：`browserRead` 在 Windows 走 UIA 可访问性树文本回退（Chrome/Edge/Brave/Firefox 通用，find/text 服务端计算）；macOS Firefox 因平台未开放页面内 JS 通道，明确降级提示（平台限制，非缺陷）。

AI 同传（31 项测试）：

- **常驻麦克风串流**：同传面板新增「常驻监听」——麦克风持续串流，VAD 静音自动分段转写并推送翻译，不必每次点语音按钮；权限不足 / 连续失败自动停止并如实提示。
- **长会话检查点**：每 20 条自动落盘快照（30 分钟旁白级长会话崩溃可恢复），支持手动检查点。
- **结束后纪要导出**：`interpretation_minutes` 导出 Markdown / JSON 纪要（时间 / 原文 / 译文对照表），进行中会话可导出阶段性纪要。
- **历史会话回览**：面板新增「历史」列表（归档 + 进行中检查点），单条回看原文、一键导出纪要。

录制闭环（22 项测试）：

- **并行长录音口播旁白**：新模块 `narration-recorder.js`——分块循环录制（底层单次 ≤30s 上限不变），支持并行多路（如操作口播 + 背景旁白）、块数×块长达上限自动收束、连续 3 块失败如实停止（不伪造文本）；`narration_start / narration_status / narration_stop` 三工具。
- **录制中实时 ASR 字幕**：每个分块转写完成即产出带时间戳的字幕行，录制面板实时显示；停止后转写全文自动并入 `record_flow_blocks` 的口播证据。
- **导出技能一键回测**：流程审核区新增「▶ 一键回测」——自动保存当前流程并注册为可回放宏，随后直接按流程名开始 Skydive 回放一遍。

### v0.19.0：借鉴 DeskDive 的 12 条落地（安全硬隔离 · 生态精简 · 底座扩展）

- **数据边界矩阵**：设置页新增「数据边界」页，按 8 种运行模式逐行披露"什么数据离开本机、发往哪里"，README 同步同款表格。
- **成本账本**：`GET/POST /api/usage` 按天 JSONL 落盘（`data/usage.jsonl`），日志页新增「查看用量账本」；`record_flow_save/remove` 升为高危操作需确认。
- **Bridge 精简工具档**：新增 `tool_profile`（core=6 工具 / full=61 工具），core 档对应 observe/act/status/resume/stop/overlay，降低外部 Agent 接入心智；设置页可切换。
- **角色路由显式化**：工作区设置新增 Brain/Decide/Motor/Verify/Speech 五角色映射表，披露现有"决策模型复核 / 按难度路由 / 技能注册表"三处配置的对应关系。
- **输入来源分类 + Calm 守卫**：AI 输入打 source 标签（Physical/Synthetic/ExternalInjected），外部注入默认不触发接管/急停；前台点击前可选 300ms Calm 守卫（Skydive 面板勾选），指针移动即取消本次点击。
- **Confirm 硬隔离**：Bridge 新增 `require_physical_confirmation` 开关——开启后危险操作仅本机 Skydive UI 可批准，MCP/HTTP 的 `approve:true` 与 confirmation_token 一律不可代批（返回 `physical-confirmation-required`）。
- **ACP 权限回流**：新增 `src/acp-uplink.js`（零依赖 stdio JSON-RPC 客户端，探测 codex-acp / claude-agent-acp / qwen / gemini / qodercli）与 `acp_list/start/prompt/progress/cancel` 五工具；外部 Agent 的权限请求不自动批准，须上层确认入口回调。
- **CLI(--json)**：新增 `bin/astra.js`（`astra info/tools/usage/audit/config/doctor/bridge`），全部 JSON 输出，复用工作台同一套 handler。
- **多语言骨架**：新增 `public/i18n.js` catalog（zh-CN/en，渐进式覆盖，未收录词条保持中文）+ 设置页语言选择。
- **Linux X11 后端**：新增 `src/screen-x11.js`（截图 import/scrot、输入 xdotool、剪贴板 xclip、分辨率 xrandr），Wayland 只做只读 observe、fail-closed；`screen.js` 接入 Linux 分支。
- **常驻 helper 底座**：新增 `src/helper-daemon.js`（0700 Unix socket + JSON-RPC 换行帧 + 单写锁）与 `/api/helper/status` 诊断。
- **headless 轻量分发**：`npm run build:headless` 产出无 Electron 轻量包（<1 MB），`node server.js` 即可运行；Electron 保留作高级档。

已知限制（四技能未搬完部分，受通道/架构限制，未做假实现；除最后两条外均已于 v0.20.0 补全，见上方更新日志）：

- 操作电脑：模态弹窗主动跟随（现为 followModal 标记）；多桌面/跨显示器句柄迁移；按恢复表自动重试、列候选的执行闭环（现仅产出策略与分类）。
- 操作浏览器：文件上传（file input 填路径）与直链下载落盘；Windows DOM 通道（UIA 文本回退）；iframe 内定位/读取；标签句柄池跨标签复用与关闭释放；网络请求/控制台日志读取；Firefox 无页面内 JS 通道。
- AI 同传：后台常驻麦克风串流（现为点按分段，无持续监听循环）；并行长录音（30 分钟旁白）；结束后纪要导出；历史会话前端回览列表。
- 录制闭环：并行长录音口播旁白（录音器固定 N 秒）；录制中实时 ASR 字幕（现为停录后转写）；导出技能的前端一键回测入口。
- 另：常驻 helper 底座已就绪，5 个 Swift CLI 工具迁移为常驻进程需真机逐个验证；Linux X11 后端代码就绪，需 X11 环境实测；`scripts/verify-wiring-5-6.js` 可做第 5/6 条接线自检（22 项）。

### v0.18.1：向导授权说明补全 + CI 测试平台守卫

- 首次设置向导权限步补充 macOS「自动化（控制应用 / 浏览器）」授权说明：首次让 Astra 操作其他 App 或浏览器时系统会弹「是否允许控制 …」，点允许即可，并提供直达「隐私与安全性 → 自动化」面板的入口；Windows 分支无需该项授权。
- 技能注册表与录制闭环的测试断言按平台守卫：桌面专属技能在 Linux CI 跳过命中/回放断言，纯跨平台技能（网页打开/搜索）与工具接入照常验证；修复 Linux 测试作业误失败。

### v0.18.0：四技能搬迁（录制闭环 · AI 同传 · 操作电脑规范层 · 浏览器读取层）

对照四个参考技能插件落地，分两条通道：本机后端纯函数模块 + 前端面板接线，全部配离线单测。

**① 录制 → 技能导出闭环**（`src/record-flow.js`）
- 演示录制事件流 → 规范化步骤 + 可变参数 + 固定规则（`summarizeSteps`）→ 内容块（意图 / 步骤 / 参数 / 固定规则 / 预期结果 / 口播证据，缺口播时如实标注不臆造）→ 一致性校验（空事件 / 无效音频 / 有录音无转写降级提示）→ 注册表条目 + `SKILL.md` 导出，持久化到 `data/recorded-flows.json`。
- 工具：`record_flow_blocks / save / list / remove`；`speech.js` 抽出 `transcribeWavFile`（可带片段时间戳）供文件转写。

**② AI 同传会话**（`src/interpretation.js`）
- 会话状态机（内存 + 结束归档）：原文持久化到 `data/interpretations/<id>.json`，译文只在本次会话展示、不归档；翻译复用现有 LLM 通道回写，模块不绑定 provider。
- 工具：`interpretation_start / entry / translate / update / stop / recording / list`；前端双栏面板（原文 / 译文并排、目标语言、播报开关、语音说一句即入同传条目）。

**③ 操作电脑规范层**（`src/agent-context.js`）
- 句柄复用绑定（TTL 过期 / 失焦标记 / 释放）、AX 树短 TTL 缓存 + 签名失效、0–1000 坐标归一互转与越界 clamp、错误分类与恢复策略表（过期树刷新重试 / 失焦重聚焦 / 歧义列候选 / 句柄重绑 / 权限不重试 / 未命中回退坐标）。
- 工具：`agent_context`（inspect / 失效缓存 / 释放句柄）；`open_app` 成功后绑定句柄。

**④ 浏览器读取层**（`src/browser-read.js` + `screen.browserRead`）
- `extract` 正文/Markdown（标题 / 段落 / 列表 / 表格 + 截断标记）、`readall` 卡片字段（text/href/limit）、`find` 关键词命中与上下文、`text` 区域纯文本截断、`evaluate` 只读兜底（静态黑名单拦截 fetch / 导航 / cookie / 写操作 / 存储）。
- 工具：`browser_read`（只读，风险级 read）；诊断 `browserChannel` 只读探测前台浏览器通道，向导权限步按 Safari / Chrome 系分别给指引。
- 向导权限步补充 macOS「自动化（控制应用 / 浏览器）」授权说明：首次让 Astra 操作其他 App 或浏览器时系统会弹「是否允许控制 …」，点允许即可，并提供直达「隐私与安全性 → 自动化」面板的入口；Windows 分支走 UIA / 坐标与 OCR 兜底，无需该项授权。

**尚未落实（受通道 / 架构限制，未假实现）**
- *操作电脑*：模态弹窗主动跟随（目前仅记录 `followModal` 标记）；多桌面 / 跨显示器句柄迁移；按恢复表自动重试 / 列候选的执行闭环（目前只产出策略与分类）。
- *操作浏览器*：文件上传（file input 填路径）、直链下载落盘；Windows DOM 通道（UIA 文本回退）；iframe 内定位 / 读取；标签句柄池跨标签复用与关闭释放；网络请求 / 控制台日志读取。Firefox 无页面内 JS 通道。
- *AI 同传*：后台常驻麦克风串流（现为点按一段，无持续监听循环）；并行长录音（30 分钟旁白）；结束后纪要导出；历史会话前端回览列表。
- *录制闭环*：并行长录音口播旁白（现有录音器固定 N 秒）；录制中实时 ASR 字幕（停录后才转写）；导出技能的前端一键回测入口。

### v0.17.1：浏览器定位器与页面内原生操作通道

- 新增工具 `browser_act`：在前台浏览器当前页面按定位器执行 `click` / `type` / `select` / `read`，优先按可见文字、aria-label、占位符、角色、标签与快照序号匹配，命中后走页面原生点击 / 填表 / 下拉选择，不再依赖截图坐标；未命中或浏览器不支持时如实返回 fallback，再交坐标点击兜底。
- DOM 快照补齐 `tag / aria-label / placeholder / href / value / id` 等定位依据；定位评分支持精确、包含、选项文字匹配；下拉框可按选项文字选择。
- 通道现状：macOS 经 Safari `do JavaScript` 与 Chrome 系 `execute javascript` 注入页面脚本；Firefox 未开放 JS 通道、Windows 暂未接入页面内原生定位，均如实回退坐标操作。Safari 需在「开发 → 允许 Apple 事件中的 JavaScript」开启后才能走通页面内通道。
- 页面内定位脚本已用伪 DOM 离线验证：点击登录、按占位符填表、按选项文字选下拉、未命中如实回退；真机 Safari 已实测通道可用（需先在「开发 → 允许 Apple 事件中的 JavaScript」勾选并确认弹窗）。
- 浏览器网页通道标注为**可选项**：深度诊断与首次设置向导的权限步会只读探测前台浏览器是否具备页面内 JS 通道；未开启时给出 Safari 分步指引（设置 → 高级 → 显示网页开发者功能 → 设置 → 开发者 → 允许 Apple 事件中的 JavaScript → 弹窗点「允许」）。纯桌面操作与截图 OCR 不依赖该通道，未开启不阻塞。

### v0.17.0：第二批确定性技能（剪贴板 / 窗口 / 标签 / 信息 / 目录 / 提醒）

- 新增 13 个技能：`clipboard.read`（读剪贴板）、`clipboard.write`（写剪贴板并回读比对）、`window.manage`（最小化/最大化/还原/关闭窗口）、`window.tile`（左右上下半屏/居中）、`browser.tabs`（列出/新建/上下切换/关闭标签）、`screenshot.capture`（截屏快照）、`nav.quickkeys`（复制/粘贴/剪切/撤销/重做/全选/保存/回车/Esc 等固定快捷键）、`input.type`（纯文字输入）、`scroll.pane`（纯滚动）、`app.switch`（切到已运行应用并复核前台）、`system.info`（时间/电量/Wi-Fi/前台应用/曲目）、`file.folder`（打开桌面/下载/文档/图片等目录）、`reminder.create`（macOS 提醒事项新建并回查）。
- 原 Skydive 硬编码的快捷键、纯输入、纯滚动正则迁入注册表，前端只保留 `run_skill` 一个入口；未命中仍回退模型循环。
- macOS 真机冒烟：时间/电量/剪贴板/曲目读取、应用打开→切换→退出、剪贴板写入回读比对、下载目录打开、提醒事项新建回查、窗口最小化/还原/左半屏、截屏均通过；未连接 Wi-Fi 时如实回退。Windows 前台切换/目录打开走 PowerShell 通道，未在 Windows 实机读回复核。

### v0.16.0：确定性技能注册表（Skydive 不依赖大模型 Computer Use）

- 新增 `src/skills/` 技能注册表：规则解析 → 平台确定性执行 → 读回状态复核；命中直接执行并返回结果，未命中或技能显式 `fallback` 才交给旧快速通道与大模型。
- 技能契约：`match(text)` 解析参数、`run(params)` 返回 `{ok, summary, verified, fallback}`；注册表按 `priority` 排序、按平台过滤，支持按文本或技能名调用。
- 第一批 9 个技能：`web.open`（打开网站）、`web.search`（网页搜索）、`system.toggle`（蓝牙/Wi-Fi）、`system.appearance`（深色/浅色模式）、`system.volume`（音量/静音）、`media.control`（播放/暂停/切歌）、`system.power`（锁屏/睡眠）、`app.open`（打开应用）、`app.quit`（退出应用并复核进程）。
- 新增工具 `run_skill`，Skydive 快速通道改为先调用它；复合指令（「打开X然后输入Y」）、非指令句不会误触发。
- macOS 已真实桌面验证：音量 63%→65%→63%、静音→取消静音、浅色→深色→浅色、打开计算器→退出计算器（进程复核），全部读回复核通过；Windows 外观走注册表+广播复核，音量/媒体走媒体键（不支持读回，结果如实标注未复核）。

### v0.15.2：系统设置开关确定性控制

- 蓝牙 / Wi-Fi 不再依赖小模型“看图找开关”：直达对应设置面板，通过辅助功能读取开关状态，按目标切换并再次复核。
- 读不到或点不动时如实说明面板状态，不再笼统报“未能完成”；系统开关按确认级风险管控。

### v0.15.1：语音指令链路修复

- 默认连续对话支持“打开系统设置”等明确任务直接执行，不再要求先喊唤醒词。
- 环境旁白、字幕碎片、纯标点和连续重复识别噪声会在提交任务前过滤；严格唤醒词和按住说话模式仍可手动选择。
- 小图标提示语随语音模式切换，避免唤醒词模式错误提示“直接说任务”。

### v0.15.0：15 项可靠性与工程化升级

- **语义项目分析**：`project_analyze` 一次扫描 Node / Python / Java / Flutter / Rust / Go 项目，输出技术栈、依赖、真实入口、模块引用、测试、CI 与 Git 变更；主对话和 Skydive 共用，不再反复轮询目录。
- **可靠执行**：主对话增加相同调用拦截、同类工具频率限制、无新信息检测、时间/成本预算；暂停/超轮次/异常时输出阶段总结和可点击下一步。Skydive 与主对话共享任务目标、动作和结果。
- **安全与视觉**：高风险命令、系统确认弹窗、删除快捷键、文件移动/发送/支付/发布及外部 MCP 操作进入语义审批；点击前重新读取控件位置，移动后使用新坐标。宏、全双工和半双工链路均在审批前拦截 NaN、非有限值和越界坐标。
- **模型与语音**：按视觉、工具、代码、长上下文、成本选择模型；语音支持唤醒词、按住说话、连续对话三模式，并显示实时收音状态。重复识别噪声不会启动任务。
- **参数化流程挖掘**：日期、时间、数字、路径、文件名、URL、邮箱归一化，同一流程不同参数可聚类；保存自动化前可编辑参数。
- **统一契约与诊断**：主工具、Skydive 动作和 Bridge MCP 使用统一 schema 版本、别名、风险与错误元数据；设置“日志与向导”提供统一诊断和真实截图检查；性能看板持续采样内存、CPU、模型队列、超时和本地服务。
- **Windows 与发布**：新增 `scripts/windows-smoke.ps1`、`docs/windows-smoke.md`；main 只跑测试、tag/手动构建安装包，支持手动补发布，Release 已存在时覆盖同名附件。

```bash
cd astra-workbench
npm test
```

用本地 Mock 服务模拟 OpenAI 兼容 / Anthropic / Gemini 三种协议的**流式与非流式**响应，并执行真实文件、截图、项目扫描和诊断检查。当前主测试链共 364 项：62 项服务与协议测试、8 项全双工、6 项 Copilot、91 项功能集成、12 项性能、8 项流程挖掘、34 项 15 类优化专项、61 项技能注册表、23 项录制闭环、16 项同传会话、23 项操作电脑规范层、20 项浏览器读取层测试；Bridge 36 项通过。

> OCR、Light 路由、成本估算、PWA、浏览器端一键运行等已在 macOS 上手动验证；Windows 的 OCR PowerShell 脚本与快捷方式脚本按同一接口实现，但未在 Windows 实机测试，如遇问题请把报错发我。

## 十三、后续可扩展方向（当前版本未包含）

- **代码签名与公证**：当前安装包未做商业代码签名（macOS ad-hoc / Windows 无签名），公开分发前建议购买证书签名，避免用户看到“未知发布者”提示。
- **更强搜索**：搜索可换成带 Key 的搜索 API（Serper、Tavily、博查等），稳定性和质量更好。
- **更完整的屏幕控制**：多显示器 / 按窗口截图、鼠标拖拽轨迹回放。
- **更多文档格式**：pptx 生成（当前可读 pptx，生成支持 docx / xlsx / md / html / pdf），Windows 下直接生成 PDF（当前 PDF 生成仅 macOS）。
- **多 Agent 协作**：子 Agent 目前只读调研，后续可支持并行写入与更细粒度的成本预算控制。
- **更多工具**：邮件、日历、剪贴板读取等专用工具（也可以通过设置里的 MCP 自行接入）。

## 十四、四期全面优化（对照 OpenSkydive 等开源方案）

参考 Steelman-Labs/open-skydive、Valen-Team/open-skydive、Freefall、Opensky 等开源方案，在不引入额外重依赖的前提下补齐了以下能力：

**P0**
1. **流式语音识别**：macOS 的 `stt-mac.swift` 逐行输出 `partial` 中间结果，`/api/stt/stream` 以 SSE 实时推送到顶部悬浮小图标（“正在听：…”）；单段聆听窗口从 6 秒提升到 15 秒，说完静音 1.1 秒自动结束；Windows 增加 PowerShell `System.Speech` 本地识别兜底（需系统安装中文语音识别语言包）。
2. **Skydive 流式推理与立即执行**：主循环改走 `/api/llm/stream`，边接收边累积；一旦检测到第一个完整动作 JSON 就立即中止读取并执行（批处理外层 JSON 闭合后才算完整），不再等模型流结束；仍保留纯文本模型自动降级逻辑；不支持 `stream:true` 的中转会自动回退非流式。
3. **本地快速通道**：明确指令不经过大模型直接执行——“打开计算器”“往下滚 5 格”“输入你好”等；打开应用支持“打开文本编辑器随意输入一”这类“打开应用 + 输入文字”组合，鼠标坐标不再依赖模型猜 Spotlight / 开始菜单，失败时自动交回模型继续。新增 `open_app` 动作与工具（macOS 支持中文别名，Windows 支持 notepad/计算器等）。
4. **坐标复核与动作后对比**：用 OCR / 控件树 / 浏览器 DOM 候选框独立校验坐标，落在 5~26px 内自动吸附到候选中心；动作显式带 `target` 且与候选位置偏差超过 40px 时取消点击；每步把“动作后截图对比：屏幕已变化 / 没有变化”写入上下文提醒模型换方法。
5. **用户接管**：AI 执行期间主进程每 120ms 检测鼠标，用户自己移动鼠标 ≥6px 立即停止 AI 并交还控制权（AI 自身点击/拖拽前通过 `ai-input` 刷新基线，面板打开时不误触）；主窗口内连按两次 Esc 也可中断；全局急停 `⌘/Ctrl+Shift+Space` 保留。

**P1**
6. **不可逆操作审批 + Agent 主动提问**：模型点击附近文字 / 进度说明命中“发送、提交、删除、支付、购买、发布、上传、退出登录”等高风险关键词时，弹出系统确认框（默认“取消”）；新增 `ask` 动作，模型可提问题并给选项，工作台朗读问题、在面板显示选项按钮，用户点选或语音/输入回答后把答案带入下一步。
7. **屏幕变化感知与等待**：`wait` 改为智能等待——v0.5 起优先轮询 `/api/perception` 的控件树/窗口/DOM 签名（不再轮询截图），变化并稳定约 320ms 后提前结束；主窗口与叠加层/控制条均开启 `setContentProtection`，不会被 Skydive 自己的截图截进去；`screenshot` 工具支持区域截图。
8. **稳定签名与权限引导**：`scripts/build-desktop.js` 优先自动查找本机代码签名证书（如 Apple Development，可用 `ASTRA_SIGN_IDENTITY` 指定），重打包后 TCC 屏幕录制/辅助功能/麦克风/语音识别权限可保留，不再因 ad-hoc 签名变化反复失效；找不到证书才回退 ad-hoc。权限面板保留一键打开系统设置、真实截图测试、重启应用与重新检测。
9. **网页任务优先 DOM**：`/api/perception` 在开启“控件树”时会尝试通过 AppleScript 读取前台 Safari / Chrome / Edge / Brave 当前标签页的 URL、标题、正文摘要和可交互元素坐标（需浏览器允许 Apple 事件执行 JavaScript，失败时静默降级到 OCR/控件树）；提示词中作为【浏览器 DOM】优先使用，`click_text` 也能直接命中 DOM 元素中心。

**P2**
10. **外部 Agent 委派**：新增 `delegate_agent` 工具，可调用本机已安装并登录的 `claude`（Claude Code）、`codex exec`、`opencode run`、`gemini -p`，也支持 `ASTRA_AGENT_CUSTOM='{"myagent":["cmd","{task}"]}'` 配置其它 CLI；结果回传当前对话，对应 WorkBuddy / 豆包工作等无公开 CLI 的本地 Agent，可继续用 Skydive 操控其窗口。
11. **Astra 自建 MCP Server**：新增 `POST /mcp`（Streamable HTTP JSON-RPC 2.0），实现 `initialize`、`tools/list`、`tools/call`、`ping`，把截图、点击、输入、文件、Skydive 等全部工具暴露给 Claude Code / Codex / OpenCode 等外部 Agent；调用写入审计日志。`GET /mcp` 可查看端点说明。
12. **回放与先预览再执行**：每次 Skydive 运行把每步截图、动作说明、耗时、结果保存到 `data/skydive-runs/<id>/`；面板新增「🎬 回放记录」弹窗，可切换历史任务、逐步查看截图、自动播放（1.3 秒/帧）；面板新增「先预览再执行」勾选，执行动作前先显示全屏光圈 1.2 秒再执行。

接口补充：`POST /api/stt/stream`（SSE `partial` / `final` / `error`）、`GET/POST /api/skydive/runs`、`GET /api/skydive/runs/<id>`。

补充更新（v0.5.0）：computer use 感知优化全部落地——按需截图三档模式（自动/视觉/文本感知）、活动窗口区域截图与坐标偏移、AX 主屏/窗口信息、OCR 缓存复用、AX 控件签名智能等待、输入后控件树校验、文本模式权限降级、感知统计、固定流程宏自动保存与回放；`/api/perception` 并发获取屏幕/OCR/控件树/DOM，`ax-mac.swift` 输出 `screen` 与 `window`。

补充修复（v0.4.0）：Swift 小工具（语音识别 / OCR / 控件树）现在按源码内容哈希判断是否重新编译，不再因为旧的缓存二进制导致听不到“正在听”的中间识别结果；语音识别加入麦克风采样检测，麦克风静音时会明确提示；语音指令因缺少屏幕录制/辅助功能权限或模型配置被挡住时，会自动唤出主面板并弹出提示，悬浮图标转为红色阻塞状态；数据目录下的 `voice.log` 记录每次聆听的中间结果与最终识别文本，方便排查。

## 十五、免责声明

本工具赋予模型操作你电脑的真实能力（包括模拟鼠标键盘），请务必在开启审批的情况下使用，并在执行前确认命令和操作内容。因使用本工具导致的任何数据修改、误操作或损失，需自行承担。

补充更新（v0.6.0，对齐 Freefall 的三件核心能力）：
- **逐行流式执行**：模型每写出一行完整动作就立刻执行，不再等整段 JSON 生成完；内置增量 JSON 解析器同时兼容 NDJSON 与旧的 `{"actions":[...]}` 批处理格式，动作失败或终态会立刻掐断还没写完的生成。面板可用「逐行执行」开关切回批处理。
- **变化帧感知**：模型规划期间挂一个帧监听（约 0.9 秒后抓一帧，只保留与上一帧不同的画面），下一步优先复用仍新鲜的变化帧，直接省掉一次整屏截图；统计里能看到「变化帧 / 复用帧」。
- **Background 静默操作**：`ax-mac.swift` 新增 `--press / --focus / --set-value / --geometry`，新增 `ax_act` 工具；运行模式选「后台静默」时，单击优先走辅助功能 `AXPress`，真实鼠标指针一动不动，失败自动回退真实点击。
- **规划 + 决策双模型**：新增决策模型（面板可选「关闭 / 同主模型 / 指定档案」），在模型宣布 `done` 前和连续三次重复同一动作时复核「是否真的完成」，不通过就带着提示继续，避免主模型自说自话。
- **运行模式**：直接执行 / 后台静默 / 预演（只标注不点）/ 讲解（标注 + 语音讲解），预演与讲解零真实输入。
- **内置即时命令**：复制、粘贴、剪切、撤销、全选、保存、回车、Esc、退格、关闭窗口、最小化、切换应用、上下标签页、新建标签/窗口、放大缩小、刷新、显示桌面等固定键位 0 模型 0 截图直出。
- **私有模式**：只截前台应用窗口、拒绝回退整屏，并过滤密码类控件。
- **自检（doctor）**：面板 🩺 自检一次性检查版本、屏幕录制/辅助功能权限实际可用性、辅助工具编译产物、数据目录可写、MCP 状态，并给出下一步建议；服务端 `/api/doctor` 可直接 curl。
- **伴侣光标状态机**：悬浮图标补齐 idle / listening / processing / running / paused / blocked / done 七态，完成变绿色对勾，出错变红。
- 之前已有的双击 Esc 急停、MCP Server（内置 `/mcp` + 外部 server 客户端）、本地 STT（`astra-stt`）保持不变。

补充更新（v0.6.1）：修复「执行过程中工作台被拉到前台，点击落到自己身上」——新增前台守卫：每个真实输入动作前检查前台应用是不是 Astra 自己，是的话把最近一次操作的目标应用重新拉回前台（不知道是谁就把自己收回后台并恢复悬浮条/小图标）；任务执行期间系统激活（审批对话框、Dock 点击、再次打开应用）不再自动弹出主窗口；审批对话框关闭后自动把工作台收回后台；感知阶段一旦发现前台是工作台自己也会先收回再截图。统计里新增「前台守卫」次数。

补充更新（v0.6.2）：底部「正在执行 · 第几步」悬浮控制条默认不再显示，面板新增「显示底部控制条」开关（需要时勾上）；急停仍用 Ctrl/⌘+Shift+Space 或连按两次 Esc，暂停用 Ctrl/⌘+Shift+P，悬浮小图标的状态动画照常显示运行进度。

补充更新（v0.6.3）：执行期间默认只保留顶部监听小图标——底部控制条、屏幕上的动作点击标记都默认不显示（面板分别有「显示底部控制条」「显示动作标记」开关）；前台守卫改为只把工作台自己收回后台，不再把上一次操作的应用强行拉到前台，避免抢走用户当前焦点。

补充更新（v0.7.0）：新增首次启动设置向导（参照 Freefall 的首启引导）。第一次打开应用时不再直接进入待命模式，而是显示主窗口走一遍向导：① 欢迎 → ② 选择模型（内置各模型档案，可在线填 Key 并「测试连接」；自动检测本机 Ollama 已拉取的模型，一键启用「Ollama 本机」离线档案）→ ③ 权限（辅助功能 / 屏幕录制 / 麦克风实时状态，可直接请求权限、打开设置、重启应用）→ ④ 语音（本机 Apple 识别、可现场试录；开关「启动后语音待命」「语音播报结果」）→ ⑤ 屏幕范围（整个屏幕 / 仅当前窗口私有模式，并说明截图发给哪个模型）→ ⑥ 安全地试一试（内置练习窗口演示点击流程，不碰真实屏幕；也可在自己的屏幕上发起一次「只观察」任务；可选「先预览再执行」「登录时自动打开」）→ 完成。向导完成后才进入「顶部小图标 + 语音聆听」待命模式；之后可在「模型与设置 → 首次设置向导」里重新运行。

补充更新（v0.10.0 · 同一连接多模型切换）：模型配置里新增「拉取模型列表」按钮，会按当前 Base URL / API Key / 接口类型请求 `/models`（兼容 OpenAI 兼容接口、Anthropic、Gemini，以及 GitHub Copilot 官方接口），拉取同一连接下所有可用模型并显示在下拉框中，可直接选择或继续手动填写模型名称；保存后会把模型列表缓存在该配置下，顶部模型下拉菜单按连接分组展示这些模型，点击即可在同一连接的不同模型之间切换。新增后端接口 `POST /api/provider/models`，`/api/info` 增加 `provider-model-list` 特性标记。


## 补充更新（v0.13.0 · 按住说话、共享选择器、多屏 Overlay 与细粒度 MCP）

- **真正按住说话 + 语义急停/交还控制权**：macOS / Windows 新增原生全局按键监听（`src/ptt-mac.swift`、`src/ptt-win.ps1`），按住 `Ctrl/⌘ + Shift + U` 开始录音、松开立即结束识别并提交；原生监听不可用时自动回退点按式 PTT。语音/文字说「停一下 / 先停一下 / 别做了」会立即急停；说「最后一步我自己来 / 这一步交给我 / 把控制权还给我」会停止 AI 并交还控制权，不再自动恢复操作。
- **共享屏幕 / 应用窗口选择器**：Skydive 面板新增共享范围下拉与选择器弹窗，列出所有屏幕和当前可见窗口（`src/windows-mac.swift` / `src/windows-win.ps1`）；截图按所选目标裁剪并保持整屏坐标偏移，Windows 截图改用虚拟屏坐标以支持负坐标副屏。
- **多屏 Overlay 与窗口实时跟踪**：Overlay 按屏幕创建独立透明窗口；绑定窗口的标注每 650ms 检查一次位置，用户拖动窗口超过 4px、窗口关闭或屏幕移除/分辨率变化时立即清除标注并通知 Skydive 重新观察。
- **细粒度 MCP 工具（Bridge v0.4.0）**：新增 `screen_capture_region / screen_ocr / screen_find / screen_wait_for_change`、`mouse_move / mouse_click / mouse_scroll / mouse_drag`、`keyboard_type / keyboard_hotkey`、`element_click / element_set_value`、`session_set_mode / session_pause / session_resume / session_get_status`、`computer_batch`，MCP 工具总数 41 个。
- **性能基准看板**：Skydive 面板新增性能基准卡片，实时汇总截图、感知、动作、模型规划、Overlay 的 p50/p95 与任务成功率，并对照需求文档目标标出达标/未达标；点击「运行基准」可实测 3 轮本地感知与截图。新增 `public/perf-metrics.js` 与 `test/perf-bench.test.js`。

## 补充更新（v0.12.0 · Skydive Computer Use 需求落地）

参照《Skydive 风格的 Computer Use Agent 需求文档 v0.1》，补齐以下能力：

- **语义化 MCP 工具（Bridge v0.3.0）**：保留 `observe / act / control` 兼容，新增 `computer_observe / computer_act / computer_wait / computer_verify / computer_guide`、`window_list / window_focus / window_resize / window_move`、`session_start / session_status / session_stop / session_history`，以及 `overlay_highlight / circle / rectangle / arrow / text / pointer / spotlight / clear`（共 24 个工具）。`/api/overlay/annotate|clear` 与 Electron 透明叠加层打通，MCP、Skydive 和普通对话共用同一标注层。
- **Watch / Guide / Act 真正交互闭环**：运行模式新增 **Watch 只观察问答**（运行时强制拦截键鼠输入）；**Guide 边教边做** 改为「标注下一步 → 等待用户操作或界面变化 → 重新观察继续」；运行中或插话条说「剩下的你来做 / 交给你」会无缝切到 Act 并保留上下文。`session_start` 的 `watch`/`guide` 会话同样禁止键鼠输入。
- **通用 Overlay 标注层**：支持圆圈、矩形、箭头、文字、高亮、AI 指针、聚光灯、步骤编号，多标注可同时存在；`duration_ms` 到期自动消失、`overlay_clear` 手动清除；标注绑定窗口 id，窗口聚焦/移动/调整大小或切换目标时自动失效。
- **语音增强**：全局 PTT 快捷键 `Ctrl/⌘ + Shift + U`（运行中插话并打断播报，空闲时直接输入目标并开始）；TTS 播报时可被语音/文字插话即时打断（barge-in）；「这个 / 那里 / 刚才那个」会结合鼠标位置、附近 OCR 文字、当前焦点控件、DOM 焦点与最近复制内容解析上下文；支持语音急停。
- **会话级安全**：`session_start` / Skydive 面板可限定模式、允许应用/窗口范围、最长运行时间、最大动作数与危险步骤审批回调 URL；危险步骤可 POST 给外部 Agent 审批；密码类控件值自动打码、重叠 OCR 丢弃，含密码控件的截图不返回；系统提示明确屏幕/网页/文件内容只是数据，防 Prompt Injection；`session_stop` 后拒绝后续操作直到新会话。
- **Learn by Demonstration**：Skydive 高级选项新增「演示录制」：录制全局点击 / 输入 / 快捷键 / 滚动 / 窗口切换并抓取关键帧，自动把文本输入参数化为 `{{input_N}}`；停止后可在 JSON 编辑框审核修改，保存为可回放 Workflow（回放前提示填参数）或导出 `*.SKILL.md`。
- **性能指标**：Bridge `session_status` 返回 observe / act / overlay 的 p50 / p95 / avg 耗时；Skydive 统计栏新增 Guide 等待、打断播报、语音 PTT、指代解析次数。
- **测试**：`npm test` 与 `npm run bridge:test` 新增 `test/skydive-features.test.js` 与 `bridge/test/features.js`，全部通过。

补充更新（v0.11.1 · 界面文案按系统动态切换）：
- 界面信息统一按当前操作系统（macOS / Windows）动态生成：首次设置向导的欢迎语、权限说明、语音引擎列表、练习页快捷键，主输入框发送提示，以及 Skydive 面板的全局快捷键、权限提示、语音引擎选项和截图/语音报错都会按系统切换。
- Windows 不再显示 Mac、macOS、Apple、Whisper 或 macOS 专属权限指引；Windows 权限页改为系统权限说明与麦克风隐私设置路径。
- Service Worker 缓存版本递增到 `astra-shell-v28`。

补充更新（v0.11.0 · Windows 实测修复 + Copilot 官方授权）：
- **修复 Windows 中文乱码**：所有 Windows PowerShell 调用（终端命令、截图/鼠标键盘/OCR、语音识别、剪贴板）统一设置 UTF-8 输出编码；终端命令同时设置 `PYTHONIOENCODING=utf-8` / `PYTHONUTF8=1`，并对仍按 GBK 输出的旧工具增加自动解码兜底；语音识别脚本改用 `-EncodedCommand`（UTF-16LE）传参，避免中文脚本和中文错误提示乱码。
- **GitHub Copilot 改为 GitHub 账号官方授权接入**：新增 `copilot` 接口类型，内置 OAuth Device Flow 登录（设置页和首次向导均可一键登录）、自动换取/缓存短效 Copilot Token、官方模型列表拉取和聊天 SSE/工具调用，不再依赖 `localhost:4141` 本地代理；旧版本 `pf_copilot` 本地代理配置会自动迁移（清空无效的 `dummy` Key）并提示重新登录。
- **修复 Windows 语音识别不可用**：`transcribeWindows` 会先枚举 `System.Speech` 已安装的语音识别器（匹配 `zh-CN` 或中文语言），找不到/失败时自动回退到 Windows 10/11 自带的 WinRT `SpeechRecognizer`（Dictation 约束），并统一 UTF-8 输出；若仍不可用，会明确提示是麦克风隐私权限问题还是缺少中文「语音识别」语言包，并给出对应设置路径。
- `/api/info` 新增 `copilot-oauth` 功能标记，新增后端接口 `POST /api/copilot/device` 与 `POST /api/copilot/poll`。

补充更新（v0.9.0 · 实验性全双工）：Skydive 面板「高级选项」新增 **「实验性全双工」** 开关（默认关闭，关闭时完全保持原有半双工 `loop()` 行为）。开启后 Planner（规划）、Executor（执行）、Perception（感知）拆成三个并发角色，通过内部事件总线与状态版本协调器（`public/skydive-duplex.js`）协作：
- **Planner**：持续读取流式动作并写入有界预规划队列（最多提前 3 个动作，队列满自动反压），上一动作仍在执行时可提前生成下一轮预规划。
- **Executor**：独立串行消费动作队列，桌面输入始终一个接一个执行；执行每个动作前用所属快照做坐标/风险复核，动作失败、坐标冲突或高风险操作立即中止并抢占重规划。
- **Perception**：后台持续轮询控件树/DOM 并抓取变化帧；检测到明显界面变化时推进 `observationVersion` 并发出事件，空闲时直接抢占当前规划重新观察。
- **状态版本与抢占**：动作携带 `runId / epoch / actionId / observationVersion`；用户插话、界面突变、动作失败、高风险审批、模型 `see`/`ask` 都会推进 `epoch` 并清空尚未执行的预规划队列（正在执行的动作仍由 Executor 安全收尾）。预测性预规划动作在执行前会校验观察版本，界面已变则丢弃并重规划。
- **高风险串行审批**：命中发送/删除/支付/提交等高风险动作时先暂停 Planner、清空预规划队列，等用户确认后再执行当前动作；取消则重新规划。
- **可选轻量视觉复核（P2）**：开启「决策模型复核」并配置决策模型后，对预测性动作及界面版本已变化后的点击类动作，先让决策模型结合最新截图/控件摘要判断是否仍然对齐目标，判定偏离则取消并重规划（关闭「决策模型复核」或把决策模型设为「关闭」即可跳过）。
- **运行日志与统计**：日志会输出「事件抢占重规划 / 预规划动作已过期 / 轻量视觉复核判定偏离」等事件；统计栏新增「全双工 规划 / 抢占 / 废弃预判 / 视觉复核」计数。`/api/info` 新增 `skydive-full-duplex` 功能标记。

补充更新（v0.8.6）：① macOS 呼吸灯悬浮窗新增原生固定定位（NSWindowCollectionBehaviorStationary）——点击桌面空白触发“显示桌面 / 台前调度 / Exposé”时，呼吸灯保持在屏幕顶部中央最上层，不再退到下面或被桌面隐藏；其他应用窗口仍正常跟随系统行为。② Skydive 面板改为「上方可滚动内容区 + 底部固定插话条」，滚动日志或预览时“随时插话纠偏”工具条不再跟着跑或遮挡中间内容。③ 修复 Windows UIAutomation 辅助脚本：改用临时 .ps1 文件执行，避免大脚本触发 Windows 命令行长度限制（ENAMETOOLONG）；未指定应用时默认定位前台窗口，前台为空时回退到可见窗口。

补充更新（v0.8.5）：语音待命新增回声抑制——Astra 通过 TTS 播报回复时自动暂停麦克风聆听，播报结束后冷却恢复，并对识别结果做匹配过滤，避免把助手自己说的话识别进任务输入框。

补充更新（v0.8.4）：悬浮呼吸灯的语音流式识别内容实时显示在下方任务输入框中，每次收到新的识别结果整段替换旧内容；开始新一轮聆听时自动清空上一轮内容，识别完成后继续保留在输入框中并可查看/执行。

补充更新（v0.8.3）：SkyDive 顶部悬浮呼吸灯升级为待命小面板——提示信息固定显示在呼吸灯下方（不再使用会被置顶遮挡的系统 tooltip）；默认保持语音聆听，同时在下方提供手动输入框（回车/点击发送，与语音指令走同一条执行链路）；透明区域点击穿透，仅鼠标移到呼吸灯或输入框上时接管鼠标事件。

补充更新（v0.8.2）：应用图标升级为白色圆角外框（参考 macOS Safari 图标风格），内部保留蓝白星形水晶徽标与深蓝星空背景；同步更新 macOS `.icns`、Windows `.ico` 以及网页/PWA 图标（`icon-192.png` / `icon-512.png`，Service Worker 缓存版本递增）。

补充更新（v0.8.1）：Astra Bridge 升级到 v0.2.0，补齐 computer use 14 项能力（AX/UIA 重试与 OCR 降级、全局操作锁/取消/急停、`wait_for` 与校验重试、OCR 坐标与 `click_text`、只读/审批/Token/审计、后台双击/右键/拖拽与输入模式、多窗口/多屏、控件树裁剪、输入后校验、截图/OCR/属性断言与失败诊断、MCP progress/cancel/SSE、Windows UIA helper、设置页「Astra Bridge」、Skydive 复用 Bridge 后台引擎）；详见 `bridge/README.md`。

补充更新（v0.8.0）：语音识别新增可选第二引擎 Whisper（whisper.cpp）。首次向导「语音」页和 Skydive 面板的「语音引擎」下拉都可以在「Apple 本机识别」和「Whisper Small / Whisper Turbo」之间切换：Whisper 引擎依赖 whisper-cli（macOS 可点「安装 whisper 引擎」自动 `brew install whisper.cpp`，或在终端手动装），模型（Small 181 MB / Turbo 547 MB，ggml 量化）下载到用户数据目录 `models/whisper/`，选 Whisper 时若没下载会自动下载并显示进度；录音由内置 `astra-rec`（16kHz 单声道 WAV）完成，再交给 whisper-cli 识别，全程不出本机。Windows 仍使用系统自带语音识别。

## 十五、Astra Bridge（v0.2.0 · OpenSkydive 风格多 Agent MCP 服务）

参考 [OpenSkydive.bot](https://openskydive.bot)，在 `bridge/` 下提供一个独立运行的本地电脑操作 MCP 服务：暴露 `observe`、`act`、`control` 兼容工具与 `computer_* / window_* / session_* / overlay_*` 语义化工具（24 个），**一次意图一次调用**，供 Claude Code、WorkBuddy、豆包工作、DeepSeek Harness、TRAE、Cursor 等任意 MCP 客户端接入。详见 [bridge/README.md](bridge/README.md)。

**启动方式**：启动 Astra 工作台（桌面 App 或 `npm start`）时会自动启动 Astra Bridge（默认 `http://127.0.0.1:18791/mcp`），已有实例会自动复用；也可双击 `start-bridge.command`（macOS）/ `start-bridge.bat`（Windows）独立启动。`ASTRA_NO_BRIDGE=1` 关闭自动启动，`ASTRA_BRIDGE_PORT` 改端口，`ASTRA_BRIDGE_TOKEN` 设 Token。

```bash
node bridge/bin/astra-bridge.js doctor       # 权限/环境自检
node bridge/bin/astra-bridge.js serve        # 启动 HTTP MCP：http://127.0.0.1:18791/mcp
node bridge/bin/astra-bridge.js status       # 运行状态（busy/stopped/config）
node bridge/bin/astra-bridge.js stop|resume|cancel   # 全局停止 / 恢复 / 取消当前操作
node bridge/bin/astra-bridge.js audit --limit 50     # 审计日志
node bridge/bin/astra-bridge.js config claude-code   # 查看客户端配置（trae / workbuddy / 豆包工作 / deepseek 等）
node bridge/test/smoke.js                    # 冒烟测试（39 项）
```

**v0.2.0 新增能力（14 项）**：
1. AX/UIA 首读为空自动重试 3 次，仍为空自动截图 + OCR 降级并在结果标记 `incomplete`；
2. 全局操作锁与互斥排队（默认等 30s，可调 `lock_timeout_ms`），`cancel` 可中止当前动作与 `wait_for`，`stop`/`resume` 全局急停；
3. 新增 `{type:"wait_for", ...}`（`element_exists/element_gone/contains/ocr_contains/window_changed/screenshot_changed/pixel_diff/min_elements/element_attr/focused_title`，`timeout_ms`/`interval_ms`），每步 `verify` 带超时重试；
4. `observe ocr:true` 返回带整屏坐标的 `ocr_boxes`，`act` 可用 `{type:"click_text", text:"..."}` 按文字点击（未预先 OCR 会自动截图识别）；
5. 安全与审计：`data/bridge-config.json` 管理启用/只读/危险动作审批/端口/Token/审计大小；`data/bridge-audit.log` 记录 observe/act/control/config（不记输入正文）并轮转；只读模式只允许 verify/wait/wait_for/dry_run；`require_approval` 拦截 `cmd/ctrl+q/w`、`alt+f4` 等并要求 `approve:true`；支持 Bearer Token；
6. 后台动作补齐：macOS 后台双击（AXPress x2 回退）、右键、拖拽（不移动真实指针）；`type` 支持 `replace/append/clear`，`AX set-value` 失败自动回退剪贴板粘贴并恢复剪贴板；
7. 多窗口/多显示器/隐藏窗口：`observe` 返回 `windows`（含隐藏窗）与 `screens`，`observe`/`act` 可传 `window`（序号/id/标题片段/`list`）；
8. 控件树去重、可交互控件优先；`interactive_only`、`fields` 裁剪；新增 `interactive/value/placeholder/enabled/focused/editable` 字段；
9. 输入模式 `replace/append/clear` 与输入后校验 `expect_text`（默认警告，`strict_input_verify:true` 才失败）；
10. 校验增强：截图 hash 对比（`screenshot_changed`/`pixel_diff`）、OCR 断言（`ocr_contains/ocr_not_contains`）、元素属性断言（`element_attr`）、`focused_title`；失败自动附控件树前 12 条 + 当前窗口 + 诊断截图；
11. MCP 协议：`notifications/progress` 进度通知、`notifications/cancelled` 实时取消、会话上限 32/30 分钟清理、`DELETE /mcp`、`tools.listChanged`、HTTP Streamable SSE（POST/GET）；stdio 通知即时处理；
12. Windows 新增 `src/uia-win.js`（PowerShell + UIAutomationClient + PostMessage），参数与 macOS helper 对齐，支持后台点击/右键/双击/拖拽与控件树/窗口/多屏；
13. Astra 设置新增「Astra Bridge」页签：状态与权限检查、启用/只读/审批开关、端口/Token、保存并重启、停止/恢复/取消、各 Agent 配置一键复制、审计日志查看；
14. Skydive「后台静默」模式优先复用 Bridge 的 `act` 引擎（定位、AX/UIA、定向事件、校验），Bridge 不可用时回退原有工具。

**HTTP 接口补充**：`/health`（含 `action` 与 `config` 摘要）、`GET /control/status`、`POST /control/stop|resume|cancel`、`GET /audit`、`GET/POST /config`；Astra 本地服务新增 `/api/bridge/status|config|audit|clients|control|restart|tool`，设置界面与 Skydive 均通过这些接口与 Bridge 交互。


## 补充更新（v0.14.4 · 对照需求文档补齐 P0 / P1 / P2）

**P0 安全与控制权**
- 截图不落盘（SEC-08）：macOS / Windows 截图与 OCR 临时文件用完立即删除，只保留内存数据；
- 共享运行时锁：`src/runtime-lock.js` 用原子锁文件 `data/runtime-control.lock.json` 协调 Skydive、主对话与 Astra Bridge，`/api/runtime/status|lock` 可查询与手动释放，写操作冲突返回 `runtime-busy`；
- 窗口焦点变化重校验（SEC-11）：Bridge `act` 每步前校验前台进程/窗口位置，变化即返回 `focus-changed` 终止；
- 重要动作语义审批（SEC-06）：点击/输入命中“发送/提交/删除/支付/发布”等语义时要求确认，支持 `confirmation_token` 批准；
- `/computer watch|guide|act 目标` 快捷入口直达 Skydive；
- OpenCode Skill 包：`bridge/skill/computer-use/SKILL.md`、`bridge/opencode.example.json`（启动命令 `node bridge/bin/astra-bridge.js stdio`）。

**P1 体验与工具补齐**
- 语音：实时波形 `#sdVoiceWave`、非按住说话时 VAD 静音自动断句、中英文混合识别 prompt、语音发生时刻的画面/鼠标/剪贴板快照绑定、语音首响延迟指标；
- 感知：自适应持续采集（变化时约 15 FPS、静止时降频）、最近 8 帧变化环形缓冲（支持“刚才那个”）、弹窗/系统通知检测并写入提示词；
- 鼠标/窗口/工具：自然弧线鼠标轨迹（`duration_ms` 默认 220）、剪贴板读写、浏览器标签页管理、窗口最大化/最小化/并排布局、运行中应用列表、`app_launch / window_active / window_tile / clipboard_read|write / browser_tabs / data_transfer / working_context / session_request_confirmation` 等 MCP 工具补齐至 **61** 个；
- 交互：按目标推荐 Watch/Guide/Act/后台/预演模式、系统托盘图标、自定义全局快捷键设置、控制条模式徽标与 Settings 入口；
- 全双工“边思考边执行”默认开启（可关闭退回半双工）。

**P2 高级能力**
- 句级流式语音播报（长回复按句入队，首句立即播报，仍支持 barge-in 打断）；
- Overlay 动画箭头（流动描边）与动态指针；
- 反复流程识别：同一目标成功执行 ≥2 次时主动提示保存为 Workflow / 自动化；
- 性能看板补齐：鼠标操作延迟、急停响应、屏幕变化检测、首次 AI 响应、语音首响、采集 FPS、真实任务数；
- 跨应用数据搬运与用户工作上下文（`data_transfer` / `working_context`）。

版本：Astra 工作台 **v0.20.0**，Astra Bridge **v0.5.0**；`npm test`、`npm run bridge:test`、`test/perf-bench.test.js` 全部通过。
