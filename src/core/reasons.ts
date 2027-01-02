/**
 * Why something failed or was refused, and the few other texts the core and the drivers store in a task.
 * They are stored in the language of that moment and never translated later. They say what happened; whether
 * to send again is up to attention.ts, and a repair is only named where that has nothing on it. Nothing may
 * parse them, except that a slot left to the user is known by `stopUnconfirmed`: earlier versions stored the
 * Chinese one, so changing it means keeping the old words as well.
 */
import { t, type BridgeLanguage } from './i18n.ts'
import type { PermissionLevel, TargetKind } from './types.ts'

export interface ReasonText {
  // Slots
  stopUnconfirmed: Record<TargetKind, string>
  slotNotFound: (slotId: string) => string
  slotInUse: (slotId: string, taskId: string) => string
  slotSetupFailed: (slotId?: string) => string
  slotsFull: (seconds: number) => string
  followupSlotBusy: (slotId: string) => string
  followupSlotHeld: (slotId: string) => string
  slotMissing: Record<TargetKind, string>

  // Refusals
  briefEmpty: string
  followupEmpty: string
  followupTooEarly: (taskId: string) => string
  followupNoDir: string
  dirRefused: string
  dirEmpty: string
  dirStartsWithDash: string
  dirNotAbsolute: (dir: string) => string
  dirNotFound: (dir: string) => string
  dirNotAFolder: (dir: string) => string
  dirBlocked: string
  dirUnresolved: (cause: string) => string
  symlinkRefused: (path: string) => string
  lockTimeout: (name: string) => string

  // Permission
  followupPermission: (previous: PermissionLevel) => string
  permissionLowered: (requested: PermissionLevel) => string
  permissionNotRaised: (requested: PermissionLevel, setting: PermissionLevel) => string

  // How a task ended
  sendFailed: Record<TargetKind, string>
  followupFailed: Record<TargetKind, string>
  /** `stopped` is null as long as nobody knows, or if there was nothing to stop. */
  taskTimedOut: (minutes: number, stopped: boolean | null) => string
  approvalTimedOut: (minutes: number, stopped: boolean | null) => string
  /** Goes on from either of them. `held`: the slot waits for the user. */
  stopNotSeen: (held: boolean) => string
  /** Of a round that was cancelled and not sent. */
  textLeft: Record<TargetKind, string>
  pollerExited: string
  pollerNotStarted: (heldFor: string | null) => string

  untitledTask: string
  previewCut: string

  // events.jsonl
  eventSlotReleased: (slotId: string) => string
  eventTaskCreated: (title: string, where: string) => string
  eventTaskSent: (slotId: string) => string
  eventTaskDone: (title: string, target: TargetKind) => string
  eventTaskCancelled: (title: string) => string
  eventAutoAllowed: (permission: PermissionLevel, action: string) => string
  eventNeedsApproval: (title: string, prompt: string) => string
  eventApprovalHandled: string

  // Gemini.app
  autoAllowed: (title: string, reason: string) => string
  appNotStarted: string
  appNotReadable: string
  appSlotConversationMissing: (title: string) => string
  appTitleRepeated: (count: number, title: string) => string
  appSidebarIncomplete: (title: string) => string
  appSlotConversationNotShown: (title: string) => string
  appOtherConversation: (taskId: string) => string
  appConversationUntitled: (taskId: string) => string
  appTaskNotInConversation: (title: string, taskId: string) => string
  appNoNewChatButton: string
  appNewChatFailed: string
  appTextInTheWay: string
  appDraftInTheWay: string
  /** `textLeft`: what was written is in the input box of the other conversation now. */
  appSwitchedAway: (textLeft: boolean) => string
  appTaskModeFailed: string
  appNoInputBox: string
  appPromptNotEntered: string
  appNoSendButton: string
  appSendClickFailed: (cause: string | undefined) => string
  appSendUnconfirmed: string
  appSlotNeedsHands: (dir: string, title: string) => string
  orcaComputerFailed: string

  // Gemini Web. The diagnosis in brackets follows the ones about the page.
  webTimedOut: string
  webUnreadableReply: string
  webStageFileFailed: (cause: string) => string
  webNotOpened: string
  webNotSignedIn: string
  webNotAtNewChat: string
  webNoInputBox: string
  webTaskModeFailed: string
  webPromptNotEntered: string
  webDialog: string
  webDialogAfterSend: string
  webSendUnconfirmed: string
  webNoSendButton: string
  webSpaceMissing: (space: string) => string
  webSignInExpired: string
  webSignedOut: string
  webStateUnreadable: string
  webNoReply: string
}

