/**
 * What the command line and the MCP server say, in both languages. Apart from i18n.ts, which the panel
 * loads and has no use for this. A string missing from either language is a type error.
 */
import type { BridgeLanguage } from '../core/i18n.ts'
import type { PruneResult } from '../core/store.ts'
import type { BridgeConfig } from '../core/types.ts'

interface SharedText {
  dashDir: string
}

export interface CliText extends SharedText {
  usage: string
  errorLine: (code: string, message: string) => string
  unknownCommand: (command: string) => string
  missingValue: (flag: string) => string
  badModelFlag: (value: string) => string
  badEffortFlag: (value: string) => string
  badDoctorTarget: (value: string) => string
  redactTakesNoValue: string
  badLanguage: (value: string) => string
  badPermission: (value: string) => string
  badModel: (value: string) => string
  badThinkingLevel: (value: string) => string
  badApprovalTimeout: (value: string) => string
  configReport: (config: BridgeConfig) => string
  slotReleased: (slotId: string, status: string) => string
  prepareNeedsDir: string
  slotInUse: (slotId: string, status: string, taskId: string) => string
  badTarget: (value: string) => string
  badMode: (value: string) => string
  badWorkType: (value: string) => string
  badFollowupWorkType: (value: string) => string
  badPermissionCap: (value: string) => string
  followupNeedsTaskId: string
  badTaskId: string
  waitingForApproval: (prompt: string) => string
  noActiveTasks: (appBusy: number, appTotal: number, webBusy: number, webTotal: number) => string
  cancelNeedsTaskId: string
  cancelledUnconfirmed: (taskId: string, error: string) => string
  cancelledUnsent: (taskId: string, error: string | null) => string
  cancelled: (taskId: string) => string
  alreadyEnded: (taskId: string, status: string) => string
  badMaxAgeDays: (value: string | undefined) => string
  badKeep: (value: string | undefined) => string
  pruned: (dryRun: boolean, result: PruneResult) => string
}

/** One entry per tool: what it does, and what each of its parameters is. */
export interface McpText extends SharedText {
  dispatch: Record<
    | 'description'
    | 'brief'
    | 'dir'
    | 'target'
    | 'mode'
    | 'work_type'
    | 'model'
    | 'effort'
    | 'permission_cap'
    | 'allow_web_fallback'
    | 'timeout_min'
    | 'wait_seconds'
    | 'background',
    string
  >
  followup: Record<
    | 'description'
    | 'task_id'
    | 'text'
    | 'work_type'
    | 'model'
    | 'effort'
    | 'permission_cap'
    | 'timeout_min'
    | 'wait_seconds'
    | 'background',
    string
  >
  status: Record<'description' | 'task_id' | 'all', string> & { wait_seconds: (maxSeconds: number) => string }
  cancel: Record<'description' | 'task_id', string>

  missingString: (key: string) => string
  dirNotString: string
  dirNotAbsolute: string
  modelNotString: string
  badModel: string
  effortNotString: string
  badEffort: string
  badWorkType: string
  badTarget: string
  badMode: string
  badPermissionCap: string
  badAllowWebFallback: string
  badWaitSeconds: string
  badTimeoutMin: string
  badTaskId: string
  failed: (code: string | null, message: string) => string
}

