// Pure TypeScript i18n module — MUST NOT import any Node built-in modules
// because it is shared by the browser-like Orca panel sandbox and the Node CLI/worker.
import type { AttentionCode } from './attention.ts'
import type { TargetKind } from './types.ts'

export type BridgeLanguage = 'zh' | 'en'

export function isBridgeLanguage(value: unknown): value is BridgeLanguage {
  return value === 'zh' || value === 'en'
}

export function normalizeLanguage(
  value: unknown,
  fallback: BridgeLanguage = 'zh',
): BridgeLanguage {
  return isBridgeLanguage(value) ? value : fallback
}

export interface UiStrings {
  // Header & global
  defaultPermissionLabel: string
  permissionAsk: string
  permissionSafeAuto: string
  permissionFullAccess: string
  langToggleLabel: string
  langToggleTooltip: string
  refreshLabel: string
  refreshTooltip: string
  dismiss: string

  // Loading & init error
  loadStateErrorTitle: string
  retry: string
  loadingStateLabel: string
  loadingTasksLabel: string

  // Tabs
  tabsAriaLabel: string
  tabTasks: string
  tabSlots: string
  tabEnv: string

  // Approval banner
  approvalBannerTitle: (count: number) => string
  approvalBannerEntry: (title: string, prompt: string) => string
  approvalBannerFallback: string
  approvalBannerTimeoutHint: (min: number) => string
  approvalBannerNoTimeoutHint: string
  focusGeminiToApprove: string
  stopTask: string

  // Tasks section
  emptyTasksTitle: string
  emptyTasksDesc: string
  sectionNeedsApproval: (count: number) => string
  sectionActive: (count: number) => string
  sectionRecent: (visible: number, total: number) => string
  showMoreFinished: (count: number) => string
  collapseFinished: string

  // Status labels
  statusNeedsApproval: string
  statusRunning: string
  statusQueued: string
  statusDone: string
  statusCancelled: string
  statusFailed: string

  // Slot labels
  slotIdle: string
  slotBusy: string
  slotNeedsApproval: string
  slotError: string
  slotUninitialized: string
  slotAppTitle: (index: number) => string
  slotWebTitle: (index: number) => string
  slotsIntro: (total: number) => string
  slotsEmptyTitle: string
  slotsEmptyDesc: string
  slotsListLabel: string
  releaseSlot: string

  // Doctor status
  doctorOk: string
  doctorWarn: string
  doctorFail: string

  // Target labels
  targetWebTask: (idx?: string) => string
  targetWebChat: (idx?: string) => string
  targetAppSlot: (idx?: string) => string

  // Task card
  overflowedToWeb: string
  taskInfoLabel: string
  kvCarrier: string
  kvModelEffort: string
  actualLabel: string
  kvWorkType: string
  kvProject: string
  kvCaller: string
  externalCli: string
  kvResultFile: string
  cardApprovalTitle: string
  cardApprovalFallback: string
  autoStopLossLabel: string
  noStopLossHint: string
  runningSpinnerLabel: string
  stop: string
  execErrorTitle: string
  loadingFullResultLabel: string
  fullResultLoadErrorTitle: string
  windowPrefix: (start: string, end: string, total: string) => string
  loadedPrefix: (loaded: string, total: string) => string
  backToStart: string
  loadingShort: string
  loadNextWindowBtn: (loaded: string, total: string) => string
  loadMoreBtn: (loaded: string, total: string) => string
  noResultYet: string
  collapseResult: string
  viewLiveOutput: string
  loadFullResult: string
  jumpToSession: string
  openWorkspace: string
  jumpTerminalTooltip: string
  jumpBotTooltip: (repo: string) => string
  jumpWorkspaceTooltip: string
  openResult: string
  copyPath: string
  exportFullResult: string

  // Environment & resources tab
  resourcesHeading: string
  pruneHistory: string
  telemetryCardTitle: string
  telemetryDescWithMem: (rssMb: number, pct: number, disk: string) => string
  telemetryDescNoMem: (disk: string) => string
  telemetryKvLabel: string
  memMcpLabel: string
  memPollersLabel: string
  memDetail: (mb: number, unitText: string) => string
  procCount: (n: number) => string
  instanceCount: (n: number) => string
  storageTasksVal: (count: number, size: string) => string
  storageDirsVal: (count: number, size: string) => string
  storageProjectsLabel: string
  storageProjectsVal: (count: number, size: string) => string
  eventsRotationLabel: (pctText: string) => string
  retentionHint: string
  telemetryEmptyTitle: string
  telemetryEmptyDesc: string
  doctorHeading: string
  rerunDoctor: string
  copyInstallCommand: string
  doctorEmptyTitle: string
  doctorEmptyDesc: string
  safetyCardTitle: string
  safetyKvLabel: string
  kvDefaultPermission: string
  kvLanguage: string
  languageValueZh: string
  languageValueEn: string
  kvDefaultModel: string
  kvDefaultEffort: string
  kvModelMenuKeywords: string
  kvSlotLimits: string
  kvApprovalTimeout: string
  approvalTimeoutMinVal: (min: number) => string
  approvalTimeoutOff: string
  kvConnectedFolders: string
  safetyFooter: string

  // Action feedback
  refreshFailed: (err: string) => string
  permissionChangeFailed: (err: string) => string
  languageChangeFailed: (err: string) => string
  focusGeminiFailed: (err: string) => string
  focusCallerSuccessDefault: string
  focusCallerNotFoundDefault: string
  focusCallerFailed: (err: string) => string
  openResultSuccessDefault: string
  openResultFailed: (err: string) => string
  copyPathSuccess: (shortPath: string) => string
  copyPathFailed: (err: string) => string
  copyInstallSuccess: (command: string) => string
  copyInstallFailed: string
  pruneSuccess: (tasks: number, webDirs: number, appDirs: number, kept: number) => string
  pruneFailed: (err: string) => string
  cancelFailed: (err: string) => string
  releaseSlotFailed: (err: string) => string
  doctorFailed: (err: string) => string
  readResultFailed: (err: string) => string
  loadMoreFailed: (err: string) => string
  waitingFirstOutput: string
  emptyResultFallback: string
  exportReadFailed: (err: string) => string
  exportEmpty: string
  exportTooLarge: (maxMb: number) => string
  exportFailed: (err: string) => string
  unknownError: string
  maybeSentError: (cause: string) => string
  prepareSkippedHeld: (slotId: string) => string
  /** About the Git working tree while an App task ran. Others may have been writing in it too. */
  workspaceChanged: string
  workspaceUnchanged: string

