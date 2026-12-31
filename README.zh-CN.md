# orca-gemini-bridge

[English](README.md) | [简体中文](README.zh-CN.md)

> **非官方社区插件声明**：本项目为独立开发的非官方工具，与 **Google** 无任何关联，亦未获得 Google 官方认可或赞助。Gemini 与 Gemini.app 均为 Google LLC 的商标。

把 **Gemini 网页版**（`ego-browser`）与 **Gemini.app 任务模式**（macOS，`orca computer`）接到 **CLI**、**stdio MCP 服务** 和 **Orca 右侧栏插件** 的本机桥接工具。

## 为什么做这个工具

日常主力编码大多在 **Claude Code**、**Codex CLI**、**Antigravity** 中完成，网页版/桌面端 Gemini 订阅往往闲置；手动复制粘贴会打断节奏，而逆向私有 API 又存在账号与合规风险。

`orca-gemini-bridge` 把边界清晰的调研、评审和本地小任务交给官方 Gemini 界面，在后台驱动。只有你要求时（点「切去 Gemini 审批」或运行切换命令），桥接器才把 Gemini.app 切到前台。装了 Orca 插件后，右侧栏显示槽位和进度。结果保存为 Markdown：任务在等待时间内完成的，发起方 Agent 从派发调用里直接拿到；否则要调 `status` 取。

## 整体架构

```text
主力 Agent（Claude Code / Codex CLI / Antigravity / 终端）
              │
              ▼
  gemini-bridge CLI  /  gemini-bridge-mcp (stdio MCP)
              │
              ▼
  Orchestrator（路由 · 5+5 槽位锁 · 权限档位）
   ├── .gemini-bridge/<task_id>/{brief.md,result.md}（App 任务；写入 .git/info/exclude）
   ├── ~/.local/state/gemini-bridge/（tasks、task-files、slots、events.jsonl）
   │
   ├──► GeminiWebDriver   ──► ego-browser（gemini.google.com）
   ├──► GeminiAppDriver   ──► orca computer（Gemini.app 任务模式，macOS）
   └──► Orca 插件界面     ──► 右侧栏面板、底部状态栏与待审批通知
```

## 核心特性

- **双载体自动路由**
  - 不带 `--dir` 的任务走 **Gemini 网页版**（`readonly_text` 或 `web_task`）。网页版不读写本地文件。
  - 网页版任务（不带 `--dir`，或 `target=web`）未显式指定 `mode` 且 `work_type` 为 `code` / `review` 时，默认走网页版「任务」模式（`web_task`）；显式传 `mode: "readonly_text"` 仍走普通对话。
  - 带 `--dir` 时，自动路由选 **Gemini.app** 任务模式，除非 `mode` 是 `readonly_text` 或 `web_task`。App 路径只能在 macOS 上用：其他系统上凡是要用 App 的请求都直接报错 `app_unsupported`，带 `--allow-web-fallback` 也一样。网页版被关闭时，带 `--dir` 的 `readonly_text` 任务直接报错 `web_disabled`，不会改派给能写文件的 App。
  - App 和网页版之间没有故障自动切换。唯一例外：自动路由的 `--dir` 任务遇到 App 槽位全忙，且调用方传了 `--allow-web-fallback`（MCP 为 `allow_web_fallback: true`）、溢出设置开着时，才改走网页版。显式 `target=app` 不会溢出。溢出的任务只带任务书文本。
- **网页版 Markdown 保留与流式读取**
  - 直接从 Gemini 网页 DOM 序列化提取 Markdown：保留 GFM 表格（`| --- |`）、代码围栏语言与 4 空格缩进、标题、嵌套列表、行内代码、粗斜体和链接，自动剔除复制/导出等按钮文字。
  - 清洗模式选择器无障碍文案（`appliedModeLabel` 如 `Helium 中`）。
  - 网页版 `running` 期间增量写入 `result.md`；面板支持在首段输出前点击「实时查看输出」并自动切入正文（实时视图重读前 `64 KB`，按 UTF-8 字符边界截断）。
  - 已完成的大文件按字节区间分页读取（每页 36 KB、200 KB 滑动窗口、跨页自动平衡代码围栏），导出上限 `10 MiB`。
