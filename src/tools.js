'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');
const screen = require('./screen');
const docs = require('./docs');
const browser = require('./browser');
const mcp = require('./mcp');
const projectInsight = require('./project-insight');
const systemControl = require('./system-control');
const mailCalendar = require('./mail-calendar');
const skills = require('./skills/builtin');
const recordFlow = require('./record-flow');
const interpretation = require('./interpretation');
const ctx = require('./agent-context');
const contract = require('./tool-contract');
const acp = require('./acp-uplink');
const speech = require('./speech');
const { createNarrationRecorder } = require('./narration-recorder');

// 口播旁白长录音：分块循环录制（单块 ≤30s 由底层录音器上限决定），转写即时出字幕，支持并行多路
const narration = createNarrationRecorder({
  runChunk: async ({ seconds, locale }) => {
    const r = await speech.transcribe({ seconds, locale, mixed: true });
    return r && r.error ? r : { text: String(r && r.text || '') };
  },
});

const MAX_OUTPUT = 24000;
const DATA_DIR = process.env.ASTRA_DATA_DIR ? path.resolve(process.env.ASTRA_DATA_DIR) : path.join(__dirname, '..', 'data');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

// 加载用户技能包目录（P2-8）；失败不影响内置技能
try { skills.initUserSkills(DATA_DIR); } catch (_) {}
const BACKUP_INDEX = path.join(BACKUP_DIR, 'index.json');
const MAX_BACKUPS = 200;