  // `wait`, and `status` with wait_seconds
  waitNewRound: (resultPath: string) => string
  waitNeedsTaskId: string
  waitBadSeconds: (value: string) => string
  statusWaitNeedsTaskId: string
  // `message` of a task reply over MCP.
  mcpTaskRunning: string
  mcpTaskNeedsApproval: string
  // Orca refused and gave no reason.
  workerCannotOpenPanel: string
  workerCannotOpenBotChat: string

  // A missing ego-browser: doctor uses the first two, a task that cannot start it uses all three.
  egoBrowserNotFound: string
  installEgoLite: string
  egoBrowserMissing: string

  // What to do next about a task or an error, see attention.ts. Nothing may parse these or repeat them elsewhere.
  nextStepsLabel: string
  /** Opens the steps whenever it is certain that Gemini got nothing. */
  nothingSent: string
  /** Of a cancelled round that nobody has to do anything about. `hasText`: Gemini had written something by then. */
  stoppedInBrowser: (hasText: boolean) => string
  nextSteps: Record<AttentionCode, (about: { unsent: boolean } & StepsAbout) => string[]>

  // Worker status bar / notifications / messages
  statusBarApproval: (count: number) => string
  statusBarApprovalTooltip: (count: number) => string
  statusBarRunning: (count: number) => string
  statusBarIdle: string
  notifyApprovalTitle: (title: string) => string
  notifyApprovalFallback: string
  notifyApprovalWithTimeout: (prompt: string, min: number) => string
  notifyApprovalNoTimeout: (prompt: string) => string
  notifyDoneTitle: (title: string) => string
  notifyDoneBody: string
  notifyFailedTitle: (title: string) => string
  workerFallbackHistoryMsg: string
  workerFullExportTooLarge: string
  workerTaskNotFound: (id: string) => string
  workerNoCaller: string
  workerJumpedTerminal: string
  workerJumpedBot: (repo: string) => string
  workerOpenedWorkspace: string
  workerOpenedWorkspaceWithTitle: (title: string) => string
  workerOpenWorkspaceFailed: (err: string) => string
  workerCannotJump: string
  workerNoResultPath: (id: string) => string
  workerResultMissing: (path: string) => string
  workerResultMissingOrPruned: string
  workerOpenedInEditor: string
  workerOpenedInEditorAt: (relPath: string) => string
  workerRevealedInFolder: string
  workerOpenFailed: (err: string) => string
  workerCopyFailed: string
  workerSettingUpdateFailed: (err: string) => string
  workerOpenPanelFailed: (err: string) => string
  workerOpenPanelSummary: (appBusy: number, appTotal: number, webBusy: number, webTotal: number, pending: number) => string
  workerDoctorOk: string
  workerDoctorWarn: string
  workerFocusOk: string
  workerFocusFailed: (err: string) => string
}

export interface StepsAbout {
  /** The slot that stays in `error` until the user releases it. */
  heldSlot?: string | null
  /** Where the task was going, if that is known. */
  target?: TargetKind
  /** What ego lite calls the Space with the tab of a Web task. */
  space?: string | null
  /** Gemini was seen to stop, so there is nothing to look for. null as long as the bridge is still finding out. */
  stopped?: boolean | null
}

const releaseCommand = (slotId: string) => `\`orca-gemini-bridge slots --release ${slotId}\``

/**
 * A Web chat that is still being written can be seen only in the tab it was sent from: any other shows an empty one.
 * So that tab comes first. By now it may be closed, or show what was sent in it since.
 */
const WEB_ZH = {
  tab: (space?: string | null) => (space ? `ego lite 里名为「${space}」的 Space ` : 'ego lite 里桥接器自己的标签页'),
  // While only sub-agents are at work, the page has no Stop button, and looks as if Gemini had finished.
  stopIt: (space?: string | null) =>
    `到 ${WEB_ZH.tab(space)}看这条对话：有「停止」就点；没有，就等 Gemini 自己写完（子智能体还在跑时没有这个按钮）。标签页关了或换成了别的对话，就等它写完再到 Gemini 里看，写完自然就停了。`,
  readIt: (space?: string | null) =>
    `到 ${WEB_ZH.tab(space)}看这条对话，结果以那边为准。标签页关了或换成了别的对话，就等它写完再到 Gemini 里看。`,
}
const WEB_EN = {
  tab: (space?: string | null) => (space ? `the Space "${space}" in ego lite` : "the bridge's own tab in ego lite"),
  stopIt: (space?: string | null) =>
    `Look at this conversation in ${WEB_EN.tab(space)}: press Stop if there is such a button, or else wait until Gemini has finished (there is none while sub-agents are at work). If the tab is closed or shows another one, wait until Gemini has finished before you look in Gemini: by then it has stopped.`,
  readIt: (space?: string | null) =>
    `Look at this conversation in ${WEB_EN.tab(space)}: what it shows there is the result. If the tab is closed or shows another one, wait until Gemini has finished before you look in Gemini.`,
}

const EGO_ZH = { notFound: '未找到 ego-browser', install: '安装并启动 ego lite 浏览器后，登录 https://gemini.google.com/app。' }
const EGO_EN = {
  notFound: 'ego-browser was not found',
  install: 'Install and launch ego lite browser, then sign in to https://gemini.google.com/app.',
}