- **模型档位（仅网页版生效）**
  - 标准档位：`auto` / `fast` / `thinking` / `pro`（兼容旧别名 `flash` / `helium` / `carbon` / `neon`）。
  - `work_type` 预设：`extract`（`fast`/`medium`）、`implement`（`fast`/`high`）、`code`（`pro`/`xhigh`）、`review`（`pro`/`xhigh`；网页版 `xhigh` 选菜单里的 `高` / `High`）。
  - 切换是尽力而为：菜单里找不到对应项时，任务按页面当前设置照常执行，实际值看 `applied_mode_label`。
  - **Gemini.app 忽略 `model`、`effort`、`work_type`**：任务记录会保存这些值，但桥接器不会改 App 里的任何设置。
  - 可选 `modelMenuKeywords`（如 `fast=Flash,thinking=Thinking,pro=Pro`），适配不同地区/灰度账号的模型菜单名称。
- **单号多槽位并发与本地交接文件**
  - 默认 **App 5 槽 + 网页版 5 槽**（Orca Settings 各可调 `1–10` 槽），支持文件锁租约与死进程自动回收。
  - App 任务的交接文件放在项目内 `.gemini-bridge/<task_id>/{brief.md,result.md}`，并把 `.gemini-bridge/` 写入 `.git/info/exclude`（兼容 git worktree），所以这些文件不出现在 `git status` 里，也不改 `.gitignore`。网页版任务的文件放在状态目录。
- **权限档位**
  - `ask`（请求批准，默认：桥接器不点任何确认卡，逐张由你确认）。
  - `safe_auto`（替我批准，需手动开启）：按工具名点「允许」读写类工具卡，不解析工具路径；目录名与任务目录一致的文件夹授权卡也点「允许」；遇到「无法完成备份」卡会点「继续」，即不备份照改。
  - `full_access`（完全访问，高风险、需手动开启）：工具、文件夹授权、备份这三种确认卡全部点掉，包括执行命令、联网、删除类工具。代码不限制目录，只应在可信目录使用。
  - 其他带「允许」和「取消」的弹窗，任何档位都不代点，任务显示为待审批，并带上弹窗原文。
  - 档位只决定桥接器代点哪些确认卡，不是沙箱：桥接器限制不了 Gemini.app 读写什么，App 任务没有只读档。
  - 单次任务的 `permission_cap` 只能降权。能执行 shell 命令的 Agent 仍可用 `gemini-bridge config --set-permission` 改全局默认值。
  - 追问的权限不会高于前一轮，即使你调高了全局默认值，或传了更高的 `permission_cap`。需要更高权限时请新派任务。
  - 文件夹授权卡只比较目录名，不比较完整路径。
  - 禁止将 `~/.orca/bots/`（含软链接绕行）作为 `target=app` 工作目录。
  - 取消待审批任务时先拒绝授权弹窗，再在短窗口内点击后续出现的「停止」按钮。
  - 取消任务或任务超时后，如果确认不了 Gemini.app 已停下，槽位会留在 `error`。请先检查对话，再到面板里释放槽位，或运行 `gemini-bridge slots --release <slot_id>`。释放之前，`prepare-slots` 会跳过它。
- **Orca 右侧栏状态与跨会话跳转**
  - 点击底部状态栏（`Gemini 空闲` / `运行中` / `待审批`）自动打开右侧栏面板。
  - 只有任务进入待审批时发通知；完成和失败都不发。
  - Tab 3「环境与资源」展示进程 **RSS 内存**（`Gemini.app`、`ego-browser`、MCP 实例、后台轮询）与 **磁盘占用**（`tasks/`、`task-files/`、`events.jsonl` 5 MiB 轮转水位百分比、项目 `.gemini-bridge/`），在面板加载或点刷新时采样。
  - 自动记录发起方信息，支持跳转回原会话：终端型走 `terminal.focus`、Orca Bot 支线会话走 `orca bot chats open --focus`（均显示「跳回主会话」），普通聊天会话兜底为「打开所在工作区」。
  - 任务完成列表支持 `12/N` 展开/收起；提示条带「关闭」按钮且切 Tab 自动清空；进行中打开的结果在任务移入「最近完成」时保持展开；支持结果预览/完整流式读取、在编辑器或文件管理器打开、复制路径、导出；支持中英文双语界面（默认中文，右上角一键切 `EN`）。