const permissionLabel = (language: BridgeLanguage, level: PermissionLevel): string => {
  const s = t(language)
  return { ask: s.permissionAsk, safe_auto: s.permissionSafeAuto, full_access: s.permissionFullAccess }[level]
}

const stopNotSeen: Record<BridgeLanguage, ReasonText['stopNotSeen']> = {
  zh: (held) => `，但没能确认 Gemini 已停下${held ? '，槽位留着等手动释放' : ''}`,
  en: (held) =>
    `. Could not confirm that Gemini has stopped.${held ? ' The slot stays held until you release it.' : ''}`,
}

const ZH: ReasonText = {
  stopUnconfirmed: {
    app: '未能确认停止 Gemini.app 任务，请检查对话后手动释放槽位',
    web: '未能确认停止 Gemini 网页版任务，请检查浏览器后手动释放槽位',
  },
  slotNotFound: (slotId) => `未找到槽位：${slotId}`,
  slotInUse: (slotId, taskId) => `槽位 ${slotId} 正被活跃任务 ${taskId} 占用，请先停止对应任务后再释放`,
  slotSetupFailed: (slotId) => (slotId ? `槽位 ${slotId} 初始化失败` : '初始化槽位失败'),
  slotsFull: (seconds) => `槽位全忙且等待超过 ${seconds}s，可调大并发槽位`,
  followupSlotBusy: (slotId) => `原槽位 ${slotId} 当前忙碌，请稍后再试`,
  followupSlotHeld: (slotId) => `原槽位 ${slotId} 在等手动释放，暂不可追问`,
  slotMissing: { app: '关联槽位不存在', web: '网页槽位不存在' },

  briefEmpty: '任务内容不能为空',
  followupEmpty: '追问内容不能为空',
  followupTooEarly: (taskId) => `任务 ${taskId} 仍在执行或等待审批，暂不可追问`,
  followupNoDir: '原任务缺少项目目录，无法追问',
  dirRefused: '目录校验未通过',
  dirEmpty: '目标目录不能为空',
  dirStartsWithDash: '非法目录参数（禁止以 - 开头）',
  dirNotAbsolute: (dir) => `目标目录必须是绝对路径：${dir}`,
  dirNotFound: (dir) => `目标目录不存在：${dir}`,
  dirNotAFolder: (dir) => `目标路径不是目录：${dir}`,
  dirBlocked:
    '禁止将 ~/.orca/bots/ 作为 Gemini.app 工作目录（避免在 Bot 目录写入 .gemini-bridge 产物）；请改传具体代码仓/worktree 目录或改用网页版',
  dirUnresolved: (cause) => `无法解析目标目录：${cause}`,
  symlinkRefused: (path) => `拒绝访问软链接路径：${path}`,
  lockTimeout: (name) => `获取锁超时：${name}`,

  followupPermission: (previous) => `追问不会高于前一轮的权限「${permissionLabel('zh', previous)}」`,
  permissionLowered: (requested) => `主控请求降权至「${permissionLabel('zh', requested)}」`,
  permissionNotRaised: (requested, setting) =>
    `已拦截提权请求：主控请求「${permissionLabel('zh', requested)}」，高于当前设置「${permissionLabel('zh', setting)}」`,

  sendFailed: { app: '向 Gemini.app 派发失败', web: '向 Gemini 网页版派发失败' },
  followupFailed: { app: '追问投递失败', web: '网页版追问失败' },
  taskTimedOut: (minutes, stopped) =>
    `任务执行超过 ${minutes} 分钟${stopped === null ? '' : stopped ? '，已停止并返回当前进度' : stopNotSeen.zh(true)}`,
  approvalTimedOut: (minutes, stopped) =>
    `等待审批超过 ${minutes} 分钟${stopped === null ? '' : stopped ? '，已自动中止并返回已有中间进度' : stopNotSeen.zh(true)}`,
  stopNotSeen: stopNotSeen.zh,
  textLeft: {
    app: 'Gemini.app 的输入框里还留着这次的文字，没能清掉，请手动删除',
    web: 'Gemini 网页的输入框里还留着这次的文字，没能清掉',
  },
  pollerExited: '后台轮询进程已意外退出',
  pollerNotStarted: (heldFor) =>
    heldFor ? `无法启动后台轮询进程。${heldFor}` : '无法启动后台轮询进程，已自动释放槽位',

  untitledTask: '未命名任务',
  previewCut: '…（内容已截断，完整结果见 result.md）',

  eventSlotReleased: (slotId) => `手动释放槽位 ${slotId}`,
  eventTaskCreated: (title, where) => `创建任务「${title}」→ ${where}`,
  eventTaskSent: (slotId) => `已投递至 Gemini.app (${slotId})`,
  eventTaskDone: (title, target) => `${target === 'web' ? '网页版' : ''}任务完成：「${title}」`,
  eventTaskCancelled: (title) => `已中止任务：「${title}」`,
  eventAutoAllowed: (permission, action) => `已按「${permission}」自动放行：${action}`,
  eventNeedsApproval: (title, prompt) => `等待审批：「${title}」(${prompt})`,
  eventApprovalHandled: '审批已处理，任务继续执行',

  autoAllowed: (title, reason) => `${title}（${reason}）`,
  appNotStarted: '无法后台启动 Gemini.app',
  appNotReadable: '无法读取 Gemini.app 界面状态',
  appSlotConversationMissing: (title) =>
    `在 Gemini.app 侧边栏未找到槽位对话「${title}」，请先运行 prepare-slots 或手动重建槽位`,
  appTitleRepeated: (count, title) =>
    `侧边栏有 ${count} 条名为「${title}」的对话，无法确定用哪一条；请在 Gemini.app 里只留一条叫这个名字`,
  appSidebarIncomplete: (title) => `没能看完整个侧边栏，无法确认名为「${title}」的对话只有一条，没有操作任何对话`,
  appSlotConversationNotShown: (title) => `未能确认切换到槽位对话「${title}」`,
  appOtherConversation: (taskId) => `当前窗口不是任务 ${taskId} 的对话`,
  appConversationUntitled: (taskId) =>
    `任务 ${taskId} 还没有记下对话标题，在侧边栏顶部也没有找到，没有操作任何对话`,
  appTaskNotInConversation: (title, taskId) => `名为「${title}」的对话里没有找到任务 ${taskId}，没有操作任何对话`,
  appNoNewChatButton: '未找到「发起新对话」按钮，为防误发到当前私聊已中止派发',
  appNewChatFailed: '没能在 Gemini.app 换到新对话。请点开侧边栏里的任意一条对话，再点「发起新对话」',
  appTextInTheWay:
    '没能在 Gemini.app 换到新对话，输入框里有没发出去的文字。请先清空，再点开侧边栏里的任意一条对话，然后重新派发',
  appDraftInTheWay: 'Gemini.app 的输入框里有没发出去的内容，所以没有写入，也没有发送。请先把它发出去或清空',
  appSwitchedAway: (textLeft) =>
    `发送之前，Gemini.app 被切到了别的对话，所以没有发送${textLeft ? '。这次的文字留在了现在这条对话的输入框里，请先删掉' : ''}`,
  appTaskModeFailed: '切换 Gemini.app 到任务模式失败',
  appNoInputBox: '未在 Gemini.app 中找到可写入的任务输入框',
  appPromptNotEntered: '向 Gemini.app 输入框写入提示词失败',
  appNoSendButton: '写入提示词后未找到可用的发送按钮',
  appSendClickFailed: (cause) => `发送点击返回异常：${cause ?? '未知错误'}`,
  appSendUnconfirmed: '已点击发送，但没有看到输入框清空或停止按钮',
  appSlotNeedsHands: (dir, title) =>
    `orca computer 不暴露 macOS 顶部菜单与文件夹弹出菜单。请先在 Gemini.app 任务模式中手动挂载「${dir}」并将该对话重命名为「${title}」，随后再派发任务。`,
  orcaComputerFailed: 'orca computer 调用失败',

  webTimedOut: 'ego-browser 执行超时',
  webUnreadableReply: 'ego-browser 返回无法解析',
  webStageFileFailed: (cause) => `无法写入发送阶段文件，已放弃发送（${cause}）`,
  webNotOpened: '没能打开 Gemini 网页',
  webNotSignedIn: 'ego-browser 中的 Gemini 网页版未登录，请先在 ego lite 打开 gemini.google.com 登录个人账号',
  webNotAtNewChat: '工具用的标签页已经不在新对话上，可能点开了别的对话',
  webNoInputBox: '未在 Gemini 网页版找到输入框（页面可能仍在加载或结构已变化）',
  webTaskModeFailed: '未能切换到 Gemini 网页版「任务」模式（未确认任务模式激活）',
  webPromptNotEntered: '未能将提示词写入 Gemini 网页版输入框',
  webDialog: '网页弹出了对话框',
  webDialogAfterSend: '点了发送之后，网页弹出了对话框',
  webSendUnconfirmed: '已触发发送但未检测到消息提交',
  webNoSendButton: '未能找到或点击发送按钮',
  webSpaceMissing: (space) => `网页版 TaskSpace 不存在：${space}`,
  webSignInExpired: 'Gemini 网页版登录态已失效',
  webSignedOut: 'ego-browser 中的 Gemini 网页版尚未登录',
  webStateUnreadable: '读取 Gemini 网页版状态失败',
  webNoReply: 'Gemini 没有写完这一轮就放弃了',
}