function loadBackupIndex() {
  try {
    const raw = JSON.parse(fs.readFileSync(BACKUP_INDEX, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch (_) {
    return [];
  }
}

function saveBackupIndex(list) {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.writeFileSync(BACKUP_INDEX, JSON.stringify(list.slice(-MAX_BACKUPS), null, 2), 'utf8');
  } catch (_) {
    /* ignore */
  }
}

/** 修改文件前先保存一份快照（不存在则记录 created），供 undo_file 撤销 */
function snapshotBeforeChange(filePath) {
  try {
    const idx = loadBackupIndex();
    const id = `b_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let entry;
    if (fs.existsSync(filePath)) {
      const st = fs.statSync(filePath);
      if (st.isFile() && st.size <= 8 * 1024 * 1024) {
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
        const blob = path.join(BACKUP_DIR, id + '.bak');
        fs.copyFileSync(filePath, blob);
        entry = { id, path: filePath, existed: true, blob: id + '.bak', ts: Date.now(), size: st.size };
      } else {
        entry = { id, path: filePath, existed: true, skipped: true, ts: Date.now() };
      }
    } else {
      entry = { id, path: filePath, existed: false, ts: Date.now() };
    }
    idx.push(entry);
    saveBackupIndex(idx);
    return entry;
  } catch (_) {
    return null;
  }
}

function clip(text, max) {
  const s = String(text ?? '');
  const limit = max || MAX_OUTPUT;
  if (s.length <= limit) return s;
  return s.slice(0, limit) + `\n…（输出过长，已截断，共 ${s.length} 字符）`;
}

function resolvePath(workspace, p) {
  const base = workspace || process.cwd();
  if (!p || typeof p !== 'string') return base;
  return path.isAbsolute(p) ? path.normalize(p) : path.resolve(base, p);
}

/* ------------------------------ 工具定义 ------------------------------ */

const TOOLS = [
  {
    name: 'run_command',
    description:
      '在本机执行一条终端命令（macOS/Linux 使用 bash，Windows 使用 PowerShell），返回退出码、标准输出和标准错误。适合运行脚本、构建、测试、查看系统信息、安装依赖等。涉及删除、覆盖、发布等有副作用的命令要谨慎。命令默认超时 120 秒。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的完整命令' },
        cwd: {
          type: 'string',
          description: '可选，命令执行目录，相对路径基于工作目录；不传则使用工作目录',
        },
      },
      required: ['command'],
    },
  },
  {
    name: 'read_file',
    description: '读取一个文本文件的内容，可选指定起始行号和读取行数。适合查看代码、配置、日志、文档。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，绝对路径或相对工作目录的路径' },
        offset: { type: 'integer', description: '可选，从第几行开始读（从 1 开始）' },
        limit: { type: 'integer', description: '可选，最多读取多少行，默认 400 行' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: '创建或覆盖写入一个文本文件（会自动创建上级目录）。适合新建文件或整体重写文件。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        content: { type: 'string', description: '写入的完整文本内容' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: '对已有文件做精确文本替换：old_text 必须在文件中唯一出现一次，否则报错。适合小范围修改代码。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        old_text: { type: 'string', description: '要被替换的原文（需与文件中内容完全一致，包括缩进和换行）' },
        new_text: { type: 'string', description: '替换后的新文本' },
      },
      required: ['path', 'old_text', 'new_text'],
    },
  },
  {
    name: 'list_dir',
    description: '列出目录下的文件和子目录，显示类型、大小。用于了解项目结构。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目录路径，不传则列出工作目录' },
        recursive: { type: 'boolean', description: '可选，是否递归列出（默认 false，最多 3 层）' },
      },
    },
  },
  {
    name: 'search_files',
    description: '按文件名在目录树下查找文件/子目录，支持 glob（* ?）与大小写不敏感子串匹配；自动跳过 node_modules、.git、dist、build 等依赖与构建目录。适合“找某个配置/脚本/组件在哪”。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '文件名片段（大小写不敏感）或 glob，如 *.config.js、report、login*.ts' },
        path: { type: 'string', description: '可选，起始目录，不传则从工作目录开始' },
        limit: { type: 'integer', description: '可选，最多返回条数，默认 50' },
        include_dirs: { type: 'boolean', description: '可选，是否也匹配子目录名，默认 true' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'grep_content',
    description: '在文本文件里按内容搜索（支持正则或普通文本），返回“文件:行号: 匹配行”及可选上下文；自动跳过二进制、超大文件与依赖/构建目录。适合“某个函数/字符串/配置项在哪些文件出现”。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '搜索内容：普通文本或 JavaScript 正则表达式，如 fetch(、error_code|ErrorCode' },
        path: { type: 'string', description: '可选，起始目录，不传则从工作目录开始' },
        glob: { type: 'string', description: '可选，文件名 glob 过滤，如 *.js、*.md' },
        case_insensitive: { type: 'boolean', description: '可选，是否忽略大小写，默认 false' },
        context: { type: 'integer', description: '可选，匹配行上下各显示几行，默认 0' },
        limit: { type: 'integer', description: '可选，最多返回匹配条数，默认 50' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'web_fetch',
    description: '抓取一个网页或文档的文本内容（自动去掉 HTML 标签），返回纯文本，最多约 15000 字符。适合查资料、看文档、读新闻。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '以 http:// 或 https:// 开头的完整网址' },
      },
      required: ['url'],
    },
  },
  {
    name: 'web_search',
    description: '用关键词在互联网上搜索，返回若干条标题、链接和摘要。需要最新信息或不知道去哪找资料时使用。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词，可以用中文或英文' },
        count: { type: 'integer', description: '可选，返回结果数量，默认 6，最多 10' },
      },
      required: ['query'],
    },
  },
  {
    name: 'screenshot',
    description:
      '截取当前整个屏幕并返回截图图片和图像尺寸（宽 x 高，像素）。需要看屏幕、操作桌面软件时第一步先调用它。之后 mouse_click 的 x、y 坐标就使用这张截图的像素坐标（左上角为 0,0）。可选传 x、y、width、height 只截取屏幕的一部分（用于放大查看某个区域，省流量）；区域截图的返回说明会写明图中坐标如何换算成整屏坐标。多显示器时传 display（显示器序号，从 0 开始）截取指定显示器；bounds 可直接传 {x,y,width,height} 窗口区域。传 ocr=true 时会额外对截图做文字识别（OCR），适合不支持看图的模型。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer', description: '可选，区域左上角横坐标（截图像素）' },
        y: { type: 'integer', description: '可选，区域左上角纵坐标（截图像素）' },
        width: { type: 'integer', description: '可选，区域宽度（像素，最小 8）' },
        height: { type: 'integer', description: '可选，区域高度（像素，最小 8）' },
        display: { type: 'integer', description: '可选，多显示器时指定显示器序号（从 0 开始），默认主屏' },
        bounds: { type: 'object', description: '可选，窗口/区域矩形 {x,y,width,height}，与 x/y/width/height 二选一' },
        ocr: { type: 'boolean', description: '可选，是否对截图做文字识别（OCR）并返回识别文字' },
      },
      required: [],
    },
  },
  {
    name: 'mouse_click',
    description:
      '在屏幕坐标 (x, y) 处点击鼠标。x、y 使用最近一次 screenshot 返回的截图像素坐标。button 可选 left（默认）/ right / middle；count 为点击次数，1 单击、2 双击。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number', description: '横坐标（截图像素）' },
        y: { type: 'number', description: '纵坐标（截图像素）' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标按键，默认 left' },
        count: { type: 'integer', description: '点击次数：1 单击（默认），2 双击' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'ax_act',
    description:
      '静默操作：通过系统辅助功能 API 直接“按”到控件上，不移动真实鼠标指针，也不会抢走前台焦点（Background 后台模式用）。mode=press 按下坐标处的按钮/控件，mode=focus 聚焦坐标处的输入框，mode=set-value 直接写入当前聚焦输入框的文字。坐标使用最近一次 screenshot 的像素坐标。仅 macOS。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['press', 'focus', 'set-value'], description: 'press / focus / set-value' },
        x: { type: 'number', description: '横坐标（切图或整屏坐标）' },
        y: { type: 'number', description: '纵坐标' },
        text: { type: 'string', description: 'mode=set-value 时要写入的文字' },
      },
      required: ['mode'],
    },
  },
  {
    name: 'mouse_drag',
    description:
      '按住鼠标左键从 (from_x, from_y) 拖拽到 (to_x, to_y)，坐标使用最近一次 screenshot 的像素坐标。适用于拖动窗口、选中文字、拖拽文件或滑块。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        from_x: { type: 'number', description: '起点横坐标' },
        from_y: { type: 'number', description: '起点纵坐标' },
        to_x: { type: 'number', description: '终点横坐标' },
        to_y: { type: 'number', description: '终点纵坐标' },
      },
      required: ['from_x', 'from_y', 'to_x', 'to_y'],
    },
  },
  {
    name: 'mouse_drag_path',
    description:
      '沿一条多点折线轨迹拖拽鼠标（用于画曲线、绕开遮挡、沿路径拖动）。points 为坐标点数组，至少 2 个：[{x,y}, {x,y}, ...]，首尾为起终点，中间为途经点。坐标使用最近一次 screenshot 的像素坐标。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        points: {
          type: 'array',
          description: '轨迹坐标点数组，至少 2 个',
          items: {
            type: 'object',
            properties: { x: { type: 'number' }, y: { type: 'number' } },
            required: ['x', 'y'],
          },
        },
      },
      required: ['points'],
    },
  },
  {
    name: 'list_displays',
    description: '枚举本机所有显示器（序号、边界坐标和宽高），用于多显示器场景下选择截图或定位跨屏窗口。',
    risky: false,
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'type_text',
    description:
      '向当前获得输入焦点的位置输入一段文字（通过剪贴板粘贴，支持中文、emoji 和换行）。使用前先用 mouse_click 点中输入框，或确认光标已在输入框内。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要输入的文字' },
      },
      required: ['text'],
    },
  },
  {
    name: 'key_press',
    description:
      '按下键盘按键或组合键。例如 "Enter"、"Tab"、"Escape"、"Backspace"、"Delete"、"Up"、"Down"、"PageDown"、"F5"、"ctrl+c"、"ctrl+shift+t"、"cmd+space"（macOS）。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        keys: { type: 'string', description: '按键或组合键，如 Enter、ctrl+c、cmd+space' },
      },
      required: ['keys'],
    },
  },
  {
    name: 'scroll',
    description: '滚动鼠标滚轮。direction 为 up / down / left / right，amount 为滚动格数（默认 3）。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: '滚动方向' },
        amount: { type: 'integer', description: '滚动格数，默认 3' },
      },
      required: ['direction'],
    },
  },
  {
    name: 'wait',
    description: '等待一段时间（毫秒），用于等界面加载、动画结束或应用响应。最长 10000 毫秒。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        ms: { type: 'integer', description: '等待毫秒数，默认 1000，最大 10000' },
      },
      required: ['ms'],
    },
  },
  {
    name: 'update_todos',
    description:
      '更新当前任务的待办清单（会显示在界面上），适合多步骤复杂任务：开始前列出计划，每完成一步或改变计划时调用。todos 是完整的最新清单，status 取 pending / in_progress / completed。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: '完整的最新任务清单',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: '步骤描述' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: '状态' },
            },
            required: ['content', 'status'],
          },
        },
      },
      required: ['todos'],
    },
  },
  {
    name: 'set_goal',
    description: '设定或更新当前任务的总目标与验收标准，独立于待办清单。长任务、上下文被压缩或中途打断后，系统会一直把该目标带回给你，避免偏离最初要达成的结果。开始一个明确任务时调用一次；目标或验收标准变化时再更新。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '本次任务要达成的最终目标（一句话说清结果）' },
        criteria: { type: 'string', description: '可选，验收标准：怎样算完成、可核对的条件' },
      },
      required: ['goal'],
    },
  },
  {
    name: 'ask_user',
    description: '需要用户在几个方案/选项之间做选择，或确认关键决策时调用。要问的问题写进 question，可选方案写进 options（字符串数组，每项一句话）；用户点选或自行补充后，选择结果会返回给你。不要在正文里用编号罗列反问，统一通过本工具征询。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '需要用户确认或选择的问题，一句话说清背景与要拍板的点' },
        options: { type: 'array', items: { type: 'string' }, description: '可选方案，每项一句话；没有并列方案、只做确认时可省略' },
      },
      required: ['question'],
    },
  },
  {
    name: 'inspect_runtime',
    description: '查看当前运行时：已注册工具清单、已加载技能、操作系统与工作目录。只读取信息，不执行任何操作。创造模式用于了解当前可组合哪些能力。',
    risky: false,
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'run_tool_batch',
    description: '程序化批量编排：一次传入多个工具调用，按给定顺序依次执行，逐项返回成功/失败与结果。适合步骤多、逻辑清晰的批量或串联任务（如批量改名、整套流程），减少逐工具往返。批次内仍遵守现有权限与高危确认规则；不要在批次里再嵌套本工具。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        calls: {
          type: 'array',
          description: '按顺序执行的工具调用数组',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '工具名' },
              args: { type: 'object', description: '工具参数' },
            },
            required: ['name'],
          },
        },
      },
      required: ['calls'],
    },
  },
  {
    name: 'run_script',
    description: 'PTC 脚本沙箱：在隔离的 JS 沙箱里执行你写的编排脚本，可用条件、循环、变量自由组合已注册工具。脚本内可用：tool(name, args) 调用工具（返回 { result, error, images }）、log(...) 记录日志、args 读取传入参数；最后一个表达式或 return 的值作为脚本返回结果。沙箱访问不到 require / process / 全局对象；脚本限时 10 秒。适合需要先判断上一步结果再决定下一步、循环批量处理等 run_tool_batch 表达不了的编排逻辑。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        script: { type: 'string', description: 'JS 脚本语句/函数体，可 async 调用 tool(...)' },
        args: { type: 'object', description: '注入脚本的参数对象（可选）' },
      },
      required: ['script'],
    },
  },
  {
    name: 'undo_file',
    description: '撤销（还原）某个文件最近一次被 write_file / edit_file 修改前的内容。如果该文件当时是新建的，会把它删除。适合改坏了需要回滚。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要还原的文件路径' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_backups',
    description: '列出可撤销的文件修改快照（最近的在前），可用于确认哪些文件可以 undo_file 还原。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '可选，只看某个文件' },
        limit: { type: 'integer', description: '最多返回条数，默认 20' },
      },
    },
  },
  {
    name: 'ocr_image',
    description: '对一张本地图片做 OCR 文字识别并返回识别出的文字。可读取 screenshot 返回的截图文件，适合模型不看图或需要精确抄录屏幕上文字的场景。',
    risky: false,
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '图片文件路径（如最近一次 screenshot 返回的截图文件路径）' } },
      required: ['path'],
    },
  },
  {
    name: 'read_document',
    description: '读取并解析办公文档：txt/md/csv/json 等文本、docx、xlsx（首个工作表按 TSV 输出）、pptx（各页文字）、pdf；macOS 还支持 doc/rtf/odt。返回提取出的文本内容。',
    risky: false,
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '文档路径' } },
      required: ['path'],
    },
  },
  {
    name: 'create_document',
    description: '把内容生成办公文档保存到指定路径：.docx（Word，支持 #/##/### 标题、- 列表、**加粗**）、.xlsx（Excel，内容按行、单元格用制表符或逗号分隔，首行可做表头）、.pptx（PPT，每张幻灯片用 # 标题，片间用 --- 分隔）、.md/.html/.csv/.txt/.json，macOS 还支持 .pdf。写已有文件前会自动备份快照。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '保存路径，扩展名决定格式，如 report.docx、data.xlsx、deck.pptx、notes.md' },
        content: { type: 'string', description: '文档内容（docx 用 Markdown 风格文本；xlsx 用 TSV/CSV 文本；pptx 每片 # 标题、--- 分隔幻灯片）' },
        format: { type: 'string', description: '可选，显式指定格式：docx/xlsx/pptx/pdf/md/html/csv/txt' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'spawn_subagents',
    description: '并行派出最多 4 个只读子 Agent 同时调研多个独立子问题（它们只能读文件、列目录、抓网页、搜索，不能改文件或操作电脑），各自返回结论。适合把复杂调研任务拆成多个并行子任务。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: '并行子任务列表（1-4 个）',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: '子任务标题' },
              role: { type: 'string', description: '可选：子 Agent 扮演的角色，如 数据分析师 / 调研员 / 前端开发，仅用于限定该子任务的职责视角' },
              prompt: { type: 'string', description: '交给子 Agent 的完整问题说明' },
            },
            required: ['title', 'prompt'],
          },
        },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'open_url',
    description: '用系统默认浏览器打开一个网址（不需要浏览器自动化时使用；后续可以配合 screenshot 查看页面）。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '以 http:// 或 https:// 开头的网址' },
      },
      required: ['url'],
    },
  },
  {
    name: 'open_app',
    description: '按应用名称直接打开本机应用（macOS 用 open -a，Windows 用开始菜单；支持中文别名如 文本编辑器/计算器/系统设置/终端/访达/备忘录）。比模拟点击 Spotlight 或开始菜单更快更可靠。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '应用名称或别名，例如「文本编辑器」「计算器」「Safari」「notepad」' },
      },
      required: ['name'],
    },
  },
  {
    name: 'system_control',
    description: '确定性控制系统设置里的常见开关：蓝牙（bluetooth）、Wi-Fi（wifi）。action=open 只打开面板，on 开启，off 关闭，toggle 切换；通过辅助功能读取并复核开关状态，不依赖视觉找按钮。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['bluetooth', 'wifi'], description: '要控制的开关' },
        action: { type: 'string', enum: ['open', 'on', 'off', 'toggle'], description: 'open=仅打开面板，on=开启，off=关闭，toggle=切换' },
        text: { type: 'string', description: '自然语言指令，可直接由工具解析目标与动作' },
      },
    },
  },
  {
    name: 'agent_context',
    description: '操作电脑规范上下文：inspect=查看句柄/坐标约定/恢复策略表；follow-modal=按窗口列表把绑定跟随到模态弹窗（或弹窗关闭后切回主窗）；migrate-display=窗口跨显示器时迁移句柄绑定；recover=把一次失败操作按恢复表自动执行闭环（刷新控件树→重试、重新聚焦→重试、重绑句柄→重试，歧义列候选不猜，权限/找不到如实终止）；invalidate-ax/release-handle=缓存与句柄管理。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['inspect', 'follow-modal', 'migrate-display', 'recover', 'invalidate-ax', 'release-handle'], description: 'inspect=查看上下文；follow-modal=模态弹窗主动跟随；migrate-display=跨显示器句柄迁移；recover=按恢复表自动重试闭环；invalidate-ax=使控件树缓存失效；release-handle=释放某应用句柄' },
        key: { type: 'string', description: '应用名称或句柄 key' },
        windows: { type: 'array', description: 'follow-modal：当前应用的窗口列表 [{id,title,app,role,isModal,focused,x,y,w,h}]，按前台层级排列' },
        displays: { type: 'array', description: 'migrate-display：显示器列表 [{id,x,y,w,h,primary}]' },
        rect: { type: 'object', description: 'migrate-display：目标窗口当前矩形 {x,y,w,h}' },
        operation: { type: 'object', description: 'recover：要执行的操作 {tool:"click"|"type_text"|"key_press"|"ax_act"|..., args:{...}}，失败后按恢复表自动闭环' },
      },
    },
  },
  {
    name: 'run_skill',
    description: '执行 Skydive 确定性技能：把一句明确指令（如「打开百度」「百度一下 天气」「打开深色模式」「音量调到 50」「静音」「锁屏」「退出微信」「下一首」「最小化窗口」「左半屏」「列出标签页」「剪贴板里是什么」「现在几点」「电量多少」「打开下载文件夹」「提醒我买牛奶」「截个图」「粘贴」「输入你好」「向下滚动」）直接解析并执行，不依赖大模型看图。命中且成功时返回 result；matched=false 或 fallback=true 表示没有技能能可靠处理，应交给通用 Computer Use 流程。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '自然语言指令，按注册表优先级匹配技能' },
        skill: { type: 'string', description: '可选，直接指定技能名跳过匹配（如 system.toggle、web.open）' },
        params: { type: 'object', description: '可选，配合 skill 使用的参数对象' },
      },
    },
  },
  {
    name: 'delegate_agent',
    description: '把编码/调研子任务委派给本机已安装并登录的命令行 Agent（claude=Claude Code、codex=Codex CLI、opencode=OpenCode、gemini=Gemini CLI，或用 ASTRA_AGENT_CUSTOM 配置的自定义命令），等待其输出结果。适合复杂代码修改、仓库分析等。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'agent 名称：claude / codex / opencode / gemini 或自定义名称' },
        task: { type: 'string', description: '交给该 Agent 的完整任务描述（目标、约束、验收标准）' },
        timeout_s: { type: 'integer', description: '可选，最长等待秒数，默认 180，最大 600' },
      },
      required: ['agent', 'task'],
    },
  },
  {
    name: 'acp_list',
    description: '探测本机可用的 ACP（Agent Client Protocol）命令行 Agent（codex-acp / claude-agent-acp / qwen / gemini / qodercli），用于会话化委派。',
    risky: false,
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'acp_start',
    description: '启动一个 ACP 会话，返回一个 session_id；外部 Agent 的权限请求会回流到本地确认入口，默认不自动批准。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'ACP Agent 名称（见 acp_list 结果）' },
        cwd: { type: 'string', description: '可选，工作目录' },
      },
      required: ['agent'],
    },
  },
  {
    name: 'acp_prompt',
    description: '向已启动的 ACP 会话发送任务或纠偏指令（steer），等待结果；适合多轮协作。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        text: { type: 'string', description: '任务描述或纠偏指令' },
      },
      required: ['session_id', 'text'],
    },
  },
  {
    name: 'acp_progress',
    description: '读取 ACP 会话的进度事件（since 为上次返回的 next 游标）。',
    risky: false,
    parameters: {
      type: 'object',
      properties: { session_id: { type: 'string' }, since: { type: 'integer' } },
      required: ['session_id'],
    },
  },
  {
    name: 'acp_cancel',
    description: '取消 ACP 会话当前作业，或停止并清理整个会话。',
    risky: false,
    parameters: {
      type: 'object',
      properties: { session_id: { type: 'string' }, stop: { type: 'boolean', description: 'true 表示彻底停止会话' } },
      required: ['session_id'],
    },
  },
  {
    name: 'overlay_highlight',
    description: '在屏幕上绘制高亮框（普通对话/Skydive 共用的透明叠加层，不执行鼠标键盘操作），可附带文字并在 duration_ms 后自动消失。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' },
        label: { type: 'string' }, step: { type: 'integer' }, duration_ms: { type: 'integer', description: '默认 4000；0 表示保留到 overlay_clear' },
      },
      required: ['x', 'y', 'width', 'height'],
    },
  },
  {
    name: 'overlay_circle',
    description: '在屏幕坐标 (x,y) 绘制脉冲圆圈标注，可带文字/步骤编号并在 duration_ms 后自动消失。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' }, y: { type: 'number' }, radius: { type: 'number' },
        label: { type: 'string' }, step: { type: 'integer' }, duration_ms: { type: 'integer' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'overlay_rectangle',
    description: '在屏幕指定区域绘制矩形框标注，可带文字/步骤编号并在 duration_ms 后自动消失。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' },
        label: { type: 'string' }, step: { type: 'integer' }, duration_ms: { type: 'integer' },
      },
      required: ['x', 'y', 'width', 'height'],
    },
  },
  {
    name: 'overlay_arrow',
    description: '从 (x,y) 指向 (to_x,to_y) 绘制箭头标注，可带文字并在 duration_ms 后自动消失。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' }, y: { type: 'number' }, to_x: { type: 'number' }, to_y: { type: 'number' },
        label: { type: 'string' }, step: { type: 'integer' }, duration_ms: { type: 'integer' },
      },
      required: ['x', 'y', 'to_x', 'to_y'],
    },
  },
  {
    name: 'overlay_text',
    description: '在屏幕坐标 (x,y) 附近显示文字说明/步骤提示，自动消失。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' }, y: { type: 'number' }, text: { type: 'string' },
        step: { type: 'integer' }, duration_ms: { type: 'integer' },
      },
      required: ['text'],
    },
  },
  {
    name: 'overlay_spotlight',
    description: '聚光灯标注：压暗全屏并突出显示指定矩形区域，可带文字说明。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' },
        label: { type: 'string' }, duration_ms: { type: 'integer' },
      },
      required: ['x', 'y', 'width', 'height'],
    },
  },
  {
    name: 'overlay_clear',
    description: '立即清除屏幕上的全部叠加标注。',
    risky: false,
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'list_apps',
    description: '列出当前正在运行的图形应用（名称），用于识别用户工作上下文或确认应用是否已启动。',
    risky: false,
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'window_active',
    description: '读取当前前台活动窗口：应用、窗口标题、位置尺寸与鼠标位置。',
    risky: false,
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'close_app',
    description: '请求关闭本机应用（例如「备忘录」「Safari」），禁止关闭 Astra 自身。',
    risky: true,
    parameters: { type: 'object', properties: { app: { type: 'string', description: '应用名称' } }, required: ['app'] },
  },
  {
    name: 'clipboard_read',
    description: '读取系统剪贴板中的文本。',
    risky: false,
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'clipboard_write',
    description: '把文本写入系统剪贴板，便于跨应用粘贴。',
    risky: false,
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'mail_compose',
    description: '在本机邮件客户端新建一封邮件草稿（填好收件人/抄送/主题/正文），不会自动发送；发送需用户在客户端内确认。macOS 走 Mail.app，其他系统走系统默认邮件客户端 mailto。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '收件人邮箱，多个用逗号分隔' },
        cc: { type: 'string', description: '抄送邮箱，多个用逗号分隔' },
        subject: { type: 'string', description: '邮件主题' },
        body: { type: 'string', description: '邮件正文' },
      },
    },
  },
  {
    name: 'calendar_create',
    description: '在本机日历新建一个日程。macOS 直接写入 Calendar.app；Windows/Linux 无统一原生日历通道，会把日程摘要复制到剪贴板并打开日历应用，需手动新建。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '日程标题' },
        start: { type: 'string', description: '开始时间，建议格式 YYYY-MM-DD HH:MM' },
        end: { type: 'string', description: '结束时间，留空默认 1 小时后' },
        location: { type: 'string', description: '地点' },
        notes: { type: 'string', description: '备注' },
      },
      required: ['title', 'start'],
    },
  },
  {
    name: 'browser_tabs',
    description: '管理前台浏览器标签页：list / switch / close / new（url）。',
    risky: false,
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'switch', 'close', 'new'] }, index: { type: 'integer' }, url: { type: 'string' } }, required: ['action'] },
  },
  {
    name: 'browser_act',
    description: '在前台浏览器当前页面按定位器原生操作：click 点击、type 填写、select 下拉选择、read 读取页面元素清单。优先按可见文字 / aria 标签 / 占位符 / 角色匹配，命中后走页面原生点击或填表，不依赖截图坐标；未命中时返回错误，再用坐标点击兜底。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'type', 'select', 'read'] },
        text: { type: 'string', description: '元素可见文字（精确或包含匹配）' },
        label: { type: 'string', description: 'aria-label / 标签名匹配' },
        role: { type: 'string', description: '角色，如 button / link / textbox / tab' },
        tag: { type: 'string', description: 'HTML 标签，如 a / button / input / select' },
        index: { type: 'integer', description: '页面元素清单序号（从 0 开始）' },
        value: { type: 'string', description: 'type 时填入的文字；select 时选项值或文字' },
        enter: { type: 'boolean', description: 'type 后是否按回车提交' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_read',
    description: '只读读取前台浏览器当前页面：extract 抽正文/Markdown（标题/段落/列表/表格），readall 按选择器批量抽卡片字段（text/href，limit 上限），find 关键词命中，text 区域纯文本截断，evaluate 只读 JS 兜底（禁写操作/外联/导航）。不移动鼠标、不改页面。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['extract', 'readall', 'find', 'text', 'evaluate'] },
        selector: { type: 'string', description: 'readall / text 的 CSS 选择器；留空时 readall 取链接，text 取整页正文' },
        fields: { type: 'object', description: 'readall 字段：{ text: true, href: true }' },
        limit: { type: 'integer', description: 'readall 抽取条数上限（1–100）' },
        keyword: { type: 'string', description: 'find 的关键词' },
        maxChars: { type: 'integer', description: 'extract / text 返回字符上限' },
        source: { type: 'string', description: 'evaluate 的只读页面内 JS（需带 return，限 1500 字符）' },
      },
      required: ['action'],
    },
  },
  {
    name: 'record_flow_blocks',
    description: '把演示录制事件流（点击/输入/快捷键/滚动/切窗）转成可复用流程内容块：意图、步骤、可变参数、固定规则、预期结果与口播证据；只做归纳，不执行操作。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        events: { type: 'array', description: '录制事件数组（含 type/ts/x/y/chars/mods 等）' },
        name: { type: 'string', description: '流程名称（可选，缺省从口播推断）' },
        narration: { type: 'string', description: '口播转写文本（可选，缺则标注缺口播证据）' },
        duration_ms: { type: 'number', description: '录制时长（毫秒）' },
      },
      required: ['events'],
    },
  },
  {
    name: 'record_flow_save',
    description: '审核确认后的流程内容块：校验产物一致性、注册为可检索技能条目、持久化到本机，并生成 SKILL.md 文本。坐标为参考快照，不固化复现。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        blocks: { type: 'object', description: 'record_flow_blocks 返回并经用户审核修改后的流程块' },
        export_markdown: { type: 'boolean', description: '是否在结果中附带 SKILL.md 文本' },
      },
      required: ['blocks'],
    },
  },
  {
    name: 'record_flow_list',
    description: '列出本机已保存的演示录制流程（名称、步骤数、参数、口播证据）。',
    risky: false,
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'record_flow_remove',
    description: '按名称删除已保存的演示录制流程及其注册表条目。',
    risky: true,
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  },
  {
    name: 'narration_start',
    description: '启动一路口播旁白长录音：按分块循环录制（单块 ≤30s），每块转写完即时产出字幕行，支持并行多路；达到时长上限自动收束。可作录制闭环的口播证据来源。',
    risky: true,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '旁白名称' },
        chunk_seconds: { type: 'integer', description: '单块秒数（5–30，默认 30）' },
        max_minutes: { type: 'number', description: '总时长上限（分钟，默认 30）' },
        locale: { type: 'string', description: '识别语言，默认 zh-CN' },
      },
    },
  },
  {
    name: 'narration_status',
    description: '查询旁白录音会话：实时字幕行、已拼接全文、块数与状态（不传 id 返回全部会话）。',
    risky: false,
    parameters: { type: 'object', properties: { id: { type: 'string' } } },
  },
  {
    name: 'narration_stop',
    description: '停止旁白录音会话：当前块录完即收，返回全量转写文本（可直接作为 record_flow_blocks 的 narration）。',
    risky: false,
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'interpretation_start',
    description: '开启 AI 同传会话：持续听取现场/通话语音并实时转写翻译。会话异步进行；译文只在会话内展示，原文结束后归档。',
    risky: false,
    parameters: {
      type: 'object',
      properties: {
        source_lang: { type: 'string', description: '源语言，如 zh-CN' },
        target_lang: { type: 'string', description: '目标语言，如 en-US' },
        speak_translation: { type: 'boolean', description: '是否播报译文' },
      },
    },
  },
  {
    name: 'interpretation_entry',
    description: '向进行中的同传会话追加一条原文转写（STT 结果），返回条目索引；译文由翻译通道完成后回写。',
    risky: false,
    parameters: { type: 'object', properties: { id: { type: 'string' }, source: { type: 'string' } }, required: ['id', 'source'] },
  },
  {
    name: 'interpretation_translate',
    description: '回写同传某条目的译文（仅会话内展示，不归档译文）。',
    risky: false,
    parameters: { type: 'object', properties: { id: { type: 'string' }, index: { type: 'integer' }, translation: { type: 'string' } }, required: ['id', 'index', 'translation'] },
  },
  {
    name: 'interpretation_update',
    description: '更新同传会话设置：目标语言、源语言、是否播报译文。',
    risky: false,
    parameters: { type: 'object', properties: { id: { type: 'string' }, target_lang: { type: 'string' }, source_lang: { type: 'string' }, speak_translation: { type: 'boolean' } }, required: ['id'] },
  },
  {
    name: 'interpretation_stop',
    description: '结束同传会话并归档原文条目（译文不归档）。',
    risky: false,
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'interpretation_recording',
    description: '查询同传会话状态与已有条目（进行中读内存，已结束读归档原文）。',
    risky: false,
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'interpretation_list',
    description: '列出当前进行中的同传会话。',
    risky: false,
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'interpretation_history',
    description: '回览历史同传会话：归档目录中的全部记录（含进行中检查点快照），按时间倒序，返回 id/条数/预览；配合 interpretation_recording 可回看内容。',
    risky: false,
    parameters: { type: 'object', properties: { limit: { type: 'integer', description: '最多返回条数，默认 50' } } },
  },
  {
    name: 'interpretation_minutes',
    description: '导出同传纪要：Markdown 表格（时间/原文/译文）或 JSON，写入数据目录并返回路径。进行中的会话导出阶段性纪要。',
    risky: false,
    parameters: { type: 'object', properties: { id: { type: 'string' }, format: { type: 'string', enum: ['md', 'json'], description: '默认 md' } }, required: ['id'] },
  },
  {
    name: 'transfer_data',
    description: '跨应用数据搬运：将 text（或 source_app 的选中内容）粘贴到 target_app，可 submit 回车提交。',
    risky: true,
    parameters: { type: 'object', properties: { text: { type: 'string' }, source_app: { type: 'string' }, target_app: { type: 'string' }, submit: { type: 'boolean' } } },
  },
  {
    name: 'working_context',
    description: '汇总用户当前工作上下文：前台窗口、鼠标位置、剪贴板摘要、浏览器页面、运行应用。',
    risky: false,
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'window_state',
    description: '最大化 / 最小化 / 还原窗口（state: maximize|minimize|restore），可指定 app，默认前台窗口。',
    risky: false,
    parameters: { type: 'object', properties: { state: { type: 'string', enum: ['maximize', 'minimize', 'restore'] }, app: { type: 'string' } }, required: ['state'] },
  },
  {
    name: 'window_tile',
    description: '把窗口并排摆放到屏幕位置：left / right / top / bottom / top-left / top-right / bottom-left / bottom-right / center / full。',
    risky: false,
    parameters: { type: 'object', properties: { position: { type: 'string' }, app: { type: 'string' } }, required: ['position'] },
  },
];

TOOLS.push({
  name: 'project_analyze',
  description: '一次完成项目语义分析：识别 Node/Python/Java/Flutter/Rust/Go 等技术栈、依赖、入口、模块引用、测试、CI 与 Git 变更。分析目录或仓库时优先调用本工具，不要反复 list_dir。',
  parameters: { type: 'object', properties: { path: { type: 'string', description: '项目目录，默认工作区' }, maxFiles: { type: 'number', description: '最大扫描文件数，默认 700' }, format: { type: 'string', enum: ['json', 'markdown'], description: '默认 json；markdown 返回确定性摘要' } }, required: [] },
});
function listTools() {
  const extra = [];
  for (const t of mcp.getToolDefs()) extra.push({ ...t, risky: true });
  for (const t of browser.getToolDefs()) extra.push({ ...t, risky: Boolean(t.risky) });
  return [...TOOLS, ...extra].map(contract.decorateSchema);
}

/* ------------------------------ 统一参数校验（P0-1） ------------------------------ */

function findToolDef(name) {
  return TOOLS.find((t) => t.name === name) || null;
}

// 按 schema 类型做宽松转换；无法转换时标记 invalid，交由上层返回参数错误
function coerceArg(prop, val) {
  if (val == null) return { val, missing: true };
  const type = prop && prop.type;
  switch (type) {
    case 'integer':
    case 'number': {
      if (typeof val === 'number') return { val };
      if (typeof val === 'string' && val.trim() !== '') {
        const n = Number(val);
        if (!Number.isNaN(n)) return { val: n };
      }
      return { val, invalid: true };
    }
    case 'boolean': {
      if (typeof val === 'boolean') return { val };
      if (val === 'true') return { val: true };
      if (val === 'false') return { val: false };
      return { val, invalid: true };
    }
    case 'string': {
      if (typeof val === 'string') return { val };
      return { val: String(val) };
    }
    default:
      return { val };
  }
}

// 校验必填项与类型；通过后返回规范化后的参数对象。
// 返回 { ok, args, error, code, missing }
function validateToolArgs(name, args) {
  const def = findToolDef(name);
  const base = args && typeof args === 'object' ? args : {};
  if (!def || !def.parameters) return { ok: true, args: base };
  const props = def.parameters.properties || {};
  const required = def.parameters.required || [];
  const out = { ...base };

  const missing = [];
  for (const key of required) {
    const v = out[key];
    // 空串留给各工具自有校验（如 web_search 的“query 不能为空”），这里只拦真正缺失的 null/undefined
    if (v == null) missing.push(key);
  }
  if (missing.length) {
    const missingDetail = missing.map((key) => {
      const prop = props[key] || {};
      return { name: key, type: prop.type || 'string', description: prop.description || '' };
    });
    return { ok: false, args: base, missing, missingDetail, code: 'missing_args', error: `缺少必填参数：${missing.join('、')}（请补齐后再调用，不要用空参数硬跑）` };
  }

  const typeErrors = [];
  for (const [key, prop] of Object.entries(props)) {
    if (out[key] == null) continue;
    const r = coerceArg(prop, out[key]);
    if (r.invalid) { typeErrors.push(`${key} 应为 ${prop.type}`); continue; }
    out[key] = r.val;
  }
  if (typeErrors.length) {
    return { ok: false, args: base, code: 'invalid_args', error: `参数类型不符：${typeErrors.join('、')}` };
  }
  return { ok: true, args: out };
}


/* ------------------------------ 各工具实现 ------------------------------ */

const MAX_BUF_BYTES = 1024 * 1024; // 1MB 收集上限

// Windows 上部分外部命令（python / cmd / 旧工具）仍会按系统 OEM 代码页（中文系统为 GBK/936）输出；
// 先按 UTF-8 解码，如果出现大量替换字符再按 GBK 兜底，避免中文乱码。
function decodeProcessOutput(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(String(buf || ''), 'utf8');
  const utf8 = buf.toString('utf8');
  if (process.platform !== 'win32' || !utf8) return utf8;
  const bad = (utf8.match(/\uFFFD/g) || []).length;
  if (bad === 0) return utf8;
  try {
    const gbk = new TextDecoder('gbk').decode(buf);
    if (gbk && !gbk.includes('\uFFFD')) return gbk;
  } catch (_) {
    /* TextDecoder 不支持 gbk 时保持 UTF-8 结果 */
  }
  return utf8;
}

// Windows PowerShell 5.1 默认按 OEM 代码页输出，Node 按 UTF-8 读取会乱码；
// 在每条命令前统一把控制台输出编码切到 UTF-8。
const WIN_UTF8_PREFIX =
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; ';

function runCommand(command, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const shell = isWin ? 'powershell.exe' : '/bin/bash';
    const args = isWin ? ['-NoProfile', '-Command', WIN_UTF8_PREFIX + command] : ['-c', command];
    const workDir = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
    const env = { ...process.env };
    if (isWin) {
      // 让 Python 等工具也统一以 UTF-8 输出
      env.PYTHONIOENCODING = 'utf-8';
      env.PYTHONUTF8 = '1';
    }
    let child;
    try {
      child = spawn(shell, args, {
        cwd: workDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve(`命令启动失败：${err.message}`);
      return;
    }
    let stdoutBufs = [];
    let stderrBufs = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;

    const finish = (extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = decodeProcessOutput(Buffer.concat(stdoutBufs));
      const stderr = decodeProcessOutput(Buffer.concat(stderrBufs));
      const parts = [`exit_code: ${extra}`];
      if (stdout) parts.push(`[stdout]\n${stdout}`);
      if (stderr) parts.push(`[stderr]\n${stderr}`);
      if (!stdout && !stderr) parts.push('(无输出)');
      resolve(clip(parts.join('\n')));
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (isWin) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
        else child.kill('SIGKILL');
      } catch (_) {
        /* ignore */
      }
      finish('超时(timeout)');
    }, timeoutMs || 120000);

    child.stdout.on('data', (d) => {
      if (stdoutBytes < MAX_BUF_BYTES) {
        stdoutBufs.push(d);
        stdoutBytes += d.length;
      }
    });
    child.stderr.on('data', (d) => {
      if (stderrBytes < MAX_BUF_BYTES) {
        stderrBufs.push(d);
        stderrBytes += d.length;
      }
    });
    child.on('error', (err) => {
      stderrBufs.push(Buffer.from(`\n启动错误：${err.message}`, 'utf8'));
      finish('1');
    });
    child.on('close', (code) => {
      if (timedOut) return;
      finish(code === null ? 'null' : String(code));
    });
  });
}

function readFileTool(p, offset, limit) {
  const stat = fs.statSync(p);
  if (stat.isDirectory()) return `错误：${p} 是一个目录，请用 list_dir`;
  if (stat.size > 5 * 1024 * 1024) return `错误：文件过大（${(stat.size / 1024 / 1024).toFixed(1)} MB），请用 run_command 配合 head/grep 等工具查看`;
  const buf = fs.readFileSync(p);
  if (buf.slice(0, 2048).includes(0)) {
    return `错误：${path.basename(p)} 看起来是二进制文件，无法按文本读取`;
  }
  const text = buf.toString('utf8');
  const lines = text.split(/\r?\n/);
  const start = Math.max(0, (offset || 1) - 1);
  const count = limit && limit > 0 ? limit : 400;
  const sliced = lines.slice(start, start + count);
  const numbered = sliced.map((l, i) => `${start + i + 1}\t${l}`).join('\n');
  const header = `文件：${p}（共 ${lines.length} 行，显示第 ${start + 1}-${Math.min(start + count, lines.length)} 行）`;
  return clip(`${header}\n${numbered}`, 30000);
}

function listDirTool(p, recursive) {
  const rows = [];
  const walk = (dir, depth) => {
    if (rows.length >= 400) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      rows.push(`[无法读取] ${dir}: ${err.message}`);
      return;
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const e of entries) {
      if (rows.length >= 400) return;
      if (e.name === 'node_modules' || e.name === '.git' || e.name === '.DS_Store') {
        rows.push(`${'  '.repeat(depth)}${e.isDirectory() ? 'd' : '-'} ${e.name}${e.isDirectory() ? '/' : ''}（已跳过）`);
        continue;
      }
      const full = path.join(dir, e.name);
      let size = '';
      try {
        const st = fs.statSync(full);
        size = e.isDirectory() ? '' : `  ${st.size}B`;
      } catch (_) {
        /* ignore */
      }
      rows.push(`${'  '.repeat(depth)}${e.isDirectory() ? 'd' : '-'} ${e.name}${e.isDirectory() ? '/' : ''}${size}`);
      if (e.isDirectory() && recursive && depth < 2) walk(full, depth + 1);
    }
  };
  walk(p, 0);
  return clip(rows.length ? rows.join('\n') : '(空目录)', 20000);
}

/* ------------------------------ 文件检索 ------------------------------ */
const SEARCH_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', 'venv', '.venv', '__pycache__', '.cache', '.idea', '.vscode', 'target', 'bin', 'obj']);
const TEXT_EXTS = new Set(['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'md', 'markdown', 'html', 'htm', 'css', 'scss', 'less', 'py', 'rb', 'go', 'rs', 'java', 'c', 'cc', 'cpp', 'h', 'hpp', 'sh', 'bash', 'ps1', 'bat', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'env', 'txt', 'xml', 'sql', 'csv', 'swift', 'cs', 'gradle', 'properties', 'vue', 'svelte', 'php', 'pl', 'lua', 'kt', 'dart', 'r', 'm', 'mm']);
const SEARCH_MAX_FILE = 1024 * 1024; // 1MB

function globToRegExp(glob) {
  const esc = String(glob).replace(/[.+^${()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${esc}$`, 'i');
}

function matchFileName(name, pattern) {
  const p = String(pattern || '');
  if (!p) return false;
  if (p.includes('*') || p.includes('?')) {
    try { return globToRegExp(p).test(name); } catch (_) { /* fall through to substring */ }
  }
  return name.toLowerCase().includes(p.toLowerCase());
}

function searchFilesTool(root, pattern, limit, includeDirs) {
  const rows = [];
  const cap = Math.max(1, limit || 50);
  const walk = (dir) => {
    if (rows.length >= cap) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (rows.length >= cap) return;
      if (SEARCH_SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (includeDirs !== false && matchFileName(e.name, pattern)) rows.push(`d ${full}/`);
        walk(full);
      } else if (matchFileName(e.name, pattern)) {
        rows.push(`- ${full}`);
      }
    }
  };
  walk(root);
  return clip(rows.length ? rows.join('\n') : `未找到匹配「${pattern}」的文件`, 20000);
}

function isTextFile(name) {
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  return TEXT_EXTS.has(ext);
}

function grepContentTool(root, pattern, opts) {
  const cap = Math.max(1, opts.limit || 50);
  const ctx = Math.max(0, opts.context || 0);
  let re;
  try {
    re = new RegExp(pattern, opts.case_insensitive ? 'i' : '');
  } catch (_) {
    re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), opts.case_insensitive ? 'i' : '');
  }
  const globRe = opts.glob ? globToRegExp(opts.glob) : null;
  const rows = [];
  let hits = 0;
  const scanFile = (file) => {
    let text;
    try {
      const st = fs.statSync(file);
      if (st.size > SEARCH_MAX_FILE) return;
      text = fs.readFileSync(file, 'utf8');
    } catch (_) { return; }
    const lines = text.split(/\r?\n/);
    let lastHit = -ctx - 1;
    lines.forEach((line, i) => {
      if (hits >= cap) return;
      if (re.test(line)) {
        hits += 1;
        const from = Math.max(0, i - ctx);
        const to = Math.min(lines.length - 1, i + ctx);
        for (let k = from; k <= to; k++) {
          if (k > lastHit) rows.push(`${file}:${k + 1}: ${lines[k]}`);
        }
        lastHit = to;
      }
    });
  };
  const walk = (dir) => {
    if (hits >= cap) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (hits >= cap) return;
      if (SEARCH_SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (isTextFile(e.name) && (!globRe || globRe.test(e.name))) scanFile(full);
    }
  };
  walk(root);
  return clip(rows.length ? rows.join('\n') : `未在文本文件中匹配到「${pattern}」`, 20000);
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
      const cp = parseInt(n, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}