- **保留与日志轮转**
  - Orca 插件运行时每 6 小时清理一次：超过 14 天或超出 200 条的终态任务，连同结果目录（`task-files/`、项目 `.gemini-bridge/`）一起删除，活跃任务保留。没装插件时手动运行 `gemini-bridge prune [--dry-run]`。
  - `events.jsonl` 超 `5 MiB` 自动轮转为 `.1`。

## 环境要求

- **Node.js `>= 20.10.0`**：通过 `npm run build` 编译 `dist/` 兼容 Node 20/22 LTS；Node `>= 22.18` 亦可直接运行 `.ts`。
- **平台**：macOS。Windows 为实验性、未验证。Linux 暂不支持（`ego-browser` 没有官方 Linux 版本）。
- **Gemini 网页版模式**：`ego-browser`（`ego lite`）并登录 `https://gemini.google.com/app`。
- **Gemini.app 任务模式（仅 macOS，可选）**：macOS 15+ Apple Silicon、官方 `Gemini.app`、**Orca**（`>= 1.4.276`）并授权辅助功能。
- `gemini-bridge doctor` 把网页版和 `Gemini.app` 分开判断，任一可用即通过（退出码 0）；`--target web|app` 只查一边。没有 `ego-browser` 时网页版是 0 个槽。它查不出浏览器是否已登录 Gemini，通过不代表网页版任务一定能跑。

## 快速开始

### 1. 安装 CLI 与 MCP 服务

```bash
git clone https://github.com/BryanYue/orca-gemini-bridge.git
cd orca-gemini-bridge
npm install
npm run build
node scripts/install.mjs   # 创建 ~/.local/bin 软链，请确认 ~/.local/bin 在 PATH 中
gemini-bridge doctor
```

### 2. 接入外部独立 CLI（MCP + Skill）

作为 Orca 插件安装并批准后，Orca 按 `orca-plugin.json`（`contributes.mcpServers`）注册 `gemini-bridge` MCP；仅在 Orca 外部的独立 CLI 中使用时才需要运行 `setup-agent`。

先预览改动（不写任何文件，只显示会加的那一段）：

```bash
gemini-bridge setup-agent --agent all --dry-run
```

确认后执行（可选 `antigravity`、`codex`、`claude`、`all`；`all` 会跳过没有配置文件的工具）：

```bash
gemini-bridge setup-agent --agent all
```

它只改自己那一段，并且先检查全部文件再动手：有一个不能安全地改，就一个都不写，并打印可以手动粘贴的片段；写入出错时，全部恢复原样。第一次改某个文件前，会在旁边存一份 `<文件>.gemini-bridge-backup-<时间>`（`0600`），以后不再覆盖。会更新：
- **Antigravity**：`~/.gemini/config/mcp_config.json` 与 `~/.agents/skills/gemini-bridge`
- **Codex CLI**：`~/.codex/config.toml`（或 `$CODEX_HOME/config.toml`），共用 `~/.agents/skills/gemini-bridge`
- **Claude Code**：`~/.claude.json`、`~/.claude/.claude.json`（若存在）与 `~/.claude/skills/gemini-bridge`；设了 `CLAUDE_CONFIG_DIR` 时，改的是该目录下的 `.claude.json` 与 `skills/`
- **Cursor**：不写文件；`--agent cursor` 打印可加到 `~/.cursor/mcp.json` 的片段

`--uninstall` 会移除这一段。`~/.agents/skills` 里的共享 Skill 会保留，因为多个工具都在用。不会改 Orca 内部的 profile。`node scripts/setup-hosts.mjs` 仍可使用，效果相同。

### 3. 安装 Orca 插件（可选）

> **前置说明**：Orca 会从 `PATH` 拉起 `gemini-bridge-mcp`。通过 GitHub 安装插件前请先完成第 1 步（`npm install && npm run build && node scripts/install.mjs`）并确认 `gemini-bridge doctor` 找到了 `gemini-bridge-mcp` 入口。