const CLI_ZH: CliText = {
  usage: `用法: orca-gemini-bridge <命令> [选项]

命令:
  dispatch        派发新任务（自动路由 Gemini.app / 网页版对话 / 网页版任务）
    --brief <文件> | --brief-text <文本>
    --dir <项目绝对路径>
    --target <auto|app|web>
    --mode <workspace|readonly_text|web_task>
    --work-type <extract|implement|code|review>
    --model <auto|fast|thinking|pro>
    --effort <low|medium|high|xhigh>
    --permission-cap <ask|safe_auto|full_access>
    --allow-web-fallback
    --timeout-min <分钟, 默认 45>
    --wait-seconds <秒, 默认 120>
    --background
    --json

  followup        追问续跑（网页版自动新开干净会话并携带前序结论）
    --task-id <ID> (--text <文本> | --brief <文件>)
    [--work-type ...] [--model ...] [--effort ...] [--permission-cap ...] [--timeout-min 45] [--wait-seconds 120] [--background] [--json]

  status          查看任务状态
    [--task-id <ID>] [--all] [--json]

  wait            等任务结束或需要处理后返回（不取消任务，Ctrl-C 也不影响后台）
    --task-id <ID> [--wait-seconds <秒>] [--json]（不传 --wait-seconds 一直等）
    退出码: 0 完成 · 1 失败或出错 · 2 参数错误 · 3 待审批 · 4 已取消 · 124 到时间仍在执行

  cancel          中止任务并释放槽位
    --task-id <ID> [--json]

  prune           清理过期历史任务、task-files 与项目 .gemini-bridge 目录
    [--max-age-days <天数, 默认 14>] [--keep <保留条数, 默认 200>] [--dry-run] [--json]

  prepare-slots   初始化 Gemini.app 复用槽位（有任务占用或等人工释放的槽位跳过）
    --dir <已关联目录> [--count 5] [--json]

  slots           查看或释放槽位
    [--release <slot_id>] [--json]

  doctor          运行环境体检（网页版与 Gemini.app 分开判断，任一可用即通过）
    [--target <web|app>] [--redact（脱敏，可贴进 issue）] [--json]
  config          查看或更新配置
    [--set-language <zh|en>] [--set-permission <level>] [--set-model <auto|fast|thinking|pro>] [--set-effort <low|medium|high|xhigh>]
    [--set-model-keywords <fast=...,pro=...>] [--set-app-slots <1-10>] [--set-web-slots <1-10>] [--set-approval-timeout <0-240>] [--json]

  setup-agent     把 MCP 和 Skill 接入 Claude Code、Codex、Antigravity（改动前备份，出错全部恢复；cursor 只打印片段）
    --agent <claude|codex|antigravity|all|cursor> [--dry-run] [--uninstall] [--json]

  --version, -v   输出版本号
`,
  errorLine: (code, message) => `错误 [${code}]: ${message}`,
  unknownCommand: (command) => `未知命令：${command}`,
  missingValue: (flag) => `参数 --${flag} 缺少取值`,
  badModelFlag: (value) => `非法 model: ${value}（可选 auto|fast|thinking|pro，兼容 helium|neon|carbon）`,
  badEffortFlag: (value) => `非法 effort: ${value}（可选 low|medium|high|xhigh）`,
  badDoctorTarget: (value) => `非法 target: ${value}（doctor 可选 web|app）`,
  redactTakesNoValue: '--redact 不接收取值',
  badLanguage: (value) => `非法语言：${value}（可选 zh|en）`,
  badPermission: (value) => `非法权限档位：${value}（可选 ask|safe_auto|full_access）`,
  badModel: (value) => `非法模型：${value}（可选 auto|fast|thinking|pro，兼容 helium|neon|carbon）`,
  badThinkingLevel: (value) => `非法思考等级：${value}（可选 low|medium|high|xhigh）`,
  badApprovalTimeout: (value) => `非法 approval-timeout: ${value}（可选 0–240，0 为关闭止损）`,
  configReport: (config) =>
    [
      `界面语言: ${config.language}`,
      `默认权限: ${config.defaultPermission}`,
      `默认模型/思考等级: ${config.defaultModel} / ${config.defaultThinkingLevel}`,
      `并发槽位: App ${config.maxAppSlots} + Web ${config.maxWebSlots}`,
      `审批超时止损: ${config.approvalTimeoutMin > 0 ? `${config.approvalTimeoutMin} 分钟` : '已关闭（持续等待）'}`,
    ].join('\n'),
  slotReleased: (slotId, status) => `已释放槽位 ${slotId} -> ${status}`,
  prepareNeedsDir: 'prepare-slots 需要 --dir <已关联目录>',
  slotInUse: (slotId, status, taskId) => `- ${slotId}: ${status}，正被任务 ${taskId} 占用，已跳过`,
  dashDir: '非法 dir 参数（禁止以 - 开头）',
  badTarget: (value) => `非法 target: ${value}（可选 auto|app|web）`,
  badMode: (value) => `非法 mode: ${value}（可选 workspace|readonly_text|web_task）`,
  badWorkType: (value) => `非法 work-type: ${value}（可选 extract|implement|code|review）`,
  badFollowupWorkType: (value) => `非法 work-type: ${value}`,
  badPermissionCap: (value) => `非法 permission-cap: ${value}`,
  followupNeedsTaskId: 'followup 需要 --task-id',
  badTaskId: '非法 task-id 参数',
  waitingForApproval: (prompt) => `待审批: ${prompt}`,
  noActiveTasks: (appBusy, appTotal, webBusy, webTotal) =>
    `当前无活跃任务（App ${appBusy}/${appTotal}, Web ${webBusy}/${webTotal}）`,
  cancelNeedsTaskId: 'cancel 需要 --task-id',
  cancelledUnconfirmed: (taskId, error) => `任务 ${taskId} 已取消，但不确定 Gemini 是否已停下：${error}`,
  cancelledUnsent: (taskId, error) => `已中止任务 ${taskId}，这次没有发给 Gemini${error ? `。${error}` : ''}`,
  cancelled: (taskId) => `已中止任务 ${taskId}`,
  alreadyEnded: (taskId, status) => `任务 ${taskId} 早已结束，状态是 ${status}，这次没有取消任何东西`,
  badMaxAgeDays: (value) => `非法 max-age-days: ${value}（需为非负整数）`,
  badKeep: (value) => `非法 keep: ${value}（需为非负整数）`,
  pruned: (dryRun, result) =>
    `${dryRun ? '将清理（演练）' : '已清理'}：任务 ${result.prunedTasks} 条 · task-files ${result.prunedWebDirs} 个 · 项目 .gemini-bridge ${result.prunedAppDirs} 个 · 孤立网页目录 ${result.prunedOrphanWebDirs} 个 · 保留 ${result.keptTasks} 条`,
}