function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

async function webFetchTool(url) {
  if (!/^https?:\/\//i.test(url || '')) return '错误：url 必须以 http:// 或 https:// 开头';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': SEARCH_UA,
        Accept: 'text/html,application/xhtml+xml,application/json,text/plain,*/*',
      },
    });
    clearTimeout(timer);
    const contentType = res.headers.get('content-type') || '';
    const raw = await res.text();
    let text;
    if (/html|xml/i.test(contentType) || /^\s*<!doctype html/i.test(raw)) {
      const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const title = titleMatch ? decodeEntities(titleMatch[1]).trim() : '';
      text = (title ? `标题：${title}\n\n` : '') + htmlToText(raw);
    } else {
      text = raw;
    }
    return clip(`HTTP ${res.status} ${url}\n\n${text}`, 15000);
  } catch (err) {
    clearTimeout(timer);
    return `抓取失败：${err.name === 'AbortError' ? '超时' : err.message}`;
  }
}

const SEARCH_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';

async function fetchSearchPage(url, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 15000);
  try {
    const res = await fetch(url, { signal: controller.signal, headers });
    const html = await res.text();
    return { status: res.status, html };
  } finally {
    clearTimeout(timer);
  }
}

function extractSearchHref(attrs) {
  const m = String(attrs || '').match(/href\s*=\s*["']([^"']+)["']/i);
  return m ? m[1] : '';
}