const ZH_STRINGS: UiStrings = {
  defaultPermissionLabel: '默认权限档位',
  permissionAsk: '请求批准',
  permissionSafeAuto: '替我批准',
  permissionFullAccess: '完全访问',
  langToggleLabel: 'EN',
  langToggleTooltip: 'Switch control panel to English',
  refreshLabel: '刷新状态',
  refreshTooltip: '刷新任务与槽位状态',
  dismiss: '关闭',

  loadStateErrorTitle: '无法读取 Gemini Bridge 状态',
  retry: '重试',
  loadingStateLabel: '正在读取 Gemini Bridge 状态',
  loadingTasksLabel: '正在加载任务列表',

  tabsAriaLabel: 'Gemini Bridge 视图',
  tabTasks: '任务',
  tabSlots: '槽位',
  tabEnv: '环境与资源',

  approvalBannerTitle: (n) => `有 ${n} 个任务等待你在 Gemini 中确认`,
  approvalBannerEntry: (title, prompt) => `「${title}」· ${prompt}`,
  approvalBannerFallback: '请确认操作',
  approvalBannerTimeoutHint: (min) => `超过 ${min} 分钟未处理将自动中止并返回已有进度。`,
  approvalBannerNoTimeoutHint: '已关闭审批自动止损，任务将持续保留进度等你确认或手动停止。',
  focusGeminiToApprove: '切去 Gemini 审批',
  stopTask: '停止任务',

  emptyTasksTitle: '暂无 Gemini 任务',
  emptyTasksDesc: '在 AGY、Codex 或 Claude 中通过 gemini-bridge MCP 派发，例如：「让 Gemini 调研缓存方案对比」或「给 parser.ts 补单元测试」。',
  sectionNeedsApproval: (n) => `待审批 (${n})`,
  sectionActive: (n) => `进行中 (${n})`,
  sectionRecent: (visible, total) => (total > visible ? `最近完成 (${visible}/${total})` : `最近完成 (${total})`),
  showMoreFinished: (n) => `展开其余 ${n} 条`,
  collapseFinished: '收起至最近 12 条',

  statusNeedsApproval: '待审批',
  statusRunning: '进行中',
  statusQueued: '排队中',
  statusDone: '已完成',
  statusCancelled: '已停止',
  statusFailed: '失败',

  slotIdle: '空闲',
  slotBusy: '忙碌',
  slotNeedsApproval: '待审批',
  slotError: '异常',
  slotUninitialized: '待初始化',
  slotAppTitle: (i) => `App 槽位 #${i}`,
  slotWebTitle: (i) => `网页版槽位 #${i}`,
  slotsIntro: (total) => `支持 App 与网页版各 1–10 槽（当前合计 ${total} 槽），可在 Orca Settings 调整。`,
  slotsEmptyTitle: '尚无槽位记录',
  slotsEmptyDesc: '点击右上角刷新按钮同步槽位状态。',
  slotsListLabel: '槽位列表',
  releaseSlot: '释放槽位',

  doctorOk: '正常',
  doctorWarn: '待完善',
  doctorFail: '缺失',

  targetWebTask: (idx) => (idx ? `网页任务 #${idx}` : '网页任务'),
  targetWebChat: (idx) => (idx ? `网页版 #${idx}` : '网页版'),
  targetAppSlot: (idx) => (idx ? `App 槽#${idx}` : 'App'),

  overflowedToWeb: '已溢出网页版',
  taskInfoLabel: '任务信息',
  kvCarrier: '载体',
  kvModelEffort: '模型 / 思考',
  actualLabel: '实际',
  kvWorkType: '任务档位',
  kvProject: '项目',
  kvCaller: '发起会话',
  externalCli: '外部 CLI',
  kvResultFile: '结果文件',
  cardApprovalTitle: '等待你在 Gemini 中确认',
  cardApprovalFallback: 'Gemini.app 正在等待操作许可',
  autoStopLossLabel: '自动止损时间：',
  noStopLossHint: '已关闭审批自动止损（持续等待人工确认或手动停止）',
  runningSpinnerLabel: '正在执行',
  stop: '停止',
  execErrorTitle: '执行异常',
  loadingFullResultLabel: '正在加载完整结果',
  fullResultLoadErrorTitle: '完整结果加载失败',
  windowPrefix: (start, end, total) => `当前窗口：${start}–${end} / ${total}`,
  loadedPrefix: (loaded, total) => `已流式加载 ${loaded} / ${total}`,
  backToStart: '回到开头',
  loadingShort: '加载中…',
  loadNextWindowBtn: (loaded, total) => `加载下一段（释放前段 · ${loaded} / ${total}）`,
  loadMoreBtn: (loaded, total) => `继续流式加载（已读 ${loaded} / ${total}）`,
  noResultYet: '尚无 result.md 内容输出。',
  collapseResult: '收起结果',
  viewLiveOutput: '实时查看输出',
  loadFullResult: '加载完整结果',
  jumpToSession: '跳回主会话',
  openWorkspace: '打开所在工作区',
  jumpTerminalTooltip: '聚焦发起任务的终端面板',
  jumpBotTooltip: (repo) => `直接切回 ${repo} 的对应支线会话`,
  jumpWorkspaceTooltip: '当前发起方为普通聊天会话，将打开其所在工作区',
  openResult: '打开结果',
  copyPath: '复制路径',
  exportFullResult: '导出完整结果',

  resourcesHeading: '资源与存储监控',
  pruneHistory: '清理过期历史',
  telemetryCardTitle: '本机会话内存与磁盘占用',
  telemetryDescWithMem: (rssMb, pct, disk) => `总内存 RSS ${rssMb} MB（占系统 ${pct}%）· 总磁盘 ${disk}`,
  telemetryDescNoMem: (disk) => `总磁盘 ${disk}（当前环境未采集进程 RSS）`,
  telemetryKvLabel: '内存与存储明细',
  memMcpLabel: 'MCP 常驻',
  memPollersLabel: '后台轮询',
  memDetail: (mb, unitText) => `${mb} MB（${unitText}）`,
  procCount: (n) => `${n} 进程`,
  instanceCount: (n) => `${n} 实例`,
  storageTasksVal: (count, size) => `${count} 条 · ${size}`,
  storageDirsVal: (count, size) => `${count} 目录 · ${size}`,
  storageProjectsLabel: '项目 .gemini-bridge/',
  storageProjectsVal: (count, size) => `${count} 项目 · ${size}`,
  eventsRotationLabel: (pctText) => `events.jsonl 轮转水位（${pctText}）`,
  retentionHint: '默认保留最近 14 天且最多 200 条终态任务；events.jsonl 满 5 MB 自动轮转。',
  telemetryEmptyTitle: '暂无资源采样',
  telemetryEmptyDesc: '点击右上角刷新按钮采样进程内存与磁盘占用。',
  doctorHeading: '环境自检',
  rerunDoctor: '重新检查',
  copyInstallCommand: '复制安装命令',
  doctorEmptyTitle: '尚未运行体检',
  doctorEmptyDesc: '点击「重新检查」核实 Gemini.app 关联目录、后台驱动权限与槽位状态。',
  safetyCardTitle: '安全策略与默认档位',
  safetyKvLabel: '当前策略',
  kvDefaultPermission: '默认权限',
  kvLanguage: '界面语言',
  languageValueZh: '简体中文',
  languageValueEn: 'English',
  kvDefaultModel: '默认模型',
  kvDefaultEffort: '默认思考',
  kvModelMenuKeywords: '菜单关键词',
  kvSlotLimits: '并发槽位',
  kvApprovalTimeout: '审批止损',
  approvalTimeoutMinVal: (min) => `${min} 分钟`,
  approvalTimeoutOff: '已关闭（持续等待）',
  kvConnectedFolders: '已关联目录',
  safetyFooter:
    '打开 Orca 设置 → 插件 → Gemini Bridge 可调整模型档位、权限与并发上限。默认权限为请求批准（ask），自动放行（safe_auto / full_access）需手动开启；主控 Agent 只能降权，不能越权提权。',

  refreshFailed: (err) => `刷新失败：${err}`,
  permissionChangeFailed: (err) => `切换权限失败：${err}`,
  languageChangeFailed: (err) => `切换语言失败：${err}`,
  focusGeminiFailed: (err) => `未能切到 Gemini.app：${err}`,
  focusCallerSuccessDefault: '已跳回发起任务的主会话',
  focusCallerNotFoundDefault: '未找到可跳转的主会话',
  focusCallerFailed: (err) => `跳回主会话失败：${err}`,
  openResultSuccessDefault: '已打开结果文件',
  openResultFailed: (err) => `打开结果文件失败：${err}`,
  copyPathSuccess: (p) => `已复制结果路径：${p}`,
  copyPathFailed: (err) => `复制路径失败：${err}`,
  copyInstallSuccess: (command) => `已复制：${command}。请在终端里执行，装好后点「重新检查」。`,
  copyInstallFailed: '复制失败，请照着自检里的安装命令在终端里手动输入。',
  pruneSuccess: (tasks, webDirs, appDirs, kept) =>
    `已清理过期历史：任务 ${tasks} 条、task-files ${webDirs} 个、项目目录 ${appDirs} 个（保留 ${kept} 条）`,
  pruneFailed: (err) => `清理失败：${err}`,
  cancelFailed: (err) => `停止失败：${err}`,
  releaseSlotFailed: (err) => `释放槽位失败：${err}`,
  doctorFailed: (err) => `体检失败：${err}`,
  readResultFailed: (err) => `读取结果失败：${err}`,
  loadMoreFailed: (err) => `继续加载失败：${err}`,
  waitingFirstOutput: '正在等待首段输出写入 result.md，写入后将自动实时展示…',
  emptyResultFallback: 'result.md 尚未生成或为空',
  exportReadFailed: (err) => `导出前读取失败：${err}`,
  exportEmpty: '当前任务暂无可导出的 result.md 内容',
  exportTooLarge: (maxMb) => `结果文件超过 ${maxMb} MB 导出上限，请点击「打开结果」或「复制路径」直接查看源文件`,
  exportFailed: (err) => `导出失败：${err}`,
  unknownError: '未知错误',
  maybeSentError: (cause) => `可能已经发出，请先到 Gemini 里看一眼，不要直接重派。原因：${cause}`,
  prepareSkippedHeld: (slotId) =>
    `${slotId}: error，已跳过：不确定 Gemini 是否还在这条对话里运行。请先到 Gemini 里看一眼，确认停下后运行 orca-gemini-bridge slots --release ${slotId}`,
  workspaceChanged: '任务期间，这个目录的 Git 工作区有改动。',
  workspaceUnchanged: '任务期间，这个目录的 Git 工作区没有改动。',
  waitNewRound: (resultPath) =>
    `这个任务已开始新一轮追问，原来等的那一轮不再跟踪；要跟踪新一轮请重新等待。原来那一轮的结果文件：${resultPath}`,
  waitNeedsTaskId: 'wait 需要 --task-id',
  waitBadSeconds: (value) => `非法 wait-seconds: ${value}（需为正数；不传则一直等）`,
  statusWaitNeedsTaskId: '参数 wait_seconds 需要同时传 task_id',
  mcpTaskRunning: '任务正在后台执行，请勿重派；稍后调用 status(task_id=...) 获取结果。',
  mcpTaskNeedsApproval: '任务在 Gemini.app 中等待人工审批，请在 Orca 侧边栏点击「切去 Gemini 审批」处理。',
  workerCannotOpenPanel: '无法打开面板',
  workerCannotOpenBotChat: '无法打开 Bot 会话',
  egoBrowserNotFound: EGO_ZH.notFound,
  installEgoLite: EGO_ZH.install,
  egoBrowserMissing: `${EGO_ZH.notFound}。${EGO_ZH.install}再运行 orca-gemini-bridge doctor 查看详情。`,

  nextStepsLabel: '下一步：',
  nothingSent: '这次没有发给 Gemini。',
  stoppedInBrowser: (hasText) =>
    hasText
      ? '这一轮在浏览器里被停掉了。result.md 里是停下前写的部分，不完整。'
      : '这一轮在浏览器里被停掉了，那时 Gemini 还没有写出内容。',
  nextSteps: {
    approval_needed: () => ['到 Gemini.app 里允许或拒绝，任务会自己接着跑。', '不想继续，就取消这个任务。'],
    no_ego_browser: () => ['装好并打开 ego lite 浏览器，在里面登录 https://gemini.google.com/app ，再发一次。'],
    needs_login: ({ unsent }) =>
      unsent
        ? ['在 ego lite 里登录 https://gemini.google.com/app ，再发一次。']
        : [
            '在 ego lite 里登录 https://gemini.google.com/app 。',
            '看里面有没有这条任务：有，就在那边看结果；没有，再发一次。',
          ],
    not_sent: ({ target }) =>
      target === 'web'
        ? [
            '到 ego lite 里看一下 Gemini 页面：有弹窗就关掉，没加载完就等一下，再发一次。',
            '还不行就运行 `orca-gemini-bridge doctor --target web`。',
          ]
        : [
            '错误里写了怎么做的，先照着做；没写的，确认 Gemini.app 已打开并登录。然后再发一次。',
            '还不行就运行 `orca-gemini-bridge doctor --target app`。',
          ],
    maybe_sent: ({ heldSlot, target, space }) => [
      target === 'web'
        ? `先到 ${WEB_ZH.tab(space)}看这条任务发出去没有，不要直接重发。`
        : '先到 Gemini 里看有没有这条任务，不要直接重发。',
      target === 'app'
        ? '有，就在那边看结果；没有，再发一次。'
        : '有，就在那边看结果；没有，过几分钟再到 Gemini 里找一次，还是没有才再发。网页版还没写完的对话，在别的标签页里可能看不到。',
      ...(heldSlot ? [`看完运行 ${releaseCommand(heldSlot)}，这个槽位才能再用。`] : []),
    ],
    timed_out: ({ stopped, heldSlot, target, space }) =>
      stopped === null
        ? ['还在确认 Gemini 有没有停下，过一会儿再查一次状态。']
        : [
            ...(stopped
              ? []
              : [target === 'web' ? WEB_ZH.stopIt(space) : '到 Gemini 里看那条对话停了没有，没停就手动停。']),
            ...(heldSlot ? [`然后运行 ${releaseCommand(heldSlot)}，这个槽位才能再用。`] : []),
            '已有的内容在 result.md。要接着做就追问这个任务，不要重新派发。',
          ],
    tracking_lost: ({ heldSlot, target, space }) => [
      'Gemini 可能还在做。',
      target === 'web' ? WEB_ZH.readIt(space) : '到 Gemini 里看这条对话，结果以那边为准。',
      ...(heldSlot ? [`确认停下后运行 ${releaseCommand(heldSlot)}，这个槽位才能再用。`] : []),
    ],
    stop_unconfirmed: ({ heldSlot, target, space }) => [
      target === 'web' ? WEB_ZH.stopIt(space) : '到 Gemini 里看它停了没有，没停就手动停。',
      ...(heldSlot ? [`然后运行 ${releaseCommand(heldSlot)}，这个槽位才能再用。`] : []),
    ],
    no_reply: () => [
      '可以到 Gemini 里看原来那条对话，或者重新派发。',
      'result.md 里就算有字，也只是 Gemini 放弃前写的，不完整，不要当结果用。',
    ],
    busy: ({ heldSlot, target, space }) =>
      heldSlot
        ? [
            target === 'web' ? WEB_ZH.stopIt(space) : '到 Gemini 里看那条对话停了没有，没停就手动停。',
            `然后运行 ${releaseCommand(heldSlot)}，再追问。`,
          ]
        : [
            '等前面的任务结束，再发一次。',
            '显示 `error` 的槽位不会自己空出来：先到 Gemini 里看过，再手动释放。',
          ],
    rejected: () => ['按错误说明改好，再发一次。'],
  },

  statusBarApproval: (n) => `Gemini 待审批 (${n})`,
  statusBarApprovalTooltip: (n) => `有 ${n} 个任务等待在 Gemini 中确认，点击打开任务面板`,
  statusBarRunning: (n) => `Gemini 运行中 (${n})`,
  statusBarIdle: 'Gemini 空闲',
  notifyApprovalTitle: (title) => `Gemini 任务等待审批：${title}`,
  notifyApprovalFallback: '请切到 Gemini.app 确认操作',
  notifyApprovalWithTimeout: (prompt, min) => `${prompt}（超过 ${min} 分钟将自动中止）`,
  notifyApprovalNoTimeout: (prompt) => `${prompt}（已关闭自动止损，将保留进度等待确认）`,
  notifyDoneTitle: (title) => `Gemini 任务完成：${title}`,
  notifyDoneBody: '在 Gemini Bridge 面板查看结果。',
  notifyFailedTitle: (title) => `Gemini 任务失败：${title}`,
  workerFallbackHistoryMsg: '当前轮尚未写入 result.md，已展示最近一轮历史结果',
  workerFullExportTooLarge: '结果文件超过 512 KB 单次直读上限，请使用分片流式读取或直接打开源文件',
  workerTaskNotFound: (id) => `未找到任务：${id}`,
  workerNoCaller: '该任务未记录主会话信息（可能是旧任务或外部 CLI 发起）',
  workerJumpedTerminal: '已切回发起任务的终端面板',
  workerJumpedBot: (repo) => `已跳回 ${repo} 对应会话`,
  workerOpenedWorkspace: '已打开主会话所在工作区',
  workerOpenedWorkspaceWithTitle: (title) => `已打开主会话所在工作区（会话：${title}）`,
  workerOpenWorkspaceFailed: (err) => `打开工作区失败：${err}`,
  workerCannotJump: '未找到可跳转的 Orca 终端或工作区（可能是外部终端会话）',
  workerNoResultPath: (id) => `未找到任务或结果路径：${id}`,
  workerResultMissing: (p) => `结果文件尚未生成：${p}`,
  workerResultMissingOrPruned: 'result.md 尚未生成或已被清理',
  workerOpenedInEditor: '已在编辑器中打开结果文件',
  workerOpenedInEditorAt: (relPath) => `已在 Orca 编辑器打开 ${relPath}`,
  workerRevealedInFolder: '已在系统文件管理器中定位结果文件',
  workerOpenFailed: (err) => `打开结果文件失败：${err}`,
  workerCopyFailed: '复制失败，请手动选中结果路径',
  workerSettingUpdateFailed: (err) => `更新 Orca 设置失败：${err}`,
  workerOpenPanelFailed: (err) => `未能打开「Gemini Bridge」面板：${err}（请确认已打开任意工作区）`,
  workerOpenPanelSummary: (ab, at, wb, wt, p) =>
    `Gemini Bridge：App ${ab}/${at} · Web ${wb}/${wt} · 待审批 ${p}`,
  workerDoctorOk: '环境自检：网页版或 Gemini.app 至少一个可用（未检查网页登录），各项详情见侧边栏',
  workerDoctorWarn: '环境自检：网页版和 Gemini.app 都不可用，请在侧边栏查看原因',
  workerFocusOk: '已切到 Gemini.app',
  workerFocusFailed: (err) => `切换失败：${err}`,
}

