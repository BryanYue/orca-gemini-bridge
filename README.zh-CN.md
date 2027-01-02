# orca-gemini-bridge

[English](README.md) | [简体中文](README.zh-CN.md)

> **非官方社区项目。** 与 Google 没有任何关联，也没有得到 Google 的认可或赞助。Gemini 和 Gemini.app 是 Google LLC 的商标。

在 Claude Code、Codex、Antigravity 或终端里，把任务交给你已经订阅的 Gemini。桥接器在后台驱动 Gemini 网页版，或 macOS 上 Gemini.app 的任务模式，把回答存成 Markdown。提供命令行工具、stdio MCP 服务和一个可选的 Orca 插件。

**解决什么问题：** 活都在编码 Agent 里干，Gemini 订阅闲着；两边来回复制粘贴又很打断思路。评审、调研和边界清楚的小任务，可以直接派过去。

动手前先看[什么时候不该用](#什么时候用什么时候不用)，以及[任务会不会改我的文件](#任务会不会改我的文件)。

## 安装

需要：

- Node.js 20.10 或更高版本。
- [ego lite](https://github.com/citrolabs/ego-lite)，它自带 `ego-browser`。装好并打开，在里面登录 <https://gemini.google.com/app>。Gemini.app 任务[另有要求](#平台支持)。

命令是 `orca-gemini-bridge`。`gemini-bridge` 是它的短名，但如果装过旧版，或装过别人的同名包，短名可能启动的是另一份，所以文档里都用长名。

```bash
npm install -g orca-gemini-bridge
orca-gemini-bridge config --set-language zh   # 默认就是中文；想看英文把 zh 换成 en
orca-gemini-bridge setup-agent --agent all --dry-run
```

预览不会写任何文件，只显示要给 Claude Code、Codex、Antigravity 加什么。确认没问题，去掉 `--dry-run` 再跑一次，然后自检：

```bash
orca-gemini-bridge setup-agent --agent all
orca-gemini-bridge doctor
```

- 一定先全局安装。`setup-agent` 不能通过 `npx` 运行，因为 npx 的临时目录随时可能被清掉。
- `all` 会跳过还没有配置文件的工具。想为它新建配置，就点名指定，例如 `--agent codex`。
- 在 Agent 里开一个新会话，新配置才会生效。
- 语言设置对命令行、MCP 服务和插件都生效。任务的出错原因按出错当时设置的语言保存，之后切换语言不会跟着变。
- 切换语言后要在 Agent 里开一个新会话：多数客户端只在连接时读一次 MCP 工具说明。

## 跑通第一个任务

确认 ego lite 开着、已登录：

```bash
orca-gemini-bridge dispatch --brief-text "用三句话解释 TCP 和 UDP 的区别。" --target web --mode readonly_text --json
```

它在 Gemini 网页版开一个普通对话，发出这句话和桥接器附加的一小段格式要求，不读也不写你的任何文件。通常不到 1 分钟出结果，慢的时候要几分钟。

命令最多等 120 秒。返回 `"status": "done"` 时，回答就在 `result` 里。返回 `"status": "running"` 时不要重派，用输出里的 `task_id` 取结果：

```bash
orca-gemini-bridge status --task-id <task_id> --json
```

回答同时存成一个 Markdown 文件，路径就是输出里的 `result_path`。

## 什么时候用，什么时候不用

| 你的情况 | 该用什么 |
|---|---|
| 想用手头的 Gemini 订阅做评审、调研、听第二意见，又不想离开 Agent 或终端 | 本工具（Gemini 网页版） |
| 在满足[要求](#平台支持)的 Mac 上处理某个本地目录里的小任务，范围清楚，你能随时处理确认卡 | 本工具（Gemini.app） |
| 想要一个在终端里干活、用 Google AI 套餐额度的编码 Agent | Google 的 [Antigravity CLI](https://antigravity.google/product/antigravity-cli)，它也有[无界面模式](https://antigravity.google/docs/cli/headless/) |
| 服务器、CI、生产代码、Linux，或需要有文档的编程接口 | [Gemini API](https://aistudio.google.com/docs) |
| 要跑 shell 命令、要碰密钥、要跨很多文件重构，或几秒钟就能改完 | 交给主力编码 Agent |
| 数据或所在组织的规定不允许对这些应用做自动化操作 | 不要用本工具 |

## 任务会不会改我的文件

| 走哪条路 | 读项目文件 | 写项目文件 |
|---|---|---|
| Gemini 网页版 | 不读 | 不写。回答存在桥接器的状态目录里。 |
| Gemini.app（带 `--dir`） | 读 | **会写。** Gemini.app 就在那个目录里干活。 |

- `dispatch` 带 `--dir` 又没传 `--mode` 时，走 Gemini.app。加上 `--mode readonly_text` 就改走网页版，网页版只收到任务书，需要的内容要贴进去。
- App 任务的 `brief.md` 和 `result.md` 放在项目内的 `.gemini-bridge/<task_id>/`。桥接器把这个目录写进 `.git/info/exclude`，不改 `.gitignore`。
- App 任务结束后，看一下 `git diff`。
- App 任务结束后，`status`、`wait` 和插件任务卡会说明：任务期间，这个目录所在的 Git 工作区有没有改动（`--json` 和 MCP 返回里是 `workspace_changed`）。桥接器只是事后看一眼，不拦也不撤销任何改动。
  - 说的是**任务期间**有改动，不是「Gemini 改的」：你自己或别的 Agent 同时在改，也会算进来。想隔开，就给任务单独一个 worktree。
  - 看不到被 Git 忽略的文件，也不看 `.gemini-bridge/`。比较的是一轮开始和结束两个时刻，中间改了又改回去的可能看不出来。
  - `null`（界面上不显示任何一句）表示不知道，比如目录不是 Git 仓库、git 失败或超过 10 秒、桥接器没确认 Gemini 已经停下。它不代表没改动。
  - 取消的任务，要等确认 Gemini 停下后才记下结果，比状态变化晚一点，所以 `wait` 返回时可能还没有，再调一次 `status`。

权限档位决定桥接器替你点哪些 Gemini.app 确认卡：

| 档位 | 桥接器会点什么 |
|---|---|
| `ask`（默认） | 什么都不点。每张卡由你在 Gemini.app 里处理，处理前任务显示 `needs_approval`。 |
| `safe_auto`（需手动开启） | 读写类工具卡点「允许」，只按工具名判断；文件夹授权卡里的目录名和任务目录名一致时点「允许」；遇到「无法完成备份」点「继续」，也就是不备份照改。 |
| `full_access`（需手动开启，风险高） | 工具、文件夹授权、备份三类卡全部点掉，包括执行命令、联网和删除。代码不限制目录。 |

**这些档位不是沙箱。** 桥接器限制不了 Gemini.app 读写什么；选 `ask` 也不代表 App 每次改文件前都会问。不认识的确认卡，任何档位都留给你处理。

- `--permission-cap <档位>` 只能把单个任务降权；追问的权限不会高于前一轮。
- 能执行 shell 命令的 Agent，仍可以用 `orca-gemini-bridge config --set-permission <档位>` 改默认档位。
- `~/.orca/bots/` 不能作为 App 的工作目录，经软链接绕过去也不行。

## 平台支持

| | Gemini 网页版 | Gemini.app |
|---|---|---|
| macOS | 支持 | 支持，需 macOS 15+ 和 Apple 芯片 |
| Windows | 实验性、未验证 | 不提供 |
| Linux | 暂不支持 | 不提供 |
| 需要什么 | Node.js 20.10+；已登录 Gemini 的 ego lite | [Gemini.app](https://support.google.com/gemini/answer/17011627)（macOS 15+、Apple 芯片）；[Orca](https://github.com/stablyai/orca) 1.4.276+ 并授予辅助功能权限；项目目录已在 Gemini.app 里关联 |

关联目录的方法：打开 Gemini.app 设置（⌘,），进入「任务 → 关联的文件夹」。

`ego-browser` 没有官方 Linux 版本，ego lite 把 Linux 列在路线图里。它提供 Windows 安装包，但本项目还没在真实的 Windows 机器上跑过。非 macOS 系统上，凡是要用到 App 的请求都会报 `app_unsupported`。

`orca-gemini-bridge doctor` 把两个载体分开判断，任一可用就通过（退出码 0）；`--target web|app` 只查一边。它查不出浏览器是否已登录，所以通过了不代表网页版任务一定能跑。

## 在 Agent 里使用

运行过 `setup-agent` 之后，直接用大白话说就行，例如：“用 gemini-bridge 把这份方案发给 Gemini 评审，再总结一下意见。”

MCP 服务有四个工具：`dispatch`、`followup`、`status`、`cancel`。`setup-agent` 负责注册这个服务和一份 Skill：

| `--agent` | 改哪些文件 |
|---|---|
| `claude` | `~/.claude.json`、`~/.claude/.claude.json`（存在时）、`~/.claude/skills/gemini-bridge`。设了 `CLAUDE_CONFIG_DIR` 时，改该目录下的文件。 |
| `codex` | `~/.codex/config.toml`（或 `$CODEX_HOME/config.toml`）、`~/.agents/skills/gemini-bridge` |
| `antigravity` | `~/.gemini/config/mcp_config.json`、`~/.agents/skills/gemini-bridge` |
| `cursor` | 不改任何文件，只打印可放进 `~/.cursor/mcp.json` 的片段。 |

它只改自己那一段，并且先检查全部文件再动手：有一个不能安全地改，就一个都不写，打印可手动粘贴的片段。写入出错时全部恢复。第一次改动已有文件前，会在旁边留一份私有备份。`--uninstall` 移除这一段；`~/.agents/skills` 里的共享 Skill 保留。Orca 自己的 profile 不会动。

通过 MCP 调 `dispatch` 和 `followup`，默认等 45 秒，没跑完就返回 `running` 和 `task_id`。需要审批的任务会立即以 `needs_approval` 返回。要等结果，调 `status` 时传 `task_id` 和 `wait_seconds`（最多 160），不要反复查询。

## Orca 插件（可选）

插件在右侧栏提供面板，可以看槽位、进度和结果，还有审批按钮。面板也显示桥接器的资源占用，打开或刷新时采样。

**只装插件不够。** Orca 用 `orca-gemini-bridge-mcp` 启动插件的 MCP 服务，只从 `PATH` 里找，找不到也不会改用旧名，所以还要装上面的 npm 包。缺这个命令时，`doctor` 和面板会给出安装方法，面板上有「复制安装命令」按钮。已经用 `setup-agent` 配过的工具继续用自己的配置，不会出现两份。

```bash
orca plugin install https://github.com/BryanYue/orca-gemini-bridge
```

命令会停在 `approval_required`，列出插件要的权限，并给出带 `--approve` 的重跑命令。更新后的版本如果要得比你批准过的多，要重新批准。插件 worker 以 `trusted-worker` 方式运行，拥有你的用户权限；权限清单不是沙箱。

设置可以用 `orca-gemini-bridge config` 改，也可以在 Orca 设置 → 插件 → Gemini Bridge (Unofficial) 里改，改的是同一份。用命令行改的，设置页要等插件下次启动才显示新值，比如重启 Orca 之后。要在插件启用时改设置页：停用时改的，重新启用后会被现有设置盖掉。

设置页上的说明写得短，其余的在这里：

- **默认权限档位。** 每一档会点哪些确认卡，见[任务会不会改我的文件](#任务会不会改我的文件)。默认是 `ask`；`safe_auto` 和 `full_access` 需要手动开启。`safe_auto` 对读写卡只按工具名判断，对文件夹授权卡只比对目录名。派发时只能降权。
- **默认模型**（仅网页版）。`fast` 适合日常、提取和单测，`thinking` 适合推理和综合，`pro` 适合深度分析和代码。`helium`、`carbon`、`neon` 是旧别名，仍然接受。`--work-type` 预设见[运行机制](#运行机制)。
- **模型菜单关键词。** 优先于内置名称匹配，键是 `fast`、`thinking`、`pro`。
- **槽位。** App 和网页版分开计数，默认合计 10 个。
- **审批超时。** 等你审批的时间不计入任务超时。
- **溢出到网页版。** 只对 `--target auto` 生效，`--target app` 不溢出。一边出错时不会自动改走另一边。

Claude Code 和 Codex 装插件就有桥接工具，Antigravity 没有，要单独运行 `orca-gemini-bridge setup-agent --agent antigravity`。

## 能依赖什么

**可以依赖：**

- 命令名 `orca-gemini-bridge`、`orca-gemini-bridge-mcp`、`gemini-bridge`、`gemini-bridge-mcp`。
- 四个 MCP 工具 `dispatch`、`followup`、`status`、`cancel`。
- 六种任务状态：`queued`、`running`、`needs_approval`、`done`、`failed`、`cancelled`。
- `config.json` 里本版本不认识的键会原样保留。

**尽力而为：**

- 在网页版切换模型和思考等级。菜单里找不到对应项时，按页面当前设置执行，实际值看 `applied_mode_label`。
- 识别弹窗和确认卡。
- Google 改了网页或应用之后继续可用。

**不承诺：**

- App 任务有沙箱或只读模式。
- 取消或超时之后 Gemini 一定停下了。确认不了时，槽位留在 `error`。
- 报发送失败时 Gemini 一定没收到，除非 `retry_safe` 是 `true`。见[排查问题](#排查问题)里的 `maybe_sent`。
- App 和网页版一边失败时自动改走另一边。
- 发给 Gemini 的内容全部用你设置的语言。桥接器附加的那几句说明一直是中文。网页版会让 Gemini 用任务书的语言回答；Gemini.app 没有这句要求，在意语言就写进任务书。

## 常用命令

```bash
# 把 task.md 里写的要求发给网页版评审。不传 --mode 时，code 和 review 类任务
# 用 Gemini 网页自带的「任务」模式（web_task）
orca-gemini-bridge dispatch --brief task.md --target web --work-type review --json

# Gemini.app 任务；目录要先在 Gemini.app 里关联
orca-gemini-bridge dispatch --brief task.md --dir /path/to/repo --target app --json

# 对已结束的任务追问
orca-gemini-bridge followup --task-id <task_id> --text "再比较一下边界情况" --json

# 等任务做完，或等到需要你处理
orca-gemini-bridge wait --task-id <task_id> --json

# 查看和清理
orca-gemini-bridge status --json
orca-gemini-bridge status --all --json
orca-gemini-bridge cancel --task-id <task_id> --json
orca-gemini-bridge slots --json
orca-gemini-bridge slots --release <slot_id>
orca-gemini-bridge prune --dry-run --json

orca-gemini-bridge --version
```

`dispatch --background` 只省掉投递之后的等待：命令仍要先等到空槽（默认最长 60 秒），把任务书发出去才返回。`dispatch` 和 `followup` 的 `--wait-seconds` 默认 120，最大 160。全部参数见 `orca-gemini-bridge --help`。

`wait` 的输出和 `status --task-id` 一样，在任务结束或需要审批时返回。不传 `--wait-seconds` 就一直等；它从不取消任务：到时间或按 Ctrl-C，任务照常继续。它只等开始等的那一轮，中途有追问开了新一轮，会以 1 退出。

| 退出码 | 含义 |
|---|---|
| 0 | 完成 |
| 1 | 失败，或命令本身没做成（找不到任务、已开始新一轮） |
| 2 | 参数错误 |
| 3 | 在等你审批 |
| 4 | 已取消，或在浏览器里被停掉 |
| 124 | 到了 `--wait-seconds`，任务仍在继续 |

任务失败、在等你审批，或取消后没确认 Gemini 已停下时，输出里会说明下一步怎么做。`--json` 和 MCP 返回的任务这时会多一个 `attention` 字段：

| 字段 | 含义 |
|---|---|
| `code` | 出了什么事，例如 `needs_login`、`maybe_sent` |
| `phase` | `before_send`：Gemini 没收到。`sending`：不确定。`after_send`：Gemini 已收到。 |
| `retry_safe` | `true` 表示再发一次不会在 Gemini 里多出一条，不代表再发一次就会成功。 |
| `next_steps` | 下一步怎么做，用你设置的语言写。措辞可能会改，不要用程序解析。 |

`dispatch` 或 `followup` 报错而没有返回任务时，`--json` 里也有这个字段；MCP 的报错文字里会列出下一步。

## 运行机制

- **模式。** `--mode workspace` 通过 Gemini.app 在目录里干活，`readonly_text` 是网页版普通对话，`web_task` 是网页自带的「任务」模式。
- **路由。** 不带 `--dir` 走网页版。带 `--dir` 走 Gemini.app，除非 `--mode` 是 `readonly_text` 或 `web_task`；`--target app` 不能和这两个模式同时用。App 和网页版不会互相兜底，只有一个例外：自动路由的 `--dir` 任务在没有可用的 App 槽位时（都在忙，或空闲的绑定了别的目录）可以改走网页版，前提是你传了 `--allow-web-fallback`，且溢出设置开着（默认开）。这时网页版只收到任务书。
- **追问。** 网页版开新对话，带上任务标题和最近一次回答的前 4000 个字符；上一轮失败、没有回答时，带的是更早那一次的。带的那次回答没写完的（被停掉、失败、超时或取消），会告诉 Gemini 内容可能不完整。Gemini.app 在原对话里继续。
- **模型设置（仅网页版）。** `--model auto|fast|thinking|pro`、`--effort low|medium|high|xhigh`，或用 `--work-type` 预设：`extract`（fast、medium）、`implement`（fast、high）、`code` 和 `review`（pro、xhigh）。`xhigh` 对应页面上的「高」。Gemini.app 忽略这三个参数。账号的模型菜单用的是别的名字时，用 `orca-gemini-bridge config --set-model-keywords "fast=2.5 Flash,pro=2.5 Pro"` 对应上，引号里换成你菜单上的名字（键是 `fast`、`thinking`、`pro`）。
- **槽位。** 默认 App 5 个、网页版 5 个，各自可设 1–10。
- **网页任务的标签页。** 任务跑的时候可以去看。你在里面点开了别的对话，桥接器不会往里发、不会读它的回答，也不会停它；切回这条任务的对话，就接着读。刚发出去的 20 秒左右，Gemini 还没给对话编号，桥接器靠提问的开头来认：这时另一条对话的提问如果开头完全一样，它分不清。
- **停止网页任务。** 还没发出去就取消的，不会再发。已经发出去的，取消或超时后，桥接器会点「停止」，Gemini 弹框再问一次时替你确认，然后看着它停下，最长约 20 秒。没看到它停下，就让标签页留在那条对话上，槽位留在 `error`。有「停止」就点；没有，就等 Gemini 自己写完，再释放槽位。「任务」模式把活分给子智能体以后，页面上没有「停止」，那时只能等。这个标签页在 ego lite 里，所在的 Space 按槽位取名，比如 `gemini-bridge-web-1`；还没写完的对话，在别的标签页里打开是空的。关掉标签页停不下 Gemini。
- **自己在浏览器里停掉。** 任务跑的时候，你在那个标签页里点了「停止」，任务就记成已取消，原因是 `stopped_in_browser`，槽位空出来。已经写出的字留在 `result.md`，桥接器会说明内容不完整。
- **结果。** 网页版回答边生成边写进 `result.md`，保留表格和代码块。
- **焦点。** 只有你主动要求时（点插件里的「切去 Gemini 审批」），桥接器才把 Gemini.app 切到前台。
- **Orca 通知。** 任务需要审批、完成或失败时插件会发通知；你自己取消的、在浏览器里停掉的不发，插件启动时已经结束的任务也不补发。
- **清理。** Orca 插件运行时每 6 小时清一次：超过 14 天或超出 200 条的已结束任务，连结果目录一起删。没装插件时手动运行 `orca-gemini-bridge prune`。

```text
Claude Code / Codex / Antigravity / 终端
              │
  orca-gemini-bridge（命令行） ·  orca-gemini-bridge-mcp（stdio MCP）
              │
  路由 · 槽位锁 · 权限档位 ── ~/.local/state/gemini-bridge/
              │
      ┌───────┴────────┐
  ego-browser      orca computer
  Gemini 网页版     Gemini.app 任务模式（macOS）
```

## 排查问题

- **`needs_login`：** 在 ego lite 里重新登录 <https://gemini.google.com/app>。报错里说了没有发给 Gemini，才直接再发一次；没这么说，就先到 Gemini 里找这条任务，因为消息发出后登录也可能失效。
- **`maybe_sent`：** 发送中途断了，或没法确认发没发出去。先找到那条对话看一眼，不要直接重派；网页版任务先看桥接器自己的标签页（见上面的「停止网页任务」）。看完再释放槽位。
- **槽位一直是 `error`：** 先确认对话停了，网页版任务也是看那个标签页，再运行 `orca-gemini-bridge slots --release <slot_id>`，或在面板里释放。
- **`orca computer` 不可用：** 在「系统设置 → 隐私与安全性 → 辅助功能」里给 Orca 授权。
- **`npm install` 报 `EEXIST`：** 已经有别的包占了 `gemini-bridge` 或 `gemini-bridge-mcp` 这个命令名。用 `npm ls -g` 找出来，不需要就卸掉。
- **跑的不是想要的那份：** `orca-gemini-bridge doctor` 会显示 `PATH` 里每个命令名指向哪里。
- **报问题：** 附 `orca-gemini-bridge doctor --redact` 的输出，不要贴完整的 `doctor` 输出。命令行会忽略拼错的参数，贴之前先确认输出开头写着「已脱敏」。

## 从源码安装

想改代码时，用这种方式代替 npm 包。

```bash
git clone https://github.com/BryanYue/orca-gemini-bridge.git
cd orca-gemini-bridge
npm ci
node scripts/install.mjs
```

脚本把四个命令链接到 `~/.local/bin`，这个目录要在 `PATH` 里。之后照上面运行 `setup-agent` 和 `doctor`。

## 卸载

```bash
orca-gemini-bridge setup-agent --agent all --uninstall
npm uninstall -g orca-gemini-bridge
```

从源码安装的，不用 `npm uninstall`，删掉 `~/.local/bin` 里那四个链接即可。任务历史保留在 `~/.local/state/gemini-bridge/`。

## 数据与合规

- 桥接器在你自己的电脑上操作官方的 Gemini 网页版和 Gemini.app，用的是你当前登录的账号，从不切换账号。
- 不使用私有 API，不提取凭证，不绕过验证码。
- 你发出的任务书会以你的账号发给 Google。Gemini.app 任务还会让 App 读取那个目录。
- 在 macOS 上，`doctor` 以只读方式读取 Gemini.app 的两个偏好文件，列出已关联的目录。结果（含账号别名和目录路径）存进状态目录的 `doctor.json`，也会出现在 `doctor` 输出和面板里。`doctor --redact` 只输出版本、状态和计数，不保存任何东西。
- 是否符合 Google 的条款、所在组织的规定和数据处理要求，由你自己负责。

## 开发

```bash
npm run build
npm run typecheck:cli
npm run typecheck       # 先执行 `orca plugin types .`
npm test                # 需要 Node >= 22.18
orca plugin test .
orca plugin check .
orca plugin validate .
npm run privacy:check
```

版本记录见 [CHANGELOG.md](CHANGELOG.md)。

## 许可

[MIT](LICENSE)