function normalizeSearchLink(link) {
  let l = String(link || '').trim();
  const uddg = l.match(/[?&]uddg=([^&]+)/);
  if (uddg) {
    try {
      l = decodeURIComponent(uddg[1]);
    } catch (_) {
      /* ignore */
    }
  }
  if (l.startsWith('//')) l = 'https:' + l;
  return l;
}

// DuckDuckGo html 版解析（result__a / result__snippet）
function parseDuckHtmlResults(html, want) {
  const snippets = [];
  const sre = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  let sm;
  while ((sm = sre.exec(html)) && snippets.length < 30) {
    snippets.push(htmlToText(sm[1]).replace(/\s+/g, ' ').trim());
  }
  const out = [];
  const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  let idx = 0;
  while ((m = re.exec(html)) && out.length < want) {
    out.push({
      title: htmlToText(m[2]).replace(/\s+/g, ' ').trim(),
      link: normalizeSearchLink(m[1]),
      snippet: snippets[idx] || '',
    });
    idx += 1;
  }
  return out;
}

// DuckDuckGo html 版：同一 IP 连续快速请求会返回 HTTP 202 反爬挑战页（页面无结果可解析）
async function searchDuckHtml(q, want) {
  const r = await fetchSearchPage(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, {
    'User-Agent': SEARCH_UA,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  });
  return { status: r.status, results: r.status === 200 ? parseDuckHtmlResults(r.html, want) : [] };
}