const CLI_EN: CliText = {
  usage: `Usage: orca-gemini-bridge <command> [options]

Commands:
  dispatch        Send a new task (routed to Gemini.app, a Web chat or a Web task)
    --brief <file> | --brief-text <text>
    --dir <absolute project path>
    --target <auto|app|web>
    --mode <workspace|readonly_text|web_task>
    --work-type <extract|implement|code|review>
    --model <auto|fast|thinking|pro>
    --effort <low|medium|high|xhigh>
    --permission-cap <ask|safe_auto|full_access>
    --allow-web-fallback
    --timeout-min <minutes, default 45>
    --wait-seconds <seconds, default 120>
    --background
    --json

  followup        Ask a follow-up (the Web starts a new chat and carries the last result over)
    --task-id <ID> (--text <text> | --brief <file>)
    [--work-type ...] [--model ...] [--effort ...] [--permission-cap ...] [--timeout-min 45] [--wait-seconds 120] [--background] [--json]

  status          Show tasks
    [--task-id <ID>] [--all] [--json]

  wait            Return when a task ends or needs you (never cancels it; Ctrl-C leaves it running)
    --task-id <ID> [--wait-seconds <seconds>] [--json] (without --wait-seconds, waits without a limit)
    Exit codes: 0 done · 1 failed or error · 2 bad parameters · 3 needs approval · 4 cancelled · 124 time ran out, still running

  cancel          Stop a task and free its slot
    --task-id <ID> [--json]

  prune           Remove old finished tasks, their task-files and project .gemini-bridge folders
    [--max-age-days <days, default 14>] [--keep <tasks, default 200>] [--dry-run] [--json]

  prepare-slots   Set up reusable Gemini.app slots (skips slots in use or waiting for you to release them)
    --dir <connected folder> [--count 5] [--json]

  slots           List or release slots
    [--release <slot_id>] [--json]

  doctor          Check the setup (the Web and Gemini.app separately; one of them is enough)
    [--target <web|app>] [--redact (safe to paste into an issue)] [--json]
  config          Show or change settings
    [--set-language <zh|en>] [--set-permission <level>] [--set-model <auto|fast|thinking|pro>] [--set-effort <low|medium|high|xhigh>]
    [--set-model-keywords <fast=...,pro=...>] [--set-app-slots <1-10>] [--set-web-slots <1-10>] [--set-approval-timeout <0-240>] [--json]

  setup-agent     Connect the MCP server and Skill to Claude Code, Codex and Antigravity (backs up first and restores everything on failure; cursor only prints a snippet)
    --agent <claude|codex|antigravity|all|cursor> [--dry-run] [--uninstall] [--json]

  --version, -v   Print the version
`,
  errorLine: (code, message) => `Error [${code}]: ${message}`,
  unknownCommand: (command) => `Unknown command: ${command}`,
  missingValue: (flag) => `--${flag} needs a value`,
  badModelFlag: (value) => `Invalid model: ${value} (use auto|fast|thinking|pro; helium|neon|carbon also work)`,
  badEffortFlag: (value) => `Invalid effort: ${value} (use low|medium|high|xhigh)`,
  badDoctorTarget: (value) => `Invalid target: ${value} (doctor takes web|app)`,
  redactTakesNoValue: '--redact takes no value',
  badLanguage: (value) => `Invalid language: ${value} (use zh|en)`,
  badPermission: (value) => `Invalid permission level: ${value} (use ask|safe_auto|full_access)`,
  badModel: (value) => `Invalid model: ${value} (use auto|fast|thinking|pro; helium|neon|carbon also work)`,
  badThinkingLevel: (value) => `Invalid thinking level: ${value} (use low|medium|high|xhigh)`,
  badApprovalTimeout: (value) => `Invalid approval-timeout: ${value} (use 0-240; 0 turns it off)`,
  configReport: (config) =>
    [
      `Language: ${config.language}`,
      `Default permission: ${config.defaultPermission}`,
      `Default model / thinking level: ${config.defaultModel} / ${config.defaultThinkingLevel}`,
      `Slots: App ${config.maxAppSlots} + Web ${config.maxWebSlots}`,
      `Approval timeout: ${config.approvalTimeoutMin > 0 ? `${config.approvalTimeoutMin} min` : 'off (keeps waiting)'}`,
    ].join('\n'),
  slotReleased: (slotId, status) => `Released slot ${slotId} -> ${status}`,
  prepareNeedsDir: 'prepare-slots requires --dir <connected folder>',
  slotInUse: (slotId, status, taskId) => `- ${slotId}: ${status}, skipped: in use by task ${taskId}`,
  dashDir: 'Invalid dir: it cannot start with -',
  badTarget: (value) => `Invalid target: ${value} (use auto|app|web)`,
  badMode: (value) => `Invalid mode: ${value} (use workspace|readonly_text|web_task)`,
  badWorkType: (value) => `Invalid work-type: ${value} (use extract|implement|code|review)`,
  badFollowupWorkType: (value) => `Invalid work-type: ${value}`,
  badPermissionCap: (value) => `Invalid permission-cap: ${value}`,
  followupNeedsTaskId: 'followup requires --task-id',
  badTaskId: 'Invalid task-id',
  waitingForApproval: (prompt) => `Waiting for approval: ${prompt}`,
  noActiveTasks: (appBusy, appTotal, webBusy, webTotal) =>
    `No active tasks (App ${appBusy}/${appTotal}, Web ${webBusy}/${webTotal})`,
  cancelNeedsTaskId: 'cancel requires --task-id',
  cancelledUnconfirmed: (taskId, error) => `Cancelled task ${taskId}, but Gemini may not have stopped: ${error}`,
  cancelledUnsent: (taskId, error) => `Cancelled task ${taskId}. Nothing reached Gemini${error ? `. ${error}` : ''}`,
  cancelled: (taskId) => `Cancelled task ${taskId}`,
  alreadyEnded: (taskId, status) => `Task ${taskId} had already ended with status ${status}, so nothing was cancelled`,
  badMaxAgeDays: (value) => `Invalid max-age-days: ${value} (use a whole number, 0 or more)`,
  badKeep: (value) => `Invalid keep: ${value} (use a whole number, 0 or more)`,
  pruned: (dryRun, result) =>
    `${dryRun ? 'Would remove (dry run)' : 'Removed'}: tasks ${result.prunedTasks} · task-files folders ${result.prunedWebDirs} · project .gemini-bridge folders ${result.prunedAppDirs} · orphaned Web folders ${result.prunedOrphanWebDirs} · tasks kept ${result.keptTasks}`,
}