const EN: ReasonText = {
  stopUnconfirmed: {
    app: 'Could not confirm that the Gemini.app task has stopped. The slot stays held until you release it.',
    web: 'Could not confirm that the Gemini Web task has stopped. The slot stays held until you release it.',
  },
  slotNotFound: (slotId) => `Slot not found: ${slotId}`,
  slotInUse: (slotId, taskId) => `Slot ${slotId} is in use by task ${taskId}. Stop that task before you release the slot.`,
  slotSetupFailed: (slotId) => `Could not set up ${slotId ? `slot ${slotId}` : 'the slot'}`,
  slotsFull: (seconds) => `No slot became free within ${seconds} s. You can raise the number of slots.`,
  followupSlotBusy: (slotId) => (slotId ? `Slot ${slotId} of this task is busy` : 'The slot of this task is busy'),
  followupSlotHeld: (slotId) => `Slot ${slotId} of this task is waiting for you to release it`,
  slotMissing: { app: 'The slot of this task no longer exists', web: 'The Web slot of this task no longer exists' },

  briefEmpty: 'The brief is empty',
  followupEmpty: 'The follow-up is empty',
  followupTooEarly: (taskId) => `Task ${taskId} is still running or waiting for approval, so it cannot take a follow-up yet`,
  followupNoDir: 'The original task has no project folder, so it cannot take a follow-up',
  dirRefused: 'The project folder was refused',
  dirEmpty: 'dir is empty',
  dirStartsWithDash: 'Invalid dir: it cannot start with -',
  dirNotAbsolute: (dir) => `dir must be an absolute path: ${dir}`,
  dirNotFound: (dir) => `The folder does not exist: ${dir}`,
  dirNotAFolder: (dir) => `Not a folder: ${dir}`,
  dirBlocked:
    'Gemini.app cannot work in ~/.orca/bots/, because its .gemini-bridge files would end up in a bot folder. Pass the folder of a repository or worktree, or use the Web.',
  dirUnresolved: (cause) => `Could not resolve the folder: ${cause}`,
  symlinkRefused: (path) => `Refused to follow a symlink: ${path}`,
  lockTimeout: (name) => `Timed out waiting for the lock: ${name}`,

  followupPermission: (previous) =>
    `A follow-up gets no more permission than the round before: ${permissionLabel('en', previous)}`,
  permissionLowered: (requested) => `Permission lowered to ${permissionLabel('en', requested)}, as the caller asked`,
  permissionNotRaised: (requested, setting) =>
    `Permission not raised: the caller asked for ${permissionLabel('en', requested)}, but the setting is ${permissionLabel('en', setting)}`,

  sendFailed: { app: 'Could not send the task to Gemini.app', web: 'Could not send the task to Gemini Web' },
  followupFailed: {
    app: 'Could not send the follow-up to Gemini.app',
    web: 'Could not send the follow-up to Gemini Web',
  },
  taskTimedOut: (minutes, stopped) =>
    `The task ran for more than ${minutes} min${stopped === null ? '' : stopped ? '. It was stopped, and its progress so far was kept.' : stopNotSeen.en(true)}`,
  approvalTimedOut: (minutes, stopped) =>
    `The task waited more than ${minutes} min for approval${stopped === null ? '' : stopped ? '. It was stopped, and its progress so far was kept.' : stopNotSeen.en(true)}`,
  stopNotSeen: stopNotSeen.en,
  textLeft: {
    app: 'The text could not be removed from the input box of Gemini.app. Delete it there by hand.',
    web: 'The text could not be removed from the input box of the Gemini page.',
  },
  pollerExited: 'The background poller exited unexpectedly',
  pollerNotStarted: (heldFor) => `Could not start the background poller. ${heldFor ?? 'The slot was released.'}`,

  untitledTask: 'Untitled task',
  previewCut: '… (cut off here; the full result is in result.md)',

  eventSlotReleased: (slotId) => `Released slot ${slotId} by hand`,
  eventTaskCreated: (title, where) => `Created task "${title}" → ${where}`,
  eventTaskSent: (slotId) => `Sent to Gemini.app (${slotId})`,
  eventTaskDone: (title, target) => `${target === 'web' ? 'Web task' : 'Task'} done: "${title}"`,
  eventTaskCancelled: (title) => `Cancelled task: "${title}"`,
  eventAutoAllowed: (permission, action) => `Allowed automatically under "${permission}": ${action}`,
  eventNeedsApproval: (title, prompt) => `Waiting for approval: "${title}" (${prompt})`,
  eventApprovalHandled: 'Approval handled, the task goes on',

  autoAllowed: (title, reason) => `${title} (${reason})`,
  appNotStarted: 'Could not start Gemini.app in the background',
  appNotReadable: 'Could not read the Gemini.app window',
  appSlotConversationMissing: (title) =>
    `The slot conversation "${title}" is not in the Gemini.app sidebar. Run prepare-slots, or set the slot up again by hand.`,
  appTitleRepeated: (count, title) =>
    `The sidebar has ${count} conversations named "${title}", so it is unclear which one to use. Keep only one with that name in Gemini.app.`,
  appSidebarIncomplete: (title) =>
    `Could not read the whole sidebar, so there may be more than one conversation named "${title}". No conversation was touched.`,
  appSlotConversationNotShown: (title) => `Could not confirm that the slot conversation "${title}" was opened`,
  appOtherConversation: (taskId) => `The window does not show the conversation of task ${taskId}`,
  appConversationUntitled: (taskId) =>
    `Task ${taskId} has no conversation title on record yet, and is not at the top of the sidebar either. No conversation was touched.`,
  appTaskNotInConversation: (title, taskId) =>
    `Task ${taskId} was not found in any conversation named "${title}". No conversation was touched.`,
  appNoNewChatButton: 'The New chat button was not found. The task was not sent, so that it does not end up in the open conversation.',
  appNewChatFailed:
    'Could not get to a new chat in Gemini.app. Open any conversation in its sidebar, then press New chat.',
  appTextInTheWay:
    'Could not get to a new chat in Gemini.app, and its input box has a text that was not sent. Clear the box, open any conversation in the sidebar, then dispatch the task again.',
  appDraftInTheWay:
    'There is something in the input box of Gemini.app that was not sent, so nothing was written there. Send it or clear the box first.',
  appSwitchedAway: (textLeft) =>
    `Gemini.app was switched to another conversation before Send was pressed, so nothing was sent${textLeft ? '. The text is in the input box of that conversation now. Delete it there first.' : ''}`,
  appTaskModeFailed: 'Could not switch Gemini.app to Task mode',
  appNoInputBox: 'No input box was found in Gemini.app',
  appPromptNotEntered: 'Could not enter the prompt in Gemini.app',
  appNoSendButton: 'No Send button was found after the prompt was entered',
  appSendClickFailed: (cause) => `Pressing Send returned an error: ${cause ?? 'unknown error'}`,
  appSendUnconfirmed: 'Send was pressed, but the input box was not cleared and no Stop button appeared',
  appSlotNeedsHands: (dir, title) =>
    `orca computer cannot use the macOS menu bar or the folder menu. In Gemini.app, open a conversation in Task mode, connect "${dir}" to it and rename it to "${title}".`,
  orcaComputerFailed: 'orca computer failed',

  webTimedOut: 'ego-browser timed out',
  webUnreadableReply: 'The reply of ego-browser could not be read',
  webStageFileFailed: (cause) => `Could not write the file that marks the start of sending, so nothing was sent (${cause})`,
  webNotOpened: 'Could not open the Gemini page',
  webNotSignedIn: 'Not signed in to Gemini Web in ego lite',
  webNotAtNewChat: 'The tab of the bridge is no longer at a new chat. Another conversation may have been opened in it',
  webNoInputBox: 'No input box was found on the Gemini page (it may still be loading, or have changed)',
  webTaskModeFailed: 'Could not confirm that Gemini Web switched to Task mode',
  webPromptNotEntered: 'Could not enter the prompt on the Gemini page',
  webDialog: 'The page opened a dialog',
  webDialogAfterSend: 'The page opened a dialog after Send was pressed',
  webSendUnconfirmed: 'Sending was triggered, but the message did not appear on the page',
  webNoSendButton: 'The Send button could not be found or pressed',
  webSpaceMissing: (space) => `The browser space of this task no longer exists: ${space}`,
  webSignInExpired: 'The Gemini Web sign-in has expired',
  webSignedOut: 'Not signed in to Gemini Web in ego lite',
  webStateUnreadable: 'Could not read the Gemini page',
  webNoReply: 'Gemini gave up before it had finished this answer',
}

export function reasonText(language: BridgeLanguage): ReasonText {
  return language === 'en' ? EN : ZH
}