// DuckDuckGo lite 版解析（result-link / result-snippet，属性顺序不固定）
function parseDuckLiteResults(html, want) {
  const snippets = [];
  const sre = /<td[^>]*result-snippet[^>]*>([\s\S]*?)<\/td>/g;
  let sm;
  while ((sm = sre.exec(html)) && snippets.length < 30) {
    snippets.push(htmlToText(sm[1]).replace(/\s+/g, ' ').trim());
  }
  const out = [];
  const re = /<a\s+([^>]*result-link[^>]*)>([\s\S]*?)<\/a>/g;
  let m;
  let idx = 0;
  while ((m = re.exec(html)) && out.length < want) {
    out.push({
      title: htmlToText(m[2]).replace(/\s+/g, ' ').trim(),
      link: normalizeSearchLink(extractSearchHref(m[1])),
      snippet: snippets[idx] || '',
    });
    idx += 1;
  }
  return out;
}

async function searchDuckLite(q, want) {
  const r = await fetchSearchPage(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`, {
    'User-Agent': SEARCH_UA,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  });
  return { status: r.status, results: r.status === 200 ? parseDuckLiteResults(r.html, want) : [] };
}

// Bing 网页版解析（b_algo 块）
function parseBingResults(html, want) {
  const blocks = html.split(/<li class="b_algo"/i).slice(1);
  const out = [];
  for (const b of blocks) {
    if (out.length >= want) break;
    const am = b.match(/<h2[^>]*>\s*<a\s+([^>]*)>([\s\S]*?)<\/a>/i) || b.match(/<a\s+([^>]*)>([\s\S]*?)<\/a>/i);
    if (!am) continue;
    const link = normalizeSearchLink(extractSearchHref(am[1]));
    if (!/^https?:/i.test(link)) continue;
    const pm = b.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    out.push({
      title: htmlToText(am[2]).replace(/\s+/g, ' ').trim(),
      link,
      snippet: pm ? htmlToText(pm[1]).replace(/\s+/g, ' ').trim() : '',
    });
  }
  return out;
}

async function searchBing(q, want) {
  const r = await fetchSearchPage(
    `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=${Math.max(want, 10)}`,
    {
      'User-Agent': SEARCH_UA,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    }
  );
  return { status: r.status, results: r.status === 200 ? parseBingResults(r.html, want) : [] };
}

// 可选 API 型搜索后端（优先于免费引擎）：Serper / Tavily。
// 配置来源：环境变量 SERPER_API_KEY / TAVILY_API_KEY，或 data/search.json { serperKey, tavilyKey }（热读）。
function readSearchApiConfig() {
  const cfg = { serperKey: String(process.env.SERPER_API_KEY || '').trim(), tavilyKey: String(process.env.TAVILY_API_KEY || '').trim() };
  try {
    const f = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'search.json'), 'utf8')) || {};
    if (f.serperKey) cfg.serperKey = String(f.serperKey).trim();
    if (f.tavilyKey) cfg.tavilyKey = String(f.tavilyKey).trim();
  } catch (_) { /* 无配置文件 */ }
  return cfg;
}

async function searchSerper(q, want, key) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch('https://google.serper.dev/search', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ q, num: want }),
    });
    const data = await res.json().catch(() => ({}));
    const results = (Array.isArray(data.organic) ? data.organic : []).slice(0, want)
      .map((x) => ({ title: String(x.title || ''), link: String(x.link || ''), snippet: String(x.snippet || '') }))
      .filter((x) => x.title || x.link);
    return { status: res.status, results };
  } finally {
    clearTimeout(timer);
  }
}

async function searchTavily(q, want, key) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: key, query: q, max_results: want }),
    });
    const data = await res.json().catch(() => ({}));
    const results = (Array.isArray(data.results) ? data.results : []).slice(0, want)
      .map((x) => ({ title: String(x.title || ''), link: String(x.url || ''), snippet: String(x.content || '').slice(0, 300) }))
      .filter((x) => x.title || x.link);
    return { status: res.status, results };
  } finally {
    clearTimeout(timer);
  }
}

async function webSearchTool(query, count) {
  const q = String(query || '').trim();
  if (!q) return '错误：query 不能为空';
  const want = Math.min(Math.max(Number(count) || 6, 1), 10);
  // 1) API 型后端优先（配置了 key 才启用；配置 key 失效也继续回退免费引擎）
  const cfg = readSearchApiConfig();
  const apiBackends = [];
  if (cfg.serperKey) apiBackends.push(['serper', (qq, ww) => searchSerper(qq, ww, cfg.serperKey)]);
  if (cfg.tavilyKey) apiBackends.push(['tavily', (qq, ww) => searchTavily(qq, ww, cfg.tavilyKey)]);
  // 2) 免费引擎回退链
  const freeBackends = [
    ['duckduckgo', searchDuckHtml],
    ['duckduckgo-lite', searchDuckLite],
    ['bing', searchBing],
  ];
  const tried = [];
  for (const [name, fn] of [...apiBackends, ...freeBackends]) {
    try {
      const r = await fn(q, want);
      tried.push(`${name} HTTP ${r.status} 0 条`);
      if (r.results.length) {
        return clip(
          r.results.map((x, i) => `${i + 1}. ${x.title}\n   ${x.link}\n   ${x.snippet}`).join('\n\n'),
          12000
        );
      }
    } catch (err) {
      tried.push(`${name} ${err.name === 'AbortError' ? '超时' : err.message}`);
    }
  }
  return `没有搜索到相关结果（${tried.join('；')}）。如果网络受限，可以改用 web_fetch 直接抓取指定网址。`;
}

/* ------------------------------ 执行入口 ------------------------------ */

async function overlayTool(type, a) {
  const handler = global.__astraOverlayHandler;
  if (typeof handler !== 'function') return { error: '叠加层仅在 Astra 桌面应用中可用' };
  if (type === 'clear') {
    await handler('clear', {});
    return { result: '已清除全部叠加标注' };
  }
  const item = { type };
  const map = { width: 'w', height: 'h', to_x: 'x2', to_y: 'y2' };
  for (const k of ['x', 'y', 'w', 'h', 'width', 'height', 'radius', 'label', 'text', 'step', 'duration_ms', 'to_x', 'to_y']) {
    if (a[k] !== undefined) item[map[k] || k] = a[k];
  }
  if (item.duration_ms === undefined) item.duration_ms = 4000;
  if (item.type === 'text' && item.x === undefined) { item.x = 48; item.y = 90; }
  await handler('annotate', { action: 'annotate', items: [item] });
  return { result: `已在屏幕叠加层绘制 ${type}${a.label || a.text ? '「' + String(a.label || a.text).slice(0, 60) + '」' : ''}` };
}

function runSimple(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    let out = '', err = '';
    let done = false;
    let child;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { resolve({ code: -1, stdout: '', stderr: e.message }); return; }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} finish({ code: -1, stdout: out, stderr: err || 'timeout' }); }, timeout);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); finish({ code: -1, stdout: out, stderr: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); finish({ code, stdout: out, stderr: err }); });
  });
}

async function listRunningApps() {
  if (process.platform === 'darwin') {
    const r = await runSimple('osascript', ['-e', 'tell application "System Events" to get name of every application process whose background only is false']);
    if (r.code === 0) return String(r.stdout || '').split(/,\s*/).map((x) => x.trim()).filter(Boolean);
    return [];
  } else if (process.platform === 'win32') {
    // 编译屏幕助手优先（apps 子命令）
    try {
      const helper = path.join(__dirname, 'astra-win-helper.exe');
      if (fs.existsSync(helper)) {
        const hr = await runSimple(helper, ['apps'], 8000);
        const line = String(hr.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
        const j = JSON.parse(line);
        if (j && j.ok && Array.isArray(j.apps)) {
          return [...new Set(j.apps.map((x) => String(x.name || '').trim()).filter(Boolean))];
        }
      }
    } catch (_) { /* 回退 PowerShell */ }
    const r = await runSimple('powershell', ['-NoProfile', '-Command', "Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object -ExpandProperty ProcessName -Unique"]);
    if (r.code === 0) return String(r.stdout || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    return [];
  }
  return [];
}

async function executeTool(name, args, workspace) {
  name = contract.normalizeToolName(name);
  const check = validateToolArgs(name, args);
  if (!check.ok) return { error: check.error, code: check.code, missing: check.missing, missingDetail: check.missingDetail };
  const a = check.args;
  try {
    switch (name) {
      case 'project_analyze': {
        const root = a.path ? resolvePath(workspace, a.path) : path.resolve(workspace || process.cwd());
        const report = projectInsight.analyzeProject(root, { maxFiles: a.maxFiles });
        if (report.error) return { error: report.error, code: report.code };
        if (a.format === 'markdown') return { result: projectInsight.projectMarkdown(report), report };
        return { result: report };
      }
      case 'run_command': {
        if (!a.command || typeof a.command !== 'string') return { error: '缺少 command 参数' };
        const cwd = a.cwd ? resolvePath(workspace, a.cwd) : workspace || process.cwd();
        const result = await runCommand(a.command, cwd);
        return { result };
      }
      case 'read_file': {
        if (!a.path) return { error: '缺少 path 参数' };
        const p = resolvePath(workspace, a.path);
        return { result: readFileTool(p, a.offset, a.limit) };
      }
      case 'write_file': {
        if (!a.path) return { error: '缺少 path 参数' };
        const p = resolvePath(workspace, a.path);
        snapshotBeforeChange(p);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, String(a.content ?? ''), 'utf8');
        const size = Buffer.byteLength(String(a.content ?? ''), 'utf8');
        return { result: `已写入 ${p}（${size} 字节）` };
      }
      case 'edit_file': {
        if (!a.path) return { error: '缺少 path 参数' };
        if (typeof a.old_text !== 'string' || a.old_text === '') return { error: 'old_text 不能为空' };
        const p = resolvePath(workspace, a.path);
        if (!fs.existsSync(p)) return { error: `文件不存在：${p}` };
        const text = fs.readFileSync(p, 'utf8');
        const first = text.indexOf(a.old_text);
        if (first === -1) return { error: '未找到 old_text，请先用 read_file 查看文件最新内容' };
        if (text.indexOf(a.old_text, first + a.old_text.length) !== -1) {
          return { error: 'old_text 在文件中出现多次，请提供更长、更独特的上下文' };
        }
        snapshotBeforeChange(p);
        const next = text.slice(0, first) + String(a.new_text ?? '') + text.slice(first + a.old_text.length);
        fs.writeFileSync(p, next, 'utf8');
        return { result: `已修改 ${p}（替换 1 处，可用 undo_file 撤销）` };
      }
      case 'list_dir': {
        const p = resolvePath(workspace, a.path || '.');
        return { result: `目录：${p}\n` + listDirTool(p, Boolean(a.recursive)) };
      }
      case 'search_files': {
        if (!a.pattern) return { error: '缺少 pattern 参数' };
        const p = resolvePath(workspace, a.path || '.');
        return { result: searchFilesTool(p, a.pattern, a.limit, a.include_dirs) };
      }
      case 'grep_content': {
        if (!a.pattern) return { error: '缺少 pattern 参数' };
        const p = resolvePath(workspace, a.path || '.');
        return { result: grepContentTool(p, a.pattern, { glob: a.glob, case_insensitive: a.case_insensitive, context: a.context, limit: a.limit }) };
      }
      case 'web_fetch': {
        return { result: await webFetchTool(a.url) };
      }
      case 'web_search': {
        return { result: await webSearchTool(a.query, a.count) };
      }
      case 'screenshot': {
        const region = a.width && a.height ? { x: a.x, y: a.y, width: a.width, height: a.height } : null;
        const r = await screen.screenshot({ region, display: a.display, bounds: a.bounds || null });
        if (r.error) return { error: r.error };
        let text = r.result;
        if (a.ocr && r.images && r.images[0]) {
          const ocr = await screen.ocrImageData(r.images[0].data, r.images[0].mime);
          text += ocr.error ? '\n\n[OCR] ' + ocr.error : '\n\n' + ocr.result;
        }
        const out = { result: text };
        if (r.images && r.images.length) out.images = r.images;
        return out;
      }
      case 'ocr_image': {
        if (!a.path) return { error: '缺少 path 参数' };
        return await screen.ocrImage(resolvePath(workspace, a.path));
      }
      case 'read_document': {
        if (!a.path) return { error: '缺少 path 参数' };
        return docs.readDocument(resolvePath(workspace, a.path));
      }
      case 'create_document': {
        if (!a.path) return { error: '缺少 path 参数' };
        const p = resolvePath(workspace, a.path);
        if (fs.existsSync(p)) snapshotBeforeChange(p);
        return docs.createDocument(p, a.content, a.format);
      }
      case 'spawn_subagents': {
        return { error: 'spawn_subagents 由工作台前端主循环调度执行，不支持直接调用' };
      }
      case 'mouse_click': {
        const r = await screen.click(a.x, a.y, a.button, a.count);
        return r.error ? { error: r.error } : { result: r.result };
      }
      case 'ax_act': {
        const r = await screen.axAct({ mode: a.mode, x: a.x, y: a.y, text: a.text });
        if (r.error) return { error: r.error };
        return { result: `静默操作成功（${r.method}${r.role ? ' · ' + r.role : ''}${r.title ? ' · ' + r.title : ''}），未移动真实鼠标指针` };
      }
      case 'mouse_drag': {
        const r = await screen.drag(a.from_x, a.from_y, a.to_x, a.to_y);
        return r.error ? { error: r.error } : { result: r.result };
      }
      case 'mouse_drag_path': {
        const r = await screen.dragPath(a.points);
        return r.error ? { error: r.error } : { result: r.result };
      }
      case 'list_displays': {
        return await screen.listDisplays();
      }
      case 'type_text': {
        const r = await screen.typeText(a.text);
        return r.error ? { error: r.error } : { result: r.result };
      }
      case 'key_press': {
        const r = await screen.keyPress(a.keys);
        return r.error ? { error: r.error } : { result: r.result };
      }
      case 'scroll': {
        const r = await screen.scroll(a.direction, a.amount);
        return r.error ? { error: r.error } : { result: r.result };
      }
      case 'overlay_highlight':
      case 'overlay_circle':
      case 'overlay_rectangle':
      case 'overlay_arrow':
      case 'overlay_text':
      case 'overlay_spotlight': {
        return await overlayTool(name.replace('overlay_', ''), a);
      }
      case 'overlay_clear': {
        return await overlayTool('clear', a);
      }
      case 'wait': {
        const ms = Math.min(Math.max(Number(a.ms) || 1000, 50), 10000);
        await new Promise((res) => setTimeout(res, ms));
        return { result: `已等待 ${ms} 毫秒` };
      }
      case 'update_todos': {
        const list = Array.isArray(a.todos) ? a.todos : [];
        const norm = list
          .filter((t) => t && typeof t === 'object')
          .map((t) => ({
            content: String(t.content || '').slice(0, 300),
            status: ['pending', 'in_progress', 'completed'].includes(t.status) ? t.status : 'pending',
          }))
          .filter((t) => t.content);
        const done = norm.filter((t) => t.status === 'completed').length;
        return { result: `已更新任务清单：共 ${norm.length} 项，已完成 ${done} 项。`, todos: norm };
      }
      case 'set_goal': {
        if (!a.goal || typeof a.goal !== 'string') return { error: '缺少 goal 参数' };
        const goal = {
          text: a.goal.slice(0, 1000),
          criteria: typeof a.criteria === 'string' ? a.criteria.slice(0, 1000) : '',
          updatedAt: Date.now(),
        };
        return {
          result: `已记录任务目标：${goal.text}${goal.criteria ? `\n验收标准：${goal.criteria}` : ''}`,
          goal,
        };
      }
      case 'ask_user': {
        // 征询类工具：前端拦截后直接弹框收集用户选择；此处为兜底，返回待选择结构
        const options = Array.isArray(a.options) ? a.options.map((o) => String(o)).filter(Boolean) : [];
        return { result: { awaiting: true, question: String(a.question || ''), options } };
      }
      case 'inspect_runtime': {
        const skillsList = skills.listSkills().map((s) => ({ name: s.name, title: s.title, description: s.description }));
        const runtime = {
          tools: listTools().map((t) => t.name),
          skills: skillsList,
          platform: process.platform,
          cwd: workspace || process.cwd(),
        };
        return { result: `已注册工具 ${runtime.tools.length} 个、技能 ${skillsList.length} 个（${process.platform}，工作目录 ${runtime.cwd}）`, runtime };
      }
      case 'run_tool_batch': {
        const calls = Array.isArray(a.calls) ? a.calls : [];
        if (!calls.length) return { error: 'calls 不能为空' };
        const results = [];
        for (const c of calls) {
          if (!c || typeof c.name !== 'string') { results.push({ name: '(invalid)', ok: false, error: '缺少工具名' }); continue; }
          if (c.name === 'run_tool_batch') { results.push({ name: c.name, ok: false, error: '批次内不允许嵌套 run_tool_batch' }); continue; }
          const r = await executeTool(c.name, c.args || {}, workspace);
          results.push({ name: c.name, ok: !r.error, result: r.error ? undefined : r.result, error: r.error || undefined });
        }
        const okCount = results.filter((r) => r.ok).length;
        return { result: `批次完成：${okCount}/${results.length} 成功`, batch: results };
      }
      case 'run_script': {
        const script = String(a.script || '');
        if (!script.trim()) return { error: 'script 不能为空' };
        const inputArgs = (a.args && typeof a.args === 'object') ? a.args : {};
        const logs = [];
        const pushLog = (...items) => {
          logs.push(items.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' '));
        };
        const sandboxTool = async (name, toolArgs) => {
          if (name === 'run_script' || name === 'run_tool_batch') return { error: '沙箱内不允许嵌套编排工具' };
          return await executeTool(name, toolArgs || {}, workspace);
        };
        const sandbox = {
          tool: sandboxTool,
          log: pushLog,
          args: inputArgs,
          console: { log: pushLog },
        };
        vm.createContext(sandbox);
        let fn;
        try {
          fn = vm.runInContext('(async (__args, __tool, __log) => { ' + script + ' })', sandbox);
        } catch (compileErr) {
          return { error: '脚本编译失败：' + compileErr.message };
        }
        const timeoutMs = 10000;
        let returned;
        try {
          const call = fn(inputArgs, sandboxTool, pushLog);
          const timer = new Promise((_, rej) => setTimeout(() => rej(new Error(`脚本超时（${timeoutMs}ms）`)), timeoutMs));
          returned = await Promise.race([call, timer]);
        } catch (runErr) {
          return { error: '脚本执行失败：' + runErr.message, logs };
        }
        const safeReturn = returned == null ? null : returned;
        return { result: `脚本执行完成，日志 ${logs.length} 条`, script: { return: safeReturn, logs } };
      }
      case 'list_backups': {
        const idx = loadBackupIndex().slice().reverse();
        const filter = a.path ? resolvePath(workspace, a.path) : null;
        const limit = Math.min(Math.max(Number(a.limit) || 20, 1), 100);
        const rows = idx
          .filter((e) => !filter || e.path === filter)
          .slice(0, limit)
          .map((e) => {
            const t = new Date(e.ts).toLocaleString('zh-CN');
            const kind = !e.existed ? '新建文件（撤销将删除）' : e.skipped ? '文件过大未保存内容' : '修改前内容已备份';
            return `${t}  ${e.path}  [${kind}]`;
          });
        return { result: rows.length ? rows.join('\n') : '暂无可撤销的文件快照。' };
      }
      case 'undo_file': {
        if (!a.path) return { error: '缺少 path 参数' };
        const p = resolvePath(workspace, a.path);
        const idx = loadBackupIndex();
        let pos = -1;
        for (let i = idx.length - 1; i >= 0; i--) {
          if (idx[i].path === p) {
            pos = i;
            break;
          }
        }
        if (pos === -1) return { error: `没有找到 ${p} 的可撤销快照` };
        const e = idx[pos];
        if (e.skipped) return { error: `最近一次修改前的文件过大，未保存快照，无法自动撤销` };
        if (e.existed) {
          const blob = path.join(BACKUP_DIR, e.blob || '');
          if (!fs.existsSync(blob)) return { error: '备份文件已丢失，无法撤销' };
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.copyFileSync(blob, p);
          try {
            fs.unlinkSync(blob);
          } catch (_) {
            /* ignore */
          }
          idx.splice(pos, 1);
          saveBackupIndex(idx);
          return { result: `已还原 ${p} 到 ${new Date(e.ts).toLocaleString('zh-CN')} 修改前的内容` };
        }
        if (fs.existsSync(p)) fs.unlinkSync(p);
        idx.splice(pos, 1);
        saveBackupIndex(idx);
        return { result: `该文件在 ${new Date(e.ts).toLocaleString('zh-CN')} 之前不存在，已删除 ${p}` };
      }
      case 'open_app': {
        const target = a.name || a.app || '';
        const r = await screen.openApp(target);
        if (r && !r.error) ctx.bindHandle(target, { app: target });
        else ctx.markHandleStale(target, (r && r.error) || '');
        return r;
      }
      case 'agent_context': {
        if (a.action === 'invalidate-ax') { ctx.invalidateAx(a.key); return { result: '控件树缓存已失效' }; }
        if (a.action === 'release-handle') { ctx.releaseHandle(a.key); return { result: '句柄已释放' }; }
        if (a.action === 'follow-modal') {
          const r = ctx.followModal(a.key, a.windows);
          return r.followed ? { result: r } : { result: r };
        }
        if (a.action === 'migrate-display') {
          const r = ctx.migrateDisplay(a.key, a.displays, a.rect);
          return { result: r };
        }
        if (a.action === 'recover') {
          const op = a.operation || {};
          const toolName = String(op.tool || '').trim();
          const known = ['screenshot', 'click', 'double_click', 'right_click', 'type_text', 'key_press', 'scroll', 'drag', 'ax_act', 'window_state', 'window_active', 'open_app'];
          if (!known.includes(toolName)) {
            return { error: `recover 需要可执行的操作 tool（${known.join('/')}），收到 "${toolName || '空'}"` };
          }
          const opArgs = op.args && typeof op.args === 'object' ? op.args : {};
          const runOp = async () => {
            switch (toolName) {
              case 'screenshot': return screen.screenshot(opArgs.region);
              case 'click': case 'double_click': case 'right_click': {
                const btn = toolName === 'right_click' ? 'right' : 'left';
                const cnt = toolName === 'double_click' ? 2 : 1;
                return screen.click(opArgs.x, opArgs.y, opArgs.button || btn, opArgs.count || cnt);
              }
              case 'type_text': return screen.typeText(opArgs.text);
              case 'key_press': return screen.keyPress(opArgs.keys);
              case 'scroll': return screen.scroll(opArgs.direction, opArgs.amount);
              case 'drag': return screen.drag(opArgs.fromX, opArgs.fromY, opArgs.toX, opArgs.toY);
              case 'ax_act': return screen.axAct({ mode: opArgs.mode, x: opArgs.x, y: opArgs.y, text: opArgs.text });
              case 'window_state': return screen.windowState(opArgs.state, opArgs.app);
              case 'window_active': return screen.openApp(opArgs.app);
              case 'open_app': return screen.openApp(opArgs.name || opArgs.app);
              default: return { error: '不支持的操作' };
            }
          };
          const handle = ctx.getHandle(a.key);
          const hooks = {
            'refresh-ax': () => { ctx.invalidateAx(a.key); },
            refocus: async () => {
              if (!handle || !handle.app) throw new Error('refocus 需要已绑定的句柄（先 open_app 绑定）');
              const r = await screen.openApp(handle.app);
              if (r && r.error) throw new Error(String(r.error));
            },
            rebind: async () => {
              if (!handle || !handle.app) throw new Error('rebind 需要已绑定的句柄（先 open_app 绑定）');
              const r = await screen.openApp(handle.app);
              if (r && r.error) throw new Error(String(r.error));
              ctx.bindHandle(a.key, { app: handle.app });
            },
          };
          const out = await ctx.runWithRecovery(runOp, { hooks, ctx: { stale: Boolean(handle && handle.stale) } });
          if (out.ok) return { result: { ...out, note: `恢复闭环成功，共执行 ${out.attempts} 次` } };
          return {
            result: {
              ok: false, kind: out.kind, action: out.action, note: out.note,
              error: out.error, attempts: out.attempts,
              candidates: out.candidates || undefined, needsChoice: out.needsChoice || undefined,
              allowCoordinateFallback: out.allowCoordinateFallback || undefined,
            },
          };
        }
        return {
          result: {
            handles: ctx.listHandles(),
            coordinate: '坐标归一到 0–1000（nx, ny），跨分辨率复用时用 fromNormalized 还原物理像素',
            recovery: Object.fromEntries(Object.entries(ctx.RECOVERY).map(([k, v]) => [k, v])),
          },
        };
      }
      case 'system_control': {
        return await systemControl.runSystemControl(a);
      }
      case 'run_skill': {
        let input;
        if (a.skill) input = { skill: a.skill, params: a.params && typeof a.params === 'object' ? a.params : {} };
        else input = { text: a.text || a.command || '' };
        return skills.toToolResult(await skills.runSkill(input));
      }
      case 'acp_list': {
        const agents = await acp.listAgents();
        const text = agents.length
          ? agents.map((x) => `${x.name}: ${x.available ? '可用' : '未安装'} (${x.cmd})`).join('\n')
          : '未探测到 ACP Agent。可用 ASTRA_ACP_CUSTOM 配置。';
        return { result: text, agents };
      }
      case 'acp_start': {
        const policy = a.permission_policy === 'allow' ? 'allow' : 'confirm';
        // 权限回流：外部 Agent 请求批准时，转成主体会话的一次确认（默认不自动批准）。
        const onPermission = async (params) => {
          if (typeof a.on_permission === 'function') return Boolean(await a.on_permission(params));
          if (policy === 'allow') return true;
          return false;
        };
        return await acp.startSession({ agent: a.agent, cwd: workspace, task: a.task, permissionPolicy: policy, onPermission });
      }
      case 'acp_prompt': {
        return await acp.prompt(a.session_id, a.text, { sessionId: a.acp_session_id });
      }
      case 'acp_progress': {
        return acp.progress(a.session_id, a.since);
      }
      case 'acp_cancel': {
        if (a.stop) return acp.stopSession(a.session_id);
        return acp.cancel(a.session_id);
      }
      case 'delegate_agent': {
        const agent = String(a.agent || '').trim().toLowerCase();
        const task = String(a.task || '').trim();
        if (!task) return { error: '缺少 task 参数' };
        if (task.length > 20000) return { error: 'task 过长（超过 20000 字）' };
        const timeoutMs = Math.min(Math.max(Number(a.timeout_s) || 180, 10), 600) * 1000;
        const presets = {
          claude: ['claude', ['-p', task]],
          codex: ['codex', ['exec', task]],
          opencode: ['opencode', ['run', task]],
          gemini: ['gemini', ['-p', task]],
        };
        let bin = '';
        let argv = [];
        if (presets[agent]) {
          bin = presets[agent][0];
          argv = presets[agent][1];
        } else {
          let custom = {};
          try {
            custom = JSON.parse(process.env.ASTRA_AGENT_CUSTOM || '{}');
          } catch (_) {
            custom = {};
          }
          const spec = custom[agent];
          if (!spec) return { error: `未知 agent「${agent}」。支持：${Object.keys(presets).join(' / ')}；其他 Agent 可用环境变量 ASTRA_AGENT_CUSTOM 配置命令模板。` };
          if (typeof spec === 'string') spec = spec.split(/\s+/);
          if (Array.isArray(spec) && spec.length) {
            bin = String(spec[0]);
            argv = spec.slice(1).map((x) => String(x).replace(/\{task\}/g, task));
            if (!spec.some((x) => String(x).includes('{task}'))) argv.push(task);
          }
        }
        if (!bin) return { error: 'Agent 配置为空' };
        return await new Promise((resolve) => {
          let out = '';
          let err = '';
          let done = false;
          let child;
          try {
            child = spawn(bin, argv, { cwd: fs.existsSync(workspace) ? workspace : process.cwd(), env: { ...process.env, ASTRA_TASK: task }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
          } catch (e) {
            resolve({ error: `启动 ${agent} 失败：${e.message}` });
            return;
          }
          const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
          const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} finish({ result: `[${agent}] 运行超过 ${Math.round(timeoutMs / 1000)} 秒已终止。以下为已有输出：\n${clip((out + '\n' + err).trim(), 12000)}` }); }, timeoutMs);
          child.stdout.on('data', (d) => { if (out.length < 200000) out += d.toString('utf8'); });
          child.stderr.on('data', (d) => { if (err.length < 60000) err += d.toString('utf8'); });
          child.on('error', (e) => {
            if (e && e.code === 'ENOENT') finish({ error: `本机没有找到 ${agent} 命令（${bin}）。请先安装并登录该 CLI，例如 Claude Code / Codex CLI / OpenCode。` });
            else finish({ error: `运行 ${agent} 失败：${e.message}` });
          });
          child.on('close', (code) => {
            const text = (out + (err ? '\n' + err : '')).trim();
            if (code === 0) finish({ result: clip(text || `[${agent}] 已执行完成（没有输出）`, 24000) });
            else finish({ error: `[${agent}] 退出码 ${code}：\n${clip(text || '没有输出', 12000)}` });
          });
        });
      }
      case 'window_state': {
        const r = await screen.windowState(a.state, a.app);
        if (r.error) return { error: r.error };
        return { result: `窗口已${{ maximize: '最大化', minimize: '最小化', restore: '还原', normal: '还原' }[r.state] || r.state}：${r.app || ''}` };
      }
      case 'window_tile': {
        const r = await screen.windowTile(a.position, a.app);
        if (r.error) return { error: r.error };
        return { result: `窗口已并排布局（${r.position}）：${r.window.w}x${r.window.h} @ (${r.window.x},${r.window.y})` };
      }
      case 'list_apps': {
        const apps = await listRunningApps();
        return { result: apps.length ? `运行中的应用（${apps.length}）：\n` + apps.map((n, i) => `${i + 1}. ${n}`).join('\n') : '没有读取到运行中的应用列表' };
      }
      case 'window_active': {
        const parts = [];
        if (process.platform === 'darwin') {
          const r = await runSimple('osascript', ['-e', 'tell application "System Events" to get {name, title} of first window of (first application process whose frontmost is true)']);
          if (r.code === 0) parts.push('当前前台窗口：' + String(r.stdout || '').trim());
        }
        const mp = await screen.mousePosition().catch(() => ({ ok: false }));
        if (mp && mp.ok) parts.push(`鼠标位置：(${mp.x}, ${mp.y})`);
        return { result: parts.join('\n') || '无法读取当前前台窗口' };
      }
      case 'close_app': {
        const app = String(a.app || '').trim();
        if (!app) return { error: '缺少 app 参数' };
        if (/astra|electron|workbench/i.test(app)) return { error: '禁止关闭 Astra 工作台自身' };
        if (process.platform === 'darwin') {
          const r = await runSimple('osascript', ['-e', `tell application "${app.replace(/"/g, '\\"')}" to quit`]);
          if (r.code !== 0) return { error: '关闭应用失败：' + String(r.stderr || '').slice(0, 200) };
        } else if (process.platform === 'win32') {
          const exe = /\.exe$/i.test(app) ? app : app + '.exe';
          const r = await runSimple('taskkill', ['/IM', exe]);
          if (r.code !== 0) return { error: '关闭应用失败：' + String(r.stderr || r.stdout || '').slice(0, 200) };
        } else return { error: '当前系统暂不支持关闭应用' };
        return { result: `已请求关闭应用：${app}` };
      }
      case 'clipboard_read': {
        const r = await screen.readClipboard();
        if (r.error) return { error: r.error };
        return { result: `剪贴板内容（${String(r.text || '').length} 字符）：\n${String(r.text || '').slice(0, 6000)}` };
      }
      case 'clipboard_write': {
        const r = await screen.writeClipboard(a.text === undefined ? '' : String(a.text));
        if (r.error) return { error: r.error };
        return { result: `已写入剪贴板（${String(a.text || '').length} 字符）` };
      }
      case 'mail_compose': {
        return await mailCalendar.composeMail(a);
      }
      case 'calendar_create': {
        return await mailCalendar.createCalendar(a);
      }
      case 'browser_tabs': {
        const r = await screen.browserTabs(a.action || 'list', a);
        if (r.error) return { error: r.error };
        if (r.tabs && r.tabs.length) {
          return { result: `浏览器：${r.app || ''} · 当前第 ${r.active || '-'} 个标签页\n` + r.tabs.map((t) => `${t.index}. ${t.title || '(无标题)'} — ${t.url || ''}`).join('\n') };
        }
        return { result: `${r.app || '浏览器'}：${r.note || '已执行'}${r.activeTitle ? ' · 当前：' + r.activeTitle : ''}` };
      }
      case 'browser_act': {
        const r = await screen.browserAct(a.action || 'read', {
          text: a.text, label: a.label, role: a.role, tag: a.tag, index: a.index, value: a.value,
        });
        if (!r) return { result: '当前前台没有可读取的浏览器页面' };
        if (r.error) return { error: r.error, fallback: r.fallback === true, data: r.data || null };
        if (r.app || r.elements) {
          const els = (r.elements || []).map((e) => `${e.index != null ? e.index + '.' : ''} [${e.role || e.tag}] ${e.text || e.aria || e.ph || e.href || ''}${e.value ? '（' + e.value + '）' : ''}`).join('\n');
          return { result: `浏览器：${r.app || ''} · ${r.title || ''}\n${els || '页面上没有可识别的可交互元素'}` };
        }
        if (a.action === 'type' && a.enter === true) await screen.keyPress(process.platform === 'win32' ? 'enter' : 'Return');
        return { result: r.result, data: r.data || null };
      }
      case 'browser_read': {
        const r = await screen.browserRead(a.action || 'extract', {
          selector: a.selector, fields: a.fields, limit: a.limit, keyword: a.keyword,
          maxChars: a.maxChars, source: a.source,
        });
        if (r.error) return { error: r.error, fallback: r.fallback === true };
        const d = r.data || {};
        if (a.action === 'readall') {
          const rows = (d.elements || []).map((e) => `${e.index}. ${e.fields.text || ''}${e.fields.href ? ' · ' + e.fields.href : ''}`).join('\n');
          return { result: `${d.url || ''}\n${rows || '未匹配到卡片'}${d.truncated ? '\n（结果已截断）' : ''}`, data: d };
        }
        if (a.action === 'find') {
          return { result: d.matched ? `命中「${a.keyword}」${d.count} 次：${d.snippet || ''}` : `页面上未找到「${a.keyword}」`, data: d };
        }
        return { result: d.markdown || d.text || (d.value != null ? JSON.stringify(d.value) : ''), data: d };
      }
      case 'record_flow_blocks': {
        const events = Array.isArray(a.events) ? a.events : [];
        const blocks = recordFlow.buildBlocks(events, { name: a.name, narration: a.narration, durationMs: a.duration_ms });
        const check = recordFlow.validateRecording({ events, narration: a.narration });
        return {
          result: `流程「${blocks.name}」：${blocks.steps.length} 步${blocks.params.length ? '，' + blocks.params.length + ' 个参数' : ''}${blocks.narration.has ? '，含口播证据' : '，缺口播证据'}`,
          data: { blocks, issues: check.issues, hasAudio: check.hasAudio, asrAttached: check.asrAttached },
        };
      }
      case 'record_flow_save': {
        const b = a.blocks && typeof a.blocks === 'object' ? a.blocks : null;
        if (!b || !Array.isArray(b.steps) || !b.steps.length) return { error: '流程至少需要 1 个步骤' };
        const check = recordFlow.validateRecording({ events: b.steps.map((s) => ({ type: s.action })), narration: b.narration && b.narration.text });
        let def;
        try {
          def = recordFlow.blocksToSkillDef(b);
        } catch (err) {
          return { error: err && err.message ? err.message : '流程无法注册' };
        }
        skills.registerSkill(def);
        recordFlow.saveFlow(b);
        const md = a.export_markdown === false ? '' : recordFlow.flowToSkillMarkdown(b);
        return {
          result: `已保存流程「${b.name}」并注册为技能条目（${b.steps.length} 步，${b.params.length} 个参数）；坐标为参考快照，不固化复现。${check.issues.length ? ' 注意：' + check.issues.join('；') : ''}`,
          data: { skill: def.name, name: b.name, steps: b.steps.length, params: b.params.length, markdown: md || undefined, issues: check.issues },
        };
      }
      case 'record_flow_list': {
        const flows = recordFlow.loadFlows();
        if (!flows.length) return { result: '本机还没有保存的演示录制流程' };
        return {
          result: flows.map((f) => `${f.name}（${(f.steps || []).length} 步，${(f.params || []).length} 参数${f.narration && f.narration.has ? '，口播' : '，无口播'}）`).join('\n'),
          data: { flows },
        };
      }
      case 'record_flow_remove': {
        const name = String(a.name || '').trim();
        if (!name) return { error: '缺少流程名称' };
        recordFlow.removeFlow(name);
        return { result: `已删除流程「${name}」` };
      }
      case 'narration_start': {
        const s = narration.start({ name: a.name, chunkSeconds: a.chunk_seconds, maxMinutes: a.max_minutes, locale: a.locale });
        return { result: `旁白录音已启动（会话 ${s.id}，单块 ${s.chunkSeconds}s，上限 ${s.maxMinutes} 分钟）：转写随块产出，narration_stop 收全量文本`, data: s };
      }
      case 'narration_status': {
        const s = a.id ? narration.get(a.id) : null;
        if (a.id && !s) return { error: '旁白会话不存在' };
        const list = s ? [s] : narration.list();
        if (!list.length) return { result: '当前没有旁白录音会话' };
        return {
          result: list.map((x) => `${x.id}${x.state !== 'recording' ? '（' + (x.stopReason || '已停止') + '）' : ''}：${x.chunkCount} 块，${x.lines.filter((l) => l.text).length} 行字幕`).join('\n'),
          data: { sessions: list },
        };
      }
      case 'narration_stop': {
        const s = narration.stop(a.id, a.reason);
        if (s.error) return { error: s.error };
        const text = s.transcript || '（全程没有识别到口播内容）';
        return { result: `旁白已停止：${s.chunkCount} 块，全文 ${text.length} 字\n${text.slice(0, 800)}${text.length > 800 ? '…' : ''}`, data: s };
      }
      case 'interpretation_start': {
        const s = interpretation.startSession({ sourceLang: a.source_lang, targetLang: a.target_lang, speakTranslation: a.speak_translation });
        return { result: `同传已开启：${s.sourceLang} → ${s.targetLang}${s.speakTranslation ? '，播报译文' : ''}（会话 ${s.id}）`, data: s };
      }
      case 'interpretation_entry': {
        const r = interpretation.addEntry(a.id, a.source);
        if (r.error) return { error: r.error };
        return { result: `已记录第 ${r.index + 1} 条原文`, data: { index: r.index, entry: r.entry } };
      }
      case 'interpretation_translate': {
        const r = interpretation.setTranslation(a.id, a.index, a.translation);
        if (r.error) return { error: r.error };
        return { result: '译文已回写', data: { index: r.index, entry: r.entry } };
      }
      case 'interpretation_update': {
        const s = interpretation.updateSession(a.id, { targetLang: a.target_lang, sourceLang: a.source_lang, speakTranslation: a.speak_translation });
        if (s.error) return { error: s.error };
        return { result: `同传设置已更新：${s.sourceLang} → ${s.targetLang}${s.speakTranslation ? '，播报译文' : ''}`, data: s };
      }
      case 'interpretation_stop': {
        const s = interpretation.stopSession(a.id);
        if (s.error) return { error: s.error };
        return { result: `同传已结束，归档 ${s.entryCount} 条原文（译文未归档）`, data: s };
      }
      case 'interpretation_recording': {
        const s = interpretation.getRecording(a.id);
        if (s.error) return { error: s.error };
        return { result: `同传记录：${s.entryCount} 条${s.active ? '（进行中）' : '（已归档）'}`, data: s };
      }
      case 'interpretation_list': {
        const list = interpretation.listSessions();
        if (!list.length) return { result: '当前没有进行中的同传会话' };
        return { result: list.map((s) => `${s.id}：${s.sourceLang} → ${s.targetLang}，${s.entryCount} 条`).join('\n'), data: { sessions: list } };
      }
      case 'interpretation_history': {
        const items = interpretation.listHistory(a.limit);
        if (!items.length) return { result: '还没有历史同传记录' };
        return {
          result: items.map((x) => `${x.id}${x.active ? '（进行中）' : ''}：${x.entryCount} 条${x.preview ? '，开头「' + x.preview + '」' : ''}`).join('\n'),
          data: { history: items },
        };
      }
      case 'interpretation_minutes': {
        const r = interpretation.exportMinutes(a.id, { format: a.format });
        if (r.error) return { error: r.error };
        return { result: `纪要已导出（${r.format.toUpperCase()}，${r.entries} 条）：${r.path}`, data: r };
      }
      case 'transfer_data': {
        const source = String(a.source_app || '').trim();
        const target = String(a.target_app || '').trim();
        let text = a.text !== undefined && a.text !== null ? String(a.text) : null;
        if (text === null) {
          if (source) await runSimple('osascript', ['-e', `tell application "${source.replace(/"/g, '\\"')}" to activate`]);
          await screen.keyPress(process.platform === 'darwin' ? 'cmd+c' : 'ctrl+c');
          const cb = await screen.readClipboard();
          if (cb.error) return { error: cb.error };
          text = String(cb.text || '');
        } else {
          const w = await screen.writeClipboard(text);
          if (w.error) return { error: w.error };
        }
        if (target) {
          if (process.platform === 'darwin') await runSimple('osascript', ['-e', `tell application "${target.replace(/"/g, '\\"')}" to activate`]);
          await screen.keyPress(process.platform === 'darwin' ? 'cmd+v' : 'ctrl+v');
          if (a.submit === true) await screen.keyPress(process.platform === 'darwin' ? 'Return' : 'enter');
        }
        return { result: `已搬运 ${text.length} 个字符${source ? '（来自 ' + source + '）' : ''}${target ? ' → ' + target : '（已写入剪贴板）'}` };
      }
      case 'working_context': {
        const apps = await listRunningApps();
        const mp = await screen.mousePosition().catch(() => ({ ok: false }));
        let front = '';
        if (process.platform === 'darwin') {
          const r = await runSimple('osascript', ['-e', 'tell application "System Events" to get {name, title} of first window of (first application process whose frontmost is true)']);
          if (r.code === 0) front = String(r.stdout || '').trim();
        }
        const cb = await screen.readClipboard().catch(() => ({ text: '' }));
        const lines = [
          front ? `前台窗口：${front}` : '',
          mp && mp.ok ? `鼠标位置：(${mp.x}, ${mp.y})` : '',
          cb && cb.text ? `剪贴板：${String(cb.text).replace(/\s+/g, ' ').slice(0, 160)}` : '剪贴板：（空）',
          apps.length ? `运行应用（${apps.length}）：${apps.slice(0, 18).join('、')}` : '',
        ].filter(Boolean);
        return { result: lines.join('\n') || '暂无上下文信息' };
      }
      case 'open_url': {
        if (!/^https?:\/\//i.test(a.url || '')) return { error: 'url 必须以 http:// 或 https:// 开头' };
        const url = String(a.url);
        const cmd = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
        try {
          spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref();
        } catch (err) {
          return { error: '打开浏览器失败：' + err.message };
        }
        return { result: `已用默认浏览器打开 ${url}` };
      }
      default: {
        if (browser.toolAvailable() && browser.isToolName(name)) {
          return await browser.execute(name, a);
        }
        if (String(name || '').startsWith('mcp__')) {
          return await mcp.callTool(name, a);
        }
        return { error: `未知工具：${name}` };
      }
    }
  } catch (err) {
    return { error: err.message || String(err) };
  }
}

module.exports = { TOOLS, listTools, executeTool, resolvePath, loadBackupIndex };