从 GitHub 安装：

```bash
orca plugin install https://github.com/BryanYue/orca-gemini-bridge
```

或本地开发加载：

```bash
orca plugin validate .
orca plugin dev load .
```

插件 manifest 使用可移植命令 `"gemini-bridge-mcp"`（走 `PATH`，无硬编码用户路径），声明的权限为 `notifications:show`、`settings:own`、`workspace:read`、`workspace:write`、`agent:read`。插件 worker 以 `trusted-worker` 方式执行，按你的用户权限读写文件、启动进程，这份权限清单不是沙箱。

## 常用命令

```bash
# 网页版评审（未传 mode 默认走 web_task + pro/xhigh）
gemini-bridge dispatch --brief task.md --target web --work-type review --json

# macOS 本地 Gemini.app 任务（目录需已在 Gemini.app 中关联）
gemini-bridge dispatch --brief task.md --dir /path/to/repo --target app --json

# 追问（网页版开新会话，带上任务标题和上一轮结果的前 4000 字符）
gemini-bridge followup --task-id <id> --text "补充边界分析" --json

# 状态、槽位与历史清理
gemini-bridge status --json
gemini-bridge status --all --json
gemini-bridge slots --json
gemini-bridge prune --dry-run --json

# 查看版本（-v 也行）。orca-gemini-bridge 与 orca-gemini-bridge-mcp 是带包名的同一套命令
orca-gemini-bridge --version
```

`dispatch --background` 只省掉投递之后的等待：命令仍要先等空槽（默认最长 60 秒）并完成投递才返回。不加时，投递后 CLI 再等结果最多 120 秒（`--wait-seconds`，上限 160）。

## 已知限制与排查

- **运行中实时画面上限**：任务 `running` 期间实时视图只从 `offset: 0` 重读前 `64 KB`；更长输出待任务完成后可通过流式分页完整浏览。
- **普通聊天会话跳转**：Orca 宿主 API 支持终端聚焦与 Bot 支线会话聚焦；普通聊天会话仅打开所在工作区（「打开所在工作区」）。
- **网页版登录态**：若提示 `needs_login`，在 `ego lite` 中重新登录 `https://gemini.google.com/app` 后重试。
- **`maybe_sent`**：桥接器发送时中断，或没能确认是否发出，Gemini 可能已经收到。先到 Gemini 里看那条对话，不要直接重派。槽位会留在 `error`，确认后到面板里释放，或运行 `gemini-bridge slots --release <slot_id>`。
- **macOS 辅助功能权限**：若 `doctor` 提示 `orca computer` 不可用，请在「系统设置 → 隐私与安全性 → 辅助功能」中为 Orca 授权。
- **权限提示**：默认权限为 `ask`（桥接器不点任何确认卡）；仅当你明确接受自动点击确认卡的风险时，再按需手动切换为 `safe_auto` 或 `full_access`。

## 合规与安全声明

- 本工具在你自己的电脑上，通过官方桌面客户端（macOS 辅助功能 / `orca computer`）与你已登录的 `ego-browser` 会话调用 Gemini。
- 不包含任何私有 API 逆向、凭证抓取、CAPTCHA/反爬绕过或账号自动切换功能。
- 在 macOS 上，`gemini-bridge doctor` 会**只读**读取 `~/Library/Preferences/com.google.GeminiMacOS.plist` 与 `~/Library/Application Support/com.google.GeminiMacOS/account_config` 以列出已关联文件夹。不修改这两个文件，也不经网络发送。结果（含账号别名和目录路径）会写入状态目录的 `doctor.json`，并显示在 `doctor` 输出和面板里。对外分享请用 `gemini-bridge doctor --redact`：只输出版本、状态和计数，且不保存。
- 请自行确认遵守 Google 服务条款与所在组织的数据合规要求。

## 开发与校验

```bash
npm run build
npm run typecheck:cli
npm run typecheck       # 需先执行 `orca plugin types` 或 `orca plugin dev load .`
npm test                # 需要 Node >= 22.18
orca plugin test .
orca plugin check .
orca plugin validate .
npm run privacy:check
```

## 许可

[MIT](LICENSE)