const EN_STRINGS: UiStrings = {
  defaultPermissionLabel: 'Default permission',
  permissionAsk: 'Ask',
  permissionSafeAuto: 'Safe Auto',
  permissionFullAccess: 'Full Access',
  langToggleLabel: '中文',
  langToggleTooltip: '切换控制面板为简体中文',
  refreshLabel: 'Refresh',
  refreshTooltip: 'Refresh tasks and slot status',
  dismiss: 'Dismiss',

  loadStateErrorTitle: 'Failed to load Gemini Bridge state',
  retry: 'Retry',
  loadingStateLabel: 'Loading Gemini Bridge state',
  loadingTasksLabel: 'Loading tasks',

  tabsAriaLabel: 'Gemini Bridge Views',
  tabTasks: 'Tasks',
  tabSlots: 'Slots',
  tabEnv: 'Environment',

  approvalBannerTitle: (n) =>
    n === 1
      ? '1 task waiting for your confirmation in Gemini'
      : `${n} tasks waiting for your confirmation in Gemini`,
  approvalBannerEntry: (title, prompt) => `"${title}" · ${prompt}`,
  approvalBannerFallback: 'Please confirm this action',
  approvalBannerTimeoutHint: (min) =>
    `Auto-stops after ${min} min without approval and returns partial progress.`,
  approvalBannerNoTimeoutHint:
    'Approval timeout is disabled; progress is kept until you confirm or stop the task.',
  focusGeminiToApprove: 'Open Gemini to Approve',
  stopTask: 'Stop Task',

  emptyTasksTitle: 'No Gemini tasks yet',
  emptyTasksDesc:
    'Dispatch via gemini-bridge MCP from AGY, Codex, or Claude (e.g. "Ask Gemini to compare caching options" or "Add unit tests for parser.ts").',
  sectionNeedsApproval: (n) => `Needs Approval (${n})`,
  sectionActive: (n) => `Active (${n})`,
  sectionRecent: (visible, total) => (total > visible ? `Recent (${visible}/${total})` : `Recent (${total})`),
  showMoreFinished: (n) => `Show ${n} more`,
  collapseFinished: 'Show recent 12',

  statusNeedsApproval: 'Needs Approval',
  statusRunning: 'Running',
  statusQueued: 'Queued',
  statusDone: 'Done',
  statusCancelled: 'Stopped',
  statusFailed: 'Failed',

  slotIdle: 'Idle',
  slotBusy: 'Busy',
  slotNeedsApproval: 'Needs Approval',
  slotError: 'Error',
  slotUninitialized: 'Uninitialized',
  slotAppTitle: (i) => `App Slot #${i}`,
  slotWebTitle: (i) => `Web Slot #${i}`,
  slotsIntro: (total) =>
    `Supports 1–10 slots each for App and Web (${total} total). Adjust in Orca Settings.`,
  slotsEmptyTitle: 'No slots found',
  slotsEmptyDesc: 'Click Refresh in the top-right corner to sync slot status.',
  slotsListLabel: 'Slot list',
  releaseSlot: 'Release Slot',

  doctorOk: 'OK',
  doctorWarn: 'Warn',
  doctorFail: 'Missing',

  targetWebTask: (idx) => (idx ? `Web Task #${idx}` : 'Web Task'),
  targetWebChat: (idx) => (idx ? `Web #${idx}` : 'Web'),
  targetAppSlot: (idx) => (idx ? `App Slot #${idx}` : 'App'),

  overflowedToWeb: 'Overflowed to Web',
  taskInfoLabel: 'Task details',
  kvCarrier: 'Carrier',
  kvModelEffort: 'Model / Effort',
  actualLabel: 'actual',
  kvWorkType: 'Work Type',
  kvProject: 'Project',
  kvCaller: 'Caller',
  externalCli: 'External CLI',
  kvResultFile: 'Result File',
  cardApprovalTitle: 'Waiting for your confirmation in Gemini',
  cardApprovalFallback: 'Gemini.app is waiting for action approval',
  autoStopLossLabel: 'Auto-stop at: ',
  noStopLossHint: 'Approval timeout disabled (waiting for manual confirmation or stop)',
  runningSpinnerLabel: 'Running',
  stop: 'Stop',
  execErrorTitle: 'Execution Error',
  loadingFullResultLabel: 'Loading full result',
  fullResultLoadErrorTitle: 'Failed to load full result',
  windowPrefix: (start, end, total) => `Window: ${start}–${end} / ${total}`,
  loadedPrefix: (loaded, total) => `Loaded ${loaded} / ${total}`,
  backToStart: 'Back to Start',
  loadingShort: 'Loading…',
  loadNextWindowBtn: (loaded, total) => `Load next window (drop earlier · ${loaded} / ${total})`,
  loadMoreBtn: (loaded, total) => `Load more (${loaded} / ${total})`,
  noResultYet: 'No result.md output yet.',
  collapseResult: 'Collapse',
  viewLiveOutput: 'View Live Output',
  loadFullResult: 'Load Full Result',
  jumpToSession: 'Jump to Session',
  openWorkspace: 'Open Workspace',
  jumpTerminalTooltip: 'Focus the terminal pane that dispatched this task',
  jumpBotTooltip: (repo) => `Jump back to the ${repo} branch chat`,
  jumpWorkspaceTooltip: 'Caller is a regular chat session; opens its workspace',
  openResult: 'Open Result',
  copyPath: 'Copy Path',
  exportFullResult: 'Export Result',

  resourcesHeading: 'Resources & Storage',
  pruneHistory: 'Prune History',
  telemetryCardTitle: 'Local Session Memory & Disk',
  telemetryDescWithMem: (rssMb, pct, disk) =>
    `Total RSS ${rssMb} MB (${pct}% of RAM) · Disk ${disk}`,
  telemetryDescNoMem: (disk) => `Disk ${disk} (process RSS unavailable on this platform)`,
  telemetryKvLabel: 'Memory and storage breakdown',
  memMcpLabel: 'MCP Servers',
  memPollersLabel: 'Background Pollers',
  memDetail: (mb, unitText) => `${mb} MB (${unitText})`,
  procCount: (n) => `${n} proc`,
  instanceCount: (n) => `${n} inst`,
  storageTasksVal: (count, size) => `${count} items · ${size}`,
  storageDirsVal: (count, size) => `${count} dirs · ${size}`,
  storageProjectsLabel: 'Project .gemini-bridge/',
  storageProjectsVal: (count, size) => `${count} projects · ${size}`,
  eventsRotationLabel: (pctText) => `events.jsonl rotation (${pctText})`,
  retentionHint: 'Keeps last 14 days and up to 200 finished tasks; events.jsonl rotates at 5 MB.',
  telemetryEmptyTitle: 'No resource sample yet',
  telemetryEmptyDesc: 'Click Refresh to sample process memory and disk usage.',
  doctorHeading: 'Environment Check',
  rerunDoctor: 'Re-run Check',
  copyInstallCommand: 'Copy Install Command',
  doctorEmptyTitle: 'Not checked yet',
  doctorEmptyDesc: 'Click "Re-run Check" to verify Gemini.app folders, driver access, and slots.',
  safetyCardTitle: 'Safety Policy & Defaults',
  safetyKvLabel: 'Current policy',
  kvDefaultPermission: 'Default Permission',
  kvLanguage: 'Language',
  languageValueZh: '简体中文',
  languageValueEn: 'English',
  kvDefaultModel: 'Default Model',
  kvDefaultEffort: 'Default Effort',
  kvModelMenuKeywords: 'Menu Keywords',
  kvSlotLimits: 'Slot Limits',
  kvApprovalTimeout: 'Approval Timeout',
  approvalTimeoutMinVal: (min) => `${min} min`,
  approvalTimeoutOff: 'Disabled (wait indefinitely)',
  kvConnectedFolders: 'Connected Folders',
  safetyFooter:
    'Open Orca Settings → Plugins → Gemini Bridge to adjust model, permissions, and slot limits. Default permission is Ask; auto-approval (safe_auto / full_access) is opt-in. Calling agents can only downgrade permissions, never elevate.',

  refreshFailed: (err) => `Refresh failed: ${err}`,
  permissionChangeFailed: (err) => `Failed to change permission: ${err}`,
  languageChangeFailed: (err) => `Failed to change language: ${err}`,
  focusGeminiFailed: (err) => `Failed to focus Gemini.app: ${err}`,
  focusCallerSuccessDefault: 'Focused caller session',
  focusCallerNotFoundDefault: 'No caller session found to focus',
  focusCallerFailed: (err) => `Failed to focus caller: ${err}`,
  openResultSuccessDefault: 'Opened result file',
  openResultFailed: (err) => `Failed to open result file: ${err}`,
  copyPathSuccess: (p) => `Copied path: ${p}`,
  copyPathFailed: (err) => `Failed to copy path: ${err}`,
  copyInstallSuccess: (command) => `Copied: ${command}. Run it in a terminal, then click "Re-run Check".`,
  copyInstallFailed: 'Copy failed; type the install command shown in the check into a terminal.',
  pruneSuccess: (tasks, webDirs, appDirs, kept) =>
    `Pruned history: ${tasks} tasks, ${webDirs} task-files dirs, ${appDirs} project dirs (${kept} kept)`,
  pruneFailed: (err) => `Prune failed: ${err}`,
  cancelFailed: (err) => `Stop failed: ${err}`,
  releaseSlotFailed: (err) => `Failed to release slot: ${err}`,
  doctorFailed: (err) => `Check failed: ${err}`,
  readResultFailed: (err) => `Failed to read result: ${err}`,
  loadMoreFailed: (err) => `Failed to load more: ${err}`,
  waitingFirstOutput: 'Waiting for first output in result.md…',
  emptyResultFallback: 'result.md has not been generated yet or is empty',
  exportReadFailed: (err) => `Export read failed: ${err}`,
  exportEmpty: 'No result.md content available to export',
  exportTooLarge: (maxMb) =>
    `Result exceeds the ${maxMb} MB export limit. Use "Open Result" or "Copy Path" to inspect the file directly.`,
  exportFailed: (err) => `Export failed: ${err}`,
  unknownError: 'Unknown error',
  maybeSentError: (cause) =>
    `This may already have been sent. Check Gemini first, and do not send it again right away. Cause: ${cause}`,
  prepareSkippedHeld: (slotId) =>
    `${slotId}: error, skipped: Gemini may still be running in this conversation. Check Gemini first. Once it has stopped, run orca-gemini-bridge slots --release ${slotId}`,
  workspaceChanged: 'The Git working tree changed while this task ran.',
  workspaceUnchanged: 'The Git working tree did not change while this task ran.',
  waitNewRound: (resultPath) =>
    `A new follow-up round of this task has started, so the round you were waiting for is no longer followed; wait again to follow the new one. Result file of the earlier round: ${resultPath}`,
  waitNeedsTaskId: 'wait requires --task-id',
  waitBadSeconds: (value) => `Invalid wait-seconds: ${value} (must be a positive number; omit it to wait without a limit)`,
  statusWaitNeedsTaskId: 'wait_seconds requires task_id',
  mcpTaskRunning: 'The task is running in the background. Do not send it again; call status(task_id=...) later for the result.',
  mcpTaskNeedsApproval: 'The task is waiting for approval in Gemini.app. Click Open Gemini to Approve in the Orca sidebar.',
  workerCannotOpenPanel: 'Could not open the panel',
  workerCannotOpenBotChat: 'Could not open the bot chat',
  egoBrowserNotFound: EGO_EN.notFound,
  installEgoLite: EGO_EN.install,
  egoBrowserMissing: `${EGO_EN.notFound}. ${EGO_EN.install} Run orca-gemini-bridge doctor for details.`,

  nextStepsLabel: 'Next:',
  nothingSent: 'Nothing reached Gemini this time.',
  stoppedInBrowser: (hasText) =>
    hasText
      ? 'This round was stopped in the browser. What Gemini had written by then is in result.md, and is incomplete.'
      : 'This round was stopped in the browser before Gemini had written anything.',
  nextSteps: {
    approval_needed: () => [
      'Allow or deny it in Gemini.app. The task then goes on by itself.',
      'To stop here, cancel the task.',
    ],
    no_ego_browser: () => [
      'Install and open ego lite browser, sign in to https://gemini.google.com/app there, then send it again.',
    ],
    needs_login: ({ unsent }) =>
      unsent
        ? ['Sign in to https://gemini.google.com/app in ego lite, then send it again.']
        : [
            'Sign in to https://gemini.google.com/app in ego lite.',
            'Look for this task there. If you find it, read the result there. If not, send it again.',
          ],
    not_sent: ({ target }) =>
      target === 'web'
        ? [
            'Look at the Gemini page in ego lite. Close any dialog, or wait for the page to load, then send it again.',
            'If it still fails, run `orca-gemini-bridge doctor --target web`.',
          ]
        : [
            'If the error says what to do, do that first. If it does not, check that Gemini.app is open and signed in. Then send it again.',
            'If it still fails, run `orca-gemini-bridge doctor --target app`.',
          ],
    maybe_sent: ({ heldSlot, target, space }) => [
      target === 'web'
        ? `Look for this task in ${WEB_EN.tab(space)} first. Do not send it again right away.`
        : 'Look for this task in Gemini first. Do not send it again right away.',
      target === 'app'
        ? 'If you find it, read the result there. If not, send it again.'
        : 'If you find it, read the result there. If not, look in Gemini again in a few minutes before you send it again: a Web chat that is still being written may not show in other tabs.',
      ...(heldSlot ? [`Then run ${releaseCommand(heldSlot)} so the slot can be used again.`] : []),
    ],
    timed_out: ({ stopped, heldSlot, target, space }) =>
      stopped === null
        ? ['Still checking whether Gemini has stopped. Check the status again in a moment.']
        : [
            ...(stopped
              ? []
              : [
                  target === 'web'
                    ? WEB_EN.stopIt(space)
                    : 'Check in Gemini whether the conversation has stopped, and stop it there if not.',
                ]),
            ...(heldSlot ? [`Then run ${releaseCommand(heldSlot)} so the slot can be used again.`] : []),
            'What there is so far is in result.md. To go on, follow up on this task instead of dispatching it again.',
          ],
    tracking_lost: ({ heldSlot, target, space }) => [
      'Gemini may still be working.',
      target === 'web'
        ? WEB_EN.readIt(space)
        : 'Open the conversation in Gemini. What it shows there is the result.',
      ...(heldSlot ? [`Once it has stopped, run ${releaseCommand(heldSlot)} so the slot can be used again.`] : []),
    ],
    stop_unconfirmed: ({ heldSlot, target, space }) => [
      target === 'web' ? WEB_EN.stopIt(space) : 'Check in Gemini whether it has stopped, and stop it there if not.',
      ...(heldSlot ? [`Then run ${releaseCommand(heldSlot)} so the slot can be used again.`] : []),
    ],
    no_reply: () => [
      'Look at the conversation in Gemini, or dispatch the task again.',
      'Anything in result.md is only what Gemini wrote before it gave up. It is incomplete, so do not take it for the result.',
    ],
    busy: ({ heldSlot, target, space }) =>
      heldSlot
        ? [
            target === 'web'
              ? WEB_EN.stopIt(space)
              : 'Check in Gemini whether the conversation has stopped, and stop it there if not.',
            `Then run ${releaseCommand(heldSlot)} and follow up again.`,
          ]
        : [
            'Wait for the running task to end, then send it again.',
            'A slot in `error` does not free itself. Check Gemini, then release it.',
          ],
    rejected: () => ['Fix what the error says, then send it again.'],
  },

  statusBarApproval: (n) => `Gemini Approval (${n})`,
  statusBarApprovalTooltip: (n) =>
    `${n} task(s) waiting for confirmation in Gemini. Click to open panel.`,
  statusBarRunning: (n) => `Gemini Running (${n})`,
  statusBarIdle: 'Gemini Idle',
  notifyApprovalTitle: (title) => `Gemini approval needed: ${title}`,
  notifyApprovalFallback: 'Open Gemini.app to confirm this action',
  notifyApprovalWithTimeout: (prompt, min) => `${prompt} (auto-stops after ${min} min)`,
  notifyApprovalNoTimeout: (prompt) => `${prompt} (timeout disabled; waiting for your action)`,
  notifyDoneTitle: (title) => `Gemini task finished: ${title}`,
  notifyDoneBody: 'See the result in the Gemini Bridge panel.',
  notifyFailedTitle: (title) => `Gemini task failed: ${title}`,
  workerFallbackHistoryMsg: 'Current turn has not written result.md yet; showing previous turn result',
  workerFullExportTooLarge:
    'Result exceeds the 512 KB single-call limit. Use chunked streaming or open the file directly.',
  workerTaskNotFound: (id) => `Task not found: ${id}`,
  workerNoCaller: 'Caller info was not recorded for this task (older task or external CLI)',
  workerJumpedTerminal: 'Focused the dispatching terminal pane',
  workerJumpedBot: (repo) => `Switched to the ${repo} branch chat`,
  workerOpenedWorkspace: 'Opened caller workspace',
  workerOpenedWorkspaceWithTitle: (title) => `Opened caller workspace (session: ${title})`,
  workerOpenWorkspaceFailed: (err) => `Failed to open workspace: ${err}`,
  workerCannotJump: 'No Orca terminal or workspace found to jump to (may be an external terminal session)',
  workerNoResultPath: (id) => `Task or result path not found: ${id}`,
  workerResultMissing: (p) => `Result file does not exist yet: ${p}`,
  workerResultMissingOrPruned: 'result.md has not been generated yet or was pruned',
  workerOpenedInEditor: 'Opened result file in editor',
  workerOpenedInEditorAt: (relPath) => `Opened ${relPath} in Orca editor`,
  workerRevealedInFolder: 'Revealed result file in file manager',
  workerOpenFailed: (err) => `Failed to open result file: ${err}`,
  workerCopyFailed: 'Copy failed; please select the result path manually',
  workerSettingUpdateFailed: (err) => `Failed to update Orca setting: ${err}`,
  workerOpenPanelFailed: (err) =>
    `Failed to open the "Gemini Bridge" panel: ${err} (ensure a workspace is open)`,
  workerOpenPanelSummary: (ab, at, wb, wt, p) =>
    `Gemini Bridge: App ${ab}/${at} · Web ${wb}/${wt} · Pending ${p}`,
  workerDoctorOk: 'Environment check: Gemini Web or Gemini.app is usable (web sign-in not checked); see sidebar panel',
  workerDoctorWarn: 'Environment check: neither Gemini Web nor Gemini.app is usable; see sidebar panel',
  workerFocusOk: 'Switched to Gemini.app',
  workerFocusFailed: (err) => `Switch failed: ${err}`,
}

export function t(lang?: BridgeLanguage | null): UiStrings {
  return lang === 'en' ? EN_STRINGS : ZH_STRINGS
}