const MCP_ZH: McpText = {
  dispatch: {
    description:
      '按三档分诊向后台 Gemini 网页版（对话/云端任务）或 Gemini.app（本地任务模式）派发子任务：1) 跨多文件重构/高 effort 排障/宿主机密钥或联网命令/15 秒小改动留给主力 Agent；2) 贴片段即可完成的评审/调研/报错初筛/算法推导/大纲起草优先传 target="web"（零本地风险、无审批）；未显式指定 mode 时，网页版 work_type="code"|"review" 默认走「任务」模式（web_task）以避免纯对话拒答，显式传 mode="readonly_text" 仍走普通对话；3) 必须读多文件或落盘改代码跑测试且范围明确的小任务传 target="app" 与已关联的 dir（完成后主力须审 git diff 复验）。支持 work_type 复用档位映射（extract=Fast+中，implement=Fast+高，code=Pro+极高，review=Pro+极高；兼容 legacy 别名 helium/carbon/neon；网页版 xhigh 映射最高档高）。默认短等 45s，未完平滑返回 running 与 task_id，待审批立即返回 needs_approval。',
    brief: '任务书正文内容',
    dir: '可选：目标项目绝对路径（读写任务必填；不传则自动路由网页版）',
    target: '可选：自动路由（auto，默认）、Gemini.app（app）或 Gemini 网页版（web）',
    mode: '可选：workspace（读写目录）、readonly_text（网页纯文本对话）或 web_task（网页版云端「任务」模式；网页版未传 mode 且 work_type 为 code/review 时默认自动选 web_task）。target="app" 只接受 workspace 或不传 mode，传另外两种返回 invalid_params',
    work_type:
      '可选：按任务类型自动选模型和思考等级（extract=Fast/中, implement=Fast/高, code=Pro/极高, review=Pro/极高；网页版 xhigh 映射高，且未传 mode 时 code/review 默认走 web_task）',
    model: '可选：显式指定模型（覆盖 work_type 与默认设置；helium/carbon/neon 作为 legacy 别名兼容）',
    effort: '可选：显式指定思考等级（xhigh 映射到网页版最高档 high）',
    permission_cap: '可选：本次任务权限上限，只能低于或等于用户设置，禁止提权',
    allow_web_fallback:
      '自动路由（target=auto）到 App 的目录任务遇槽位满载时是否溢出到网页版（网页版不接触本地文件）；target="app" 不溢出。只接受布尔值',
    timeout_min: '后台总超时（分钟），默认 45（等待审批不计入）',
    wait_seconds: '同步短等秒数（默认 45，上限 160；超时平滑转后台 running）',
    background: '设为 true 时立即异步返回 task_id',
  },
  followup: {
    description: '对已有任务继续追问（网页版自动新开干净会话并携带前序结论，避免 SPA 多轮流式卡死；App 模式在原槽位续跑）。',
    task_id: '原任务 ID',
    text: '追问内容',
    work_type: '可选：复用工作流档位',
    model: '可选：显式指定模型',
    effort: '可选：显式指定思考等级',
    permission_cap: '可选：权限上限（只允许降权）',
    timeout_min: '后台总超时（分钟），默认 45（等待审批不计入）',
    wait_seconds: '同步短等秒数（默认 45，上限 160）',
    background: '设为 true 时立即异步返回',
  },
  status: {
    description:
      '查询任务状态、槽位占用与最新 result.md；传入 task_id 时返回单任务详情与完整结果。要等一个任务做完，传 task_id 加 wait_seconds，不要反复查询。',
    task_id: '可选：指定任务 ID',
    all: '未传 task_id 时是否包含历史任务',
    wait_seconds: (maxSeconds) =>
      `可选，只能和 task_id 一起传：等到任务结束、需要审批或到时间再返回，返回内容与不传时相同；上限 ${maxSeconds} 秒，超过按上限算。到时间任务仍在继续，可再次调用。不传立即返回`,
  },
  cancel: {
    description: '中止指定任务并安全释放其槽位租约。',
    task_id: '要中止的任务 ID',
  },
  missingString: (key) => `缺少必填字符串参数: ${key}`,
  dirNotString: '参数 dir 必须是字符串',
  dashDir: CLI_ZH.dashDir,
  dirNotAbsolute: '参数 dir 必须是绝对路径或 ~/ 开头路径',
  modelNotString: '参数 model 必须是字符串',
  badModel: '参数 model 必须是 auto | fast | thinking | pro（兼容 helium | neon | carbon）',
  effortNotString: '参数 effort 必须是字符串',
  badEffort: '参数 effort 必须是 low | medium | high | xhigh',
  badWorkType: '参数 work_type 必须是 extract | implement | code | review',
  badTarget: '参数 target 必须是 auto | app | web',
  badMode: '参数 mode 必须是 workspace | readonly_text | web_task',
  badPermissionCap: '参数 permission_cap 必须是 ask | safe_auto | full_access',
  badAllowWebFallback: '参数 allow_web_fallback 必须是布尔值 true 或 false（不接受字符串或数字）',
  badWaitSeconds: '参数 wait_seconds 必须为正数',
  badTimeoutMin: '参数 timeout_min 必须为正数',
  badTaskId: '非法 task_id 参数',
  failed: (code, message) => (code ? `执行失败 [${code}]: ${message}` : `执行失败: ${message}`),
}

