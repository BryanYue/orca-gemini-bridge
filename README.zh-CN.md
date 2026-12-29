# orca-gemini-bridge

[English](README.md) | [简体中文](README.zh-CN.md)

> **非官方社区插件声明**：本项目为独立开发的非官方工具，与 **Google** 无任何关联，亦未获得 Google 官方认可或赞助。Gemini 与 Gemini.app 均为 Google LLC 的商标。

将本机闲置的 **Gemini 网页版**（`ego-browser`）与 **Gemini.app 任务模式**（macOS，`orca computer`）桥接为纯后台、零抢焦点的统一 **CLI / stdio MCP 服务** 与 **Orca 原生右侧栏插件**。

## 为什么做这个工具

日常主力编码大多在 **Claude Code**、**Codex CLI**、**Antigravity** 中完成，网页版/桌面端 Gemini 订阅往往闲置；手动复制粘贴会打断节奏，而逆向私有 API 又存在账号与合规风险。

`orca-gemini-bridge` 直接驱动本机官方 Gemini 客户端与已登录的 `ego-browser` 会话，在**后台不抢占窗口与键盘焦点**的前提下接收任务、在 Orca 右侧栏实时展示槽位与结果流，并把结构化 Markdown 结果回传给发起方 Agent。

## 整体架构

```text
主力 Agent（Claude Code / Codex CLI / Antigravity / 终端）
              │
              ▼
  gemini-bridge CLI  /  gemini-bridge-mcp (stdio MCP)
              │
              ▼
  Orchestrator（路由 · 5+5 槽位锁 · 权限分级护栏）
   ├── .gemini-bridge/<task_id>/{brief.md,result.md}（自动写入 .git/info/exclude）
   ├── ~/.local/state/gemini-bridge/（tasks、slots、events.jsonl、logs）
   │
   ├──► GeminiWebDriver   ──► ego-browser（gemini.google.com，跨平台）
   ├──► GeminiAppDriver   ──► orca computer（Gemini.app 任务模式，macOS）
   └──► Orca 插件界面     ──► 右侧栏面板、底部状态栏与系统通知
```

## 核心特性

- **双载体自动路由**
  - 纯文本调研、方案对比、报错初筛自动走 **Gemini 网页版**（`readonly_text` 或 `web_task`）。
  - 网页版未显式指定 `mode` 且 `work_type` 为 `code` / `review` 时，默认走网页版「任务」模式（`web_task`）；显式传 `mode: "readonly_text"` 仍走普通对话。
  - 带本地 `--dir` 的读写任务在 macOS 上走 **Gemini.app** 任务模式。
- **网页版 Markdown 保留与流式读取**
  - 直接从 Gemini 网页 DOM 序列化提取 Markdown：保留 GFM 表格（`| --- |`）、代码围栏语言与 4 空格缩进、标题、嵌套列表、行内代码、粗斜体和链接，自动剔除复制/导出等按钮文字。
  - 清洗模式选择器无障碍文案（`appliedModeLabel` 如 `Helium 中`）。
  - 网页版 `running` 期间增量写入 `result.md`；面板支持在首段输出前点击「实时查看输出」并自动切入正文（实时视图从 `offset: 0` 重读上限 `64 KB`，避免断表或 UTF-8 乱码）。
  - 已完成大文件支持按字节区间流式分页读取（`36 KiB`/页、`200 KiB` 滑动窗口、跨页自动平衡代码围栏），导出（`files.saveAs`）走分片流式拼接（上限 `10 MiB`）。
- **通用语义模型档位**
  - 标准档位：`auto` / `fast` / `thinking` / `pro`（兼容旧别名 `flash` / `helium` / `carbon` / `neon`）。
  - `work_type` 预设：`extract`（`fast`/`medium`）、`implement`（`fast`/`high`）、`code`（`pro`/`xhigh`）、`review`（`pro`/`xhigh`；网页版 `xhigh` 映射最高档 `高` / `High`）。
  - 可选 `modelMenuKeywords`（如 `fast=Flash,thinking=Thinking,pro=Pro`），适配不同地区/灰度账号的模型菜单名称。
- **单号多槽位并发与零污染交接**
  - 默认 **App 5 槽 + 网页版 5 槽**（Orca Settings 各可调 `1–10` 槽），支持文件锁租约与死进程自动回收。
  - 项目交接文件放在 `.gemini-bridge/<task_id>/{brief.md,result.md}`，自动幂等写入 `.git/info/exclude`（兼容 git worktree），不改 `.gitignore`、不脏 `git status`。
- **分级权限与安全护栏**
  - `ask`（请求批准，默认：全部确认卡需人工确认）/ `safe_auto`（替我批准，需手动开启：按工具名放行读写类操作与备份继续，不解析工具路径；文件夹授权卡校验当前任务目录名）/ `full_access`（完全访问，高风险、需手动开启，仅限个人可信目录）。
  - 主控 Agent 只能降权，不能提权。
  - `safe_auto` 下文件夹访问确认弹窗严格匹配当前 `task.projectDir` 目录名（不再自动放行父级关联目录）；工具确认卡按读写工具名放行、不解析路径。
  - 禁止将 `~/.orca/bots/`（含软链接绕行）作为 `target=app` 工作目录。
  - 取消待审批任务时先拒绝授权弹窗，再在短窗口内点击后续出现的「停止」按钮。