const MCP_EN: McpText = {
  dispatch: {
    description:
      'Send a sub-task to Gemini in the background: the Web (a chat, or its cloud Task mode) or Gemini.app (Task mode on local folders). How to choose: 1) Keep for yourself: refactors across many files, hard debugging, anything that needs secrets on this machine or commands that use the network, and edits that take seconds. 2) Reviews, research, error triage, algorithm work and outlines that need only pasted text: use target="web" (no local risk, no approvals). On the Web, work_type "code" or "review" without mode uses web_task, because a plain chat may refuse; mode="readonly_text" still gets a plain chat. 3) Small, well-scoped work that has to read several files, or edit code and run tests: use target="app" with a connected dir, then check the git diff yourself. work_type picks model and thinking level: extract = fast/medium, implement = fast/high, code and review = pro/xhigh. helium, neon and carbon are old model names that still work; on the Web, xhigh selects High. Waits 45 s by default, then returns running with a task_id; returns needs_approval at once.',
    brief: 'The brief: the full text of the task',
    dir: 'Optional: absolute path of the project (required to read or write files; without it the task goes to the Web)',
    target: 'Optional: auto (default) routes for you, app is Gemini.app, web is Gemini Web',
    mode: 'Optional: workspace (reads and writes the folder), readonly_text (plain Web chat) or web_task (the cloud Task mode of the Web; on the Web, work_type code or review picks it when mode is not given). target="app" takes workspace or no mode; the other two return invalid_params',
    work_type:
      'Optional: picks model and thinking level by kind of work (extract = fast/medium, implement = fast/high, code = pro/xhigh, review = pro/xhigh). On the Web, xhigh selects High, and code or review without mode uses web_task',
    model: 'Optional: the model (overrides work_type and the default; helium, neon and carbon are old names that still work)',
    effort: 'Optional: the thinking level (xhigh selects High on the Web)',
    permission_cap: "Optional: the highest permission level for this task. It can be the user's setting or lower, never higher",
    allow_web_fallback:
      'Whether an auto-routed (target=auto) folder task may use the Web when no App slot is free (the Web does not touch local files). target="app" never does. Takes a boolean only',
    timeout_min: 'Time limit of the background task in minutes, default 45 (time waiting for approval does not count)',
    wait_seconds: 'Seconds to wait before returning (default 45, at most 160). After that the task goes on as running',
    background: 'true: return the task_id at once',
  },
  followup: {
    description:
      'Ask a follow-up on a task. The Web starts a new chat and carries the last result over, which avoids stalls in long chats; Gemini.app goes on in the same slot.',
    task_id: 'ID of the original task',
    text: 'The follow-up',
    work_type: 'Optional: the same presets as dispatch',
    model: 'Optional: the model',
    effort: 'Optional: the thinking level',
    permission_cap: 'Optional: highest permission level (it can only lower it)',
    timeout_min: 'Time limit of the background task in minutes, default 45 (time waiting for approval does not count)',
    wait_seconds: 'Seconds to wait before returning (default 45, at most 160)',
    background: 'true: return at once',
  },
  status: {
    description:
      'Show task status, slot use and the latest result.md; with task_id, one task with its full result. To wait for a task, pass task_id with wait_seconds instead of asking repeatedly.',
    task_id: 'Optional: a task ID',
    all: 'Without task_id: include finished tasks',
    wait_seconds: (maxSeconds) =>
      `Optional, only with task_id: returns when the task ends, needs approval or time runs out, with the same reply. At most ${maxSeconds} s; a larger value counts as ${maxSeconds}. If the task is still running, call again. Without it, returns at once`,
  },
  cancel: {
    description: 'Stop a task and release its slot safely.',
    task_id: 'ID of the task to stop',
  },
  missingString: (key) => `Missing required string parameter: ${key}`,
  dirNotString: 'Parameter dir must be a string',
  dashDir: CLI_EN.dashDir,
  dirNotAbsolute: 'Parameter dir must be an absolute path or start with ~/',
  modelNotString: 'Parameter model must be a string',
  badModel: 'Parameter model must be auto | fast | thinking | pro (helium | neon | carbon also work)',
  effortNotString: 'Parameter effort must be a string',
  badEffort: 'Parameter effort must be low | medium | high | xhigh',
  badWorkType: 'Parameter work_type must be extract | implement | code | review',
  badTarget: 'Parameter target must be auto | app | web',
  badMode: 'Parameter mode must be workspace | readonly_text | web_task',
  badPermissionCap: 'Parameter permission_cap must be ask | safe_auto | full_access',
  badAllowWebFallback: 'Parameter allow_web_fallback must be the boolean true or false (not a string or number)',
  badWaitSeconds: 'Parameter wait_seconds must be a positive number',
  badTimeoutMin: 'Parameter timeout_min must be a positive number',
  badTaskId: 'Invalid task_id',
  failed: (code, message) => (code ? `Failed [${code}]: ${message}` : `Failed: ${message}`),
}

const CLI: Record<BridgeLanguage, CliText> = { zh: CLI_ZH, en: CLI_EN }
const MCP: Record<BridgeLanguage, McpText> = { zh: MCP_ZH, en: MCP_EN }

export function cliText(language: BridgeLanguage): CliText {
  return CLI[language]
}

export function mcpText(language: BridgeLanguage): McpText {
  return MCP[language]
}