- **Orca 右侧栏可观测性与跨会话跳转**
  - 点击底部状态栏（`Gemini 空闲` / `运行中` / `待审批`）自动打开右侧栏面板。
  - Tab 3「环境与资源」展示进程 **RSS 内存**（`Gemini.app`、`ego-browser`、MCP 实例、后台轮询）与 **磁盘占用**（`tasks/`、`task-files/`、`events.jsonl` 5 MB 轮转水位百分比、项目 `.gemini-bridge/`）。
  - 自动记录发起方信息，支持跳转回原会话：终端型走 `terminal.focus`、Orca Bot 支线会话走 `orca bot chats open --focus`（均显示「跳回主会话」），普通聊天会话兜底为「打开所在工作区」。
  - 任务完成列表支持 `12/N` 展开/收起；提示条带「关闭」按钮且切 Tab 自动清空；进行中打开的结果在任务移入「最近完成」时保持展开；支持中英文双语界面（默认中文，右上角一键切 `EN`）。
- **自动保留与日志轮转**：每 6 小时自动清理超过 14 天或超过 200 条的终态任务（保护活跃任务），`events.jsonl` 超 `5 MiB` 自动轮转为 `.1`；支持 `gemini-bridge prune [--dry-run]`。

## 环境要求

- **Node.js `>= 20.10.0`**：通过 `npm run build` 编译 `dist/` 兼容 Node 20/22 LTS；Node `>= 22.18` 亦可直接运行 `.ts`。
- **Gemini 网页版模式（跨平台）**：`ego-browser`（`ego lite`）并登录 `https://gemini.google.com/app`。
- **Gemini.app 任务模式（仅 macOS，可选）**：macOS 15+ Apple Silicon、官方 `Gemini.app`、**Orca**（`>= 1.4.276`）并授权辅助功能。非 macOS 上 `doctor` 自动降级提示并保持网页版可用。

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

作为 Orca 插件安装时，Orca 会通过 `orca-plugin.json`（`contributes.mcpServers`）自动原生注册 `gemini-bridge` MCP；仅在 Orca 外部的独立 CLI 中使用时才需要运行 `setup-hosts.mjs`。

```bash
node scripts/setup-hosts.mjs --agent all --dry-run
node scripts/setup-hosts.mjs --agent all
```

脚本会创建 `0600` 权限 `.bak` 备份并原子更新：
- **Antigravity**：`~/.gemini/config/mcp_config.json` 与 `~/.agents/skills/gemini-bridge`
- **Codex CLI**：`~/.codex/config.toml`（共用 `~/.agents/skills/gemini-bridge`）
- **Claude Code**：`~/.claude.json`、`~/.claude/.claude.json`（若存在）与 `~/.claude/skills/gemini-bridge`

### 3. 安装 Orca 插件（可选）

> **前置说明**：Orca 会从 `PATH` 拉起 `gemini-bridge-mcp`。通过 GitHub 安装插件前请先完成第 1 步（`npm install && npm run build && node scripts/install.mjs`）并用 `gemini-bridge doctor` 确认入口就绪。

从 GitHub 安装：

```bash
orca plugin install https://github.com/BryanYue/orca-gemini-bridge
```

或本地开发加载：

```bash
orca plugin validate .
orca plugin dev load .
```

插件 manifest 使用可移植命令 `"gemini-bridge-mcp"`（走 `PATH`，无硬编码用户路径），仅申请最小必要权限（`notifications:show`、`settings:own`、`workspace:read`、`workspace:write`、`agent:read`）。

## 常用命令

```bash
# 网页版评审（未传 mode 默认走 web_task + pro/xhigh）
gemini-bridge dispatch --brief task.md --target web --work-type review --json

# macOS 本地 Gemini.app 任务（目录需已在 Gemini.app 中关联）
gemini-bridge dispatch --brief task.md --dir /path/to/repo --target app --work-type implement --json

# 追问（网页版自动开新会话并携带上轮上下文）
gemini-bridge followup --task-id <id> --text "补充边界分析" --json

# 状态、槽位与历史清理
gemini-bridge status --json
gemini-bridge status --all --json
gemini-bridge slots --json
gemini-bridge prune --dry-run --json
```

## 已知限制与排查

- **运行中实时画面上限**：为避免重写导致断表或乱码，任务 `running` 期间实时视图仅从 `offset: 0` 重读前 `64 KB`；更长输出待任务完成后可通过流式分页完整浏览。
- **普通聊天会话跳转**：Orca 宿主 API 支持终端聚焦与 Bot 支线会话聚焦；普通聊天会话仅打开所在工作区（「打开所在工作区」）。
- **网页版登录态**：若提示 `needs_login`，在 `ego lite` 中重新登录 `https://gemini.google.com/app` 后重试。
- **macOS 辅助功能权限**：若 `doctor` 提示 `orca computer` 不可用，请在「系统设置 → 隐私与安全性 → 辅助功能」中为 Orca 授权。
- **权限提示**：默认权限为 `ask`（全部人工确认）；仅当你明确接受自动点击确认卡的风险时，再按需手动切换为 `safe_auto` 或 `full_access`。

## 合规与安全声明

- 本工具仅在用户本机通过官方桌面客户端（macOS 辅助功能 / `orca computer`）与用户已登录的 `ego-browser` 会话调用 Gemini。
- 不包含任何私有 API 逆向、凭证抓取、CAPTCHA/反爬绕过、多号自动化轮换或商业转售能力。
- 在 macOS 上，`gemini-bridge doctor` 会**只读**读取 `~/Library/Preferences/com.google.GeminiMacOS.plist` 与 `~/Library/Application Support/com.google.GeminiMacOS/account_config` 以列出已关联文件夹（不修改、不外传）。
- 请自行确认遵守 Google 服务条款与所在组织的数据合规要求。

## 开发与校验

```bash
npm run build
npm run typecheck:cli
npm run typecheck       # 需先执行 `orca plugin types` 或 `orca plugin dev load .`
npm test
orca plugin test .
orca plugin check .
orca plugin validate .
npm run privacy:check
```

## 许可

[MIT](LICENSE)
