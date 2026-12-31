import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { loadConfig } from '../core/config.ts'
import { withLock } from '../core/lock.ts'
import { evaluateConfirmationPolicy, isPinnedAppSlotTitle } from '../core/orchestrator.ts'
import { loadTasks } from '../core/store.ts'
import type { PermissionLevel, SlotRecord } from '../core/types.ts'
import type {
  AppDispatchInput,
  AppDispatchOutput,
  AppDriver,
  AppPollOutput,
  AppPrepareSlotOutput,
} from './driver.ts'
import { OrcaComputerClient, type AxNode, type OrcaComputerRunner } from './orca-computer.ts'

const execFileAsync = promisify(execFile)
const APP_NAME = 'Gemini'

const CONFIRMATION_TITLE_PATTERNS: readonly RegExp[] = [
  /^要运行\s*[“「『"]([^”」』"\r\n]+)[”」』"]\s*吗\s*[?？]$/,
  /^(?:Do you want to run|Run)\s+[“"]([^”"\r\n]+)[”"]\s*[?？]$/i,
]

const FOLDER_ACCESS_PATTERNS: readonly RegExp[] = [
  /^要授予对\s*[“「『"]([^”」』"\r\n]+)[”」』"]\s*的访问权限吗\s*[?？]$/,
  /^(?:Grant|Allow)\s+access\s+to\s+[“"]([^”"\r\n]+)[”"]\s*[?？]$/i,
]

function stripBidiMarks(s: string): string {
  return s.replace(/[\u2066-\u2069\u200e\u200f]/g, '')
}

const BACKUP_LIMIT_PATTERNS: readonly RegExp[] = [
  /无法完成备份|备份上限|备份失败|不备份继续/,
  /backup can[’']t be completed|backup limit|failed backups|continue without a backup/i,
]

const ALLOW_LABELS = /^(?:允许|Allow)(?:[，,].*)?$/i
const DENY_LABELS = /^(?:取消|拒绝|不允许|不继续|Cancel|Deny|Decline|Reject|Don[’']t allow)(?:[，,].*)?$/i
/** Buttons that only meet in one of these do not belong together. Two chats may be titled 允许 and 取消. */
const BEYOND_A_CARD = new Set(['scroll area', 'split group', 'standard window', '列表', 'list'])
const CONTINUE_LABELS =/^(?:继续|Continue)(?:[，,].*)?$/i
const SEND_LABELS = /^(?:发送|Send|提交|Submit)(?:[，,\s].*)?$/i
const STOP_LABELS = /^(?:停止|停止回答|停止生成|Stop|Stop generating)(?:[，,\s].*)?$/i
const TASK_MODE_LABELS = /^(?:任务|Task)$/i
const NEW_CHAT_LABELS = /^(?:发起新对话|New chat)$/i
const SIDEBAR_TOGGLE_LABELS = /^(?:打开\/关闭边栏|Toggle sidebar|Show sidebar)$/i

export function extractToolConfirmationName(text: string): string | null {
  const trimmed = stripBidiMarks(text).trim()
  for (const re of CONFIRMATION_TITLE_PATTERNS) {
    const match = trimmed.match(re)
    if (match && match[1]) return match[1].trim()
  }
  return null
}

export function extractFolderAccessName(text: string): string | null {
  const trimmed = stripBidiMarks(text).trim()
  for (const re of FOLDER_ACCESS_PATTERNS) {
    const match = trimmed.match(re)
    if (match && match[1]) return match[1].trim()
  }
  return null
}

export function isBackupLimitText(text: string): boolean {
  return BACKUP_LIMIT_PATTERNS.some((re) => re.test(text))
}

export function findTaskModeButton(nodes: AxNode[]): AxNode | null {
  return nodes.find((n) => n.role === 'button' && TASK_MODE_LABELS.test(n.label)) ?? null
}

export function findNewChatButton(nodes: AxNode[]): AxNode | null {
  return nodes.find((n) => n.role === 'button' && NEW_CHAT_LABELS.test(n.label)) ?? null
}

export function findSidebarToggleButton(nodes: AxNode[]): AxNode | null {
  return nodes.find((n) => n.role === 'button' && SIDEBAR_TOGGLE_LABELS.test(n.label)) ?? null
}

export function findComposerTextArea(nodes: AxNode[]): AxNode | null {
  const preferred = nodes.find(
    (n) =>
      n.role === 'text entry area' &&
      n.settable &&
      /分配任务|问问 Gemini|Ask Gemini|Assign a task/i.test(n.label),
  )
  if (preferred) return preferred
  return nodes.find((n) => n.role === 'text entry area' && n.settable) ?? null
}

export function isComposerEmpty(nodes: AxNode[], ta: AxNode): boolean {
  const PLACEHOLDER_RE =
    /^(?:分配任务|问问 Gemini|接下来做什么[?？]?|Ask Gemini|Assign a task|What[’']s next[?？]?)$/i
  const ownValue = (ta.value ?? '').trim()
  if (ownValue && !PLACEHOLDER_RE.test(ownValue)) {
    return false
  }
  const parent =
    ta.parentIndex !== null ? nodes.find((n) => n.index === ta.parentIndex) ?? null : null
  const parentValue = (parent?.value ?? '').trim()
  if (parentValue && !PLACEHOLDER_RE.test(parentValue)) {
    return false
  }
  const ownLabel = ta.label.trim()
  if (ownLabel && !PLACEHOLDER_RE.test(ownLabel)) {
    return false
  }
  return true
}

export function findSendButton(nodes: AxNode[]): AxNode | null {
  return (
    nodes.find(
      (n) =>
        n.role === 'button' &&
        !n.disabled &&
        (SEND_LABELS.test(n.label) ||
          (n.secondaryActions !== null && /\bsend\b|发送/i.test(n.secondaryActions))),
    ) ?? null
  )
}

export function findStopButton(nodes: AxNode[]): AxNode | null {
  return (
    nodes.find(
      (n) =>
        n.role === 'button' &&
        (STOP_LABELS.test(n.label) ||
          (n.secondaryActions !== null && /\bstop\b|停止/i.test(n.secondaryActions))),
    ) ?? null
  )
}

export function findModelSelectorButton(nodes: AxNode[]): AxNode | null {
  return (
    nodes.find(
      (n) =>
        n.role === 'button' &&
        /选择模型|Select model/i.test(n.label),
    ) ?? null
  )
}

export function findFolderButton(nodes: AxNode[]): AxNode | null {
  return (
    nodes.find(
      (n) => n.role === 'button' && /^(?:文件夹|Folder|Connected folders)$/i.test(n.label),
    ) ?? null
  )
}

export function findSidebarScrollArea(nodes: AxNode[]): AxNode | null {
  const sidebarList = nodes.find(
    (n) => (n.role === '列表' || n.role === 'list') && /边栏|sidebar/i.test(n.label),
  )
  if (!sidebarList || sidebarList.parentIndex === null) return null
  return nodes.find((n) => n.index === sidebarList.parentIndex && n.role === 'scroll area') ?? null
}

/** Reads where the sidebar is scrolled to, 0 to 1, and moves it when set. The conversation has one of its own. */
function findSidebarPosition(nodes: AxNode[]): AxNode | null {
  const area = findSidebarScrollArea(nodes)
  const bar = area && nodes.find((n) => n.role === 'scroll bar' && n.parentIndex === area.index)
  return (bar && nodes.find((n) => n.role === 'value indicator' && n.parentIndex === bar.index)) ?? null
}

/** The buttons in the sidebar, top to bottom. Without a sidebar in the tree, all there are. */
function listSidebarButtons(nodes: AxNode[]): AxNode[] {
  const start = nodes.findIndex((n) => (n.role === '列表' || n.role === 'list') && /边栏|sidebar/i.test(n.label))
  const rest = nodes.slice(start + 1)
  const end = start === -1 ? -1 : rest.findIndex((n) => n.depth <= nodes[start].depth)
  return (end === -1 ? rest : rest.slice(0, end)).filter((n) => n.role === 'button')
}

/**
 * How many rows at the end of one view of the sidebar can be the first ones of the next, fewest first. Repeated
 * titles allow for several answers.
 */
function countSharedRows(before: AxNode[], after: AxNode[]): number[] {
  const [upper, lower] = [before, after].map((rows) => rows.map((n) => normalizeSidebarTitle(n.label)))
  return lower
    .map((_, i) => i + 1)
    .filter((shared) => shared <= upper.length && upper.slice(-shared).every((title, i) => title === lower[i]))
}

export function normalizeSidebarTitle(label: string): string {
  return label
    .trim()
    .replace(
      /[，,]\s*(?:进行中|需要注意|准备就绪|已完成|已暂停|等待中|In progress|Needs attention|Ready|Completed)$/i,
      '',
    )
    .replace(/^[“"「『]([^”"」』]+)[”"」』]$/, '$1')
    .trim()
}

/** Every sidebar row with this title. Gemini.app often gives several conversations the same one. */
export function findSidebarConversationButtons(nodes: AxNode[], title: string): AxNode[] {
  const wanted = normalizeSidebarTitle(title)
  if (!wanted) return []
  const matches = nodes.filter((n) => n.role === 'button' && normalizeSidebarTitle(n.label) === wanted)
  const sidebarList = nodes.find(
    (n) => (n.role === '列表' || n.role === 'list') && /边栏|sidebar/i.test(n.label),
  )
  const inSidebar = sidebarList ? matches.filter((n) => n.depth > sidebarList.depth) : []
  return inSidebar.length > 0 ? inSidebar : matches
}

export function findSidebarConversationButton(nodes: AxNode[], title: string): AxNode | null {
  const matches = findSidebarConversationButtons(nodes, title)
  return matches.length === 1 ? matches[0] : null
}

export function isSlotConversationSelected(nodes: AxNode[], convTitle: string | null): boolean {
  if (!convTitle || !convTitle.trim()) return false
  const btn = findSidebarConversationButton(nodes, convTitle)
  return Boolean(btn && btn.selected)
}

export function extractWindowConversationTitle(nodes: AxNode[]): string | null {
  const win = nodes.find((n) => n.role === 'standard window')
  if (!win) return null
  const match = win.label.match(/^Gemini\s*[-–—]\s*(.+)$/)
  if (!match || !match[1]) return null
  const cleaned = normalizeSidebarTitle(match[1])
  return isPlaceholderChatTitle(cleaned) ? null : cleaned
}

/** Sent messages are headings, and a conversation shows all of them at once when it has loaded. */
function hasMessages(nodes: AxNode[]): boolean {
  return nodes.some((n) => n.role === 'heading')
}

/**
 * Whether the open conversation belongs to the task. Every message the bridge sends names the task folder, and
 * nothing else in the window tells conversations apart: titles repeat, and a reply (role `text`) may quote any path.
 */
export function isTaskConversationOpen(nodes: AxNode[], taskId: string): boolean {
  const briefs = [`.gemini-bridge/${taskId}/brief.md`, `.gemini-bridge/${taskId}-fu-`]
  return nodes.some(
    (n) => n.role === 'heading' && briefs.some((brief) => `${n.label} ${n.value ?? ''}`.includes(brief)),
  )
}

export function listSidebarConversations(nodes: AxNode[]): string[] {
  const listNode = nodes.find(
    (n) => (n.role === '列表' || n.role === 'list') && /边栏|sidebar/i.test(n.label),
  )
  if (!listNode) return []
  const skipLabels = new Set([
    '库',
    '图片',
    '已排定',
    '自定义',
    '视频',
    '笔记本',
    '新建笔记本',
    '全部',
    'Library',
    'Images',
    'Scheduled',
    'Customize',
    'Videos',
    'Notebooks',
    'All',
  ])
  const out: string[] = []
  for (const n of nodes) {
    if (n.depth <= listNode.depth) continue
    if (n.role !== 'button') continue
    if (!n.label || skipLabels.has(n.label)) continue
    if (/按任务状态过滤对话|Filter/i.test(n.label)) continue
    out.push(n.label)
  }
  return out
}

const SIDEBAR_SKIP_LABELS = new Set([
  '库',
  '图片',
  '已排定',
  '自定义',
  '视频',
  '笔记本',
  '新建笔记本',
  '全部',
  'Library',
  'Images',
  'Scheduled',
  'Customize',
  'Videos',
  'Notebooks',
  'All',
])

export function findSelectedSidebarConversation(nodes: AxNode[]): string | null {
  const listNode = nodes.find(
    (n) => (n.role === '列表' || n.role === 'list') && /边栏|sidebar/i.test(n.label),
  )
  if (!listNode) return null
  for (const n of nodes) {
    if (n.depth <= listNode.depth) continue
    if (n.role !== 'button' || !n.selected) continue
    const label = n.label.trim()
    if (!label || SIDEBAR_SKIP_LABELS.has(label)) continue
    if (/按任务状态过滤对话|Filter|发起新对话|New chat/i.test(label)) continue
    return normalizeSidebarTitle(label)
  }
  return null
}

function isPlaceholderChatTitle(title: string | null): boolean {
  if (!title) return true
  const t = title.trim()
  return (
    !t ||
    t === '新对话' ||
    /^New chat$/i.test(t) ||
    /^读\s+\.gemini-bridge\//.test(t) ||
    /^项目工作目录是/.test(t)
  )
}

export interface DetectedConfirmation {
  kind: 'backup_continue' | 'folder_access' | 'tool_confirmation' | 'unknown'
  title: string
  toolName: string | null
  button: AxNode
  denyButton: AxNode | null
}

function isDescendantOf(nodes: AxNode[], candidateIndex: number, ancestorIndex: number): boolean {
  const byIdx = new Map<number, AxNode>()
  for (const n of nodes) byIdx.set(n.index, n)
  let cur = byIdx.get(candidateIndex)
  let hops = 0
  while (cur && cur.parentIndex !== null && hops < 16) {
    if (cur.parentIndex === ancestorIndex) return true
    cur = byIdx.get(cur.parentIndex)
    hops += 1
  }
  return false
}

export function findDetectedConfirmation(nodes: AxNode[]): DetectedConfirmation | null {
  const byIdx = new Map<number, AxNode>()
  for (const n of nodes) byIdx.set(n.index, n)

  // 1. Check tool confirmation prompt ("要运行“...”吗？" / "Do you want to run \"...\"?")
  for (const node of nodes) {
    if (node.role !== 'text' && node.role !== 'heading') continue
    const toolName = extractToolConfirmationName(node.label) ?? extractToolConfirmationName(node.value ?? '')
    if (!toolName) continue

    let ancestorIdx = node.parentIndex
    for (let hop = 0; hop < 4 && ancestorIdx !== null; hop++) {
      const container = byIdx.get(ancestorIdx)
      if (!container) break
      if (container.role === 'standard window') break
      const buttons = nodes.filter(
        (b) =>
          b.role === 'button' &&
          !b.disabled &&
          ALLOW_LABELS.test(b.label) &&
          isDescendantOf(nodes, b.index, container.index),
      )
      if (buttons.length === 1) {
        const denyButtons = nodes.filter(
          (b) =>
            b.role === 'button' &&
            !b.disabled &&
            DENY_LABELS.test(b.label) &&
            isDescendantOf(nodes, b.index, container.index),
        )
        return {
          kind: 'tool_confirmation',
          title: node.label || node.value || `运行 ${toolName}`,
          toolName,
          button: buttons[0],
          denyButton: denyButtons.length === 1 ? denyButtons[0] : null,
        }
      }
      if (buttons.length > 1) {
        return null
      }
      ancestorIdx = container.parentIndex
    }
  }

  // 1b. Check folder access confirmation prompt ("要授予对“...”的访问权限吗？")
  for (const node of nodes) {
    if (node.role !== 'text' && node.role !== 'heading') continue
    const folderName =
      extractFolderAccessName(node.label) ?? extractFolderAccessName(node.value ?? '')
    if (!folderName) continue

    let ancestorIdx = node.parentIndex
    for (let hop = 0; hop < 4 && ancestorIdx !== null; hop++) {
      const container = byIdx.get(ancestorIdx)
      if (!container) break
      if (container.role === 'standard window') break
      const buttons = nodes.filter(
        (b) =>
          b.role === 'button' &&
          !b.disabled &&
          ALLOW_LABELS.test(b.label) &&
          isDescendantOf(nodes, b.index, container.index),
      )
      if (buttons.length === 1) {
        const denyButtons = nodes.filter(
          (b) =>
            b.role === 'button' &&
            !b.disabled &&
            DENY_LABELS.test(b.label) &&
            isDescendantOf(nodes, b.index, container.index),
        )
        return {
          kind: 'folder_access',
          title: stripBidiMarks(node.label || node.value || `访问目录 ${folderName}`).trim(),
          toolName: folderName,
          button: buttons[0],
          denyButton: denyButtons.length === 1 ? denyButtons[0] : null,
        }
      }
      if (buttons.length > 1) {
        return null
      }
      ancestorIdx = container.parentIndex
    }
  }

  // 2. Check backup limit continue card
  for (const node of nodes) {
    if (node.role !== 'text' && node.role !== 'heading' && node.role !== 'group') continue
    const text = `${node.label} ${node.value ?? ''}`
    if (!isBackupLimitText(text)) continue

    let ancestorIdx = node.parentIndex
    for (let hop = 0; hop < 4 && ancestorIdx !== null; hop++) {
      const container = byIdx.get(ancestorIdx)
      if (!container) break
      if (container.role === 'standard window') break
      const buttons = nodes.filter(
        (b) =>
          b.role === 'button' &&
          !b.disabled &&
          CONTINUE_LABELS.test(b.label) &&
          isDescendantOf(nodes, b.index, container.index),
      )
      if (buttons.length === 1) {
        const denyButtons = nodes.filter(
          (b) =>
            b.role === 'button' &&
            !b.disabled &&
            DENY_LABELS.test(b.label) &&
            isDescendantOf(nodes, b.index, container.index),
        )
        return {
          kind: 'backup_continue',
          title: node.label || '无法完成备份，是否继续',
          toolName: 'backup_continue',
          button: buttons[0],
          denyButton: denyButtons.length === 1 ? denyButtons[0] : null,
        }
      }
      ancestorIdx = container.parentIndex
    }
  }

  // 3. Any other card with one 允许 and one 取消. What it asks is not known here, so its own words are the title.
  const buttonsIn = (container: AxNode, labels: RegExp) =>
    nodes.filter(
      (b) => b.role === 'button' && !b.disabled && labels.test(b.label) && isDescendantOf(nodes, b.index, container.index),
    )
  for (const allow of nodes) {
    if (allow.role !== 'button' || allow.disabled || !ALLOW_LABELS.test(allow.label)) continue
    let container = byIdx.get(allow.parentIndex ?? -1)
    for (let hop = 0; hop < 4 && container && !BEYOND_A_CARD.has(container.role); hop++) {
      const { index } = container
      const denyButtons = buttonsIn(container, DENY_LABELS)
      if (denyButtons.length > 1 || buttonsIn(container, ALLOW_LABELS).length > 1) break
      if (denyButtons.length === 1) {
        const words = nodes
          .filter((n) => (n.role === 'heading' || n.role === 'text') && isDescendantOf(nodes, n.index, index))
          .map((n) => stripBidiMarks(n.label || n.value || '').trim())
        return {
          kind: 'unknown',
          title: [...new Set(words)].join(' ').trim() || container.label,
          toolName: null,
          button: allow,
          denyButton: denyButtons[0],
        }
      }
      container = byIdx.get(container.parentIndex ?? -1)
    }
  }

  return null
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface WindowRead {
  ok: boolean
  nodes: AxNode[]
  error?: string
}

interface ShownConversation extends WindowRead {
  /** Conversations with the title were looked at and none is the task's. */
  onlyOthers?: boolean
}

export class GeminiAppDriver implements AppDriver {
  readonly computer: OrcaComputerRunner
  readonly sleep: (ms: number) => Promise<void>
  private readonly stateDir: string | undefined
  private readonly useFileLock: boolean
  private localQueue: Promise<unknown> = Promise.resolve()

  constructor(options?: {
    computer?: OrcaComputerRunner
    sleep?: (ms: number) => Promise<void>
    stateDir?: string
  }) {
    this.computer = options?.computer ?? new OrcaComputerClient()
    this.sleep = options?.sleep ?? defaultSleep
    this.stateDir = options?.stateDir
    this.useFileLock = !options?.computer || options?.stateDir !== undefined
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.useFileLock) {
      return withLock('gemini-app-ui', fn, {
        stateDir: this.stateDir,
        label: 'gemini-app-ui',
        timeoutMs: 60_000,
      })
    }
    const next = this.localQueue.then(fn, fn)
    this.localQueue = next.catch(() => {})
    return next
  }

  private async ensureSnapshot(): Promise<WindowRead> {
    let state = await this.computer.getAppState(APP_NAME)
    if (!state.ok) {
      const launched = await this.computer.launchAppBackground(APP_NAME)
      if (!launched.ok) {
        return { ok: false, nodes: [], error: launched.error ?? '无法后台启动 Gemini.app' }
      }
      await this.sleep(1800)
      state = await this.computer.getAppState(APP_NAME)
    }
    if (!state.ok || !state.snapshot) {
      return { ok: false, nodes: [], error: state.error ?? '无法读取 Gemini.app 界面状态' }
    }
    return { ok: true, nodes: state.snapshot.nodes }
  }

  /** Sets the position itself: `orca computer scroll` first drags a list that is not at its top 1.6 pages down. */
  private async moveSidebar(position: AxNode, to: number): Promise<WindowRead> {
    await this.computer.setValue(APP_NAME, position.index, String(to))
    await this.sleep(250)
    return this.ensureSnapshot()
  }

  private async moveSidebarToTop(nodes: AxNode[]): Promise<WindowRead> {
    let snap: WindowRead = { ok: true, nodes }
    for (let attempt = 0; attempt < 3; attempt++) {
      const position = findSidebarPosition(snap.nodes)
      // The top often reads as something like 1.19e-07.
      if (!position || Number(position.label) < 0.001) break
      snap = await this.moveSidebar(position, 0)
    }
    return snap
  }

  /**
   * Shows the conversation of `taskId`; `ok` means it is on screen. The title only picks the sidebar rows worth
   * opening, the task folder named in the conversation decides. `taskId` is null for the first message into a
   * "Bridge Slot N" conversation: that one has nothing but its title, which then has to be unique.
   */
  private async showConversation(title: string | null, taskId: string | null): Promise<ShownConversation> {
    const found = await this.searchConversation(title, taskId)
    // `ask` reads pending approvals off the sidebar without scrolling it, and the latest tasks are at its top.
    const snap = await this.moveSidebarToTop(found.nodes)
    if (!snap.ok) return snap
    if (found.ok && taskId && !isTaskConversationOpen(snap.nodes, taskId)) {
      return { ok: false, nodes: snap.nodes, error: `当前窗口不是任务 ${taskId} 的对话` }
    }
    return { ...found, nodes: snap.nodes }
  }

  private async searchConversation(title: string | null, taskId: string | null): Promise<ShownConversation> {
    const isShown = (nodes: AxNode[]): boolean =>
      taskId ? isTaskConversationOpen(nodes, taskId) : isSlotConversationSelected(nodes, title)

    let snap = await this.ensureSnapshot()
    if (!snap.ok || isShown(snap.nodes)) return snap
    if (!title) return { ok: false, nodes: snap.nodes, error: `当前窗口不是任务 ${taskId} 的对话` }

    // Make sure sidebar is open if we can't see the list
    if (!findSidebarScrollArea(snap.nodes)) {
      const toggle = findSidebarToggleButton(snap.nodes)
      if (toggle) {
        await this.computer.click(APP_NAME, toggle.index)
        await this.sleep(400)
        snap = await this.ensureSnapshot()
        if (!snap.ok) return snap
      }
    }

    snap = await this.moveSidebarToTop(snap.nodes)
    if (!snap.ok) return snap

    // Rows are told apart by their place: scrolling hands the number of one to another.
    let onlyOthers = false
    let firstNew = 0
    let at = 0
    let step = 0.1
    let moves = 0
    while (true) {
      for (let place = firstNew; place < listSidebarButtons(snap.nodes).length; place++) {
        const rows = findSidebarConversationButtons(snap.nodes, title)
        if (!taskId && rows.length > 1) {
          return {
            ok: false,
            nodes: snap.nodes,
            error: `侧边栏有 ${rows.length} 条名为「${title}」的对话，无法确定用哪一条；请在 Gemini.app 里只留一条叫这个名字，再重新派发`,
          }
        }
        const row = listSidebarButtons(snap.nodes)[place]
        if (!rows.includes(row)) continue
        onlyOthers = true
        if (row.selected) {
          if (hasMessages(snap.nodes)) continue
        } else {
          // The result is not used: clicking a row marked 准备就绪 reports a failure although it opens.
          await this.computer.click(APP_NAME, row.index)
        }
        for (let wait = 0; wait < 5; wait++) {
          await this.sleep(400)
          snap = await this.ensureSnapshot()
          if (!snap.ok || isShown(snap.nodes)) return snap
          if (hasMessages(snap.nodes)) break
        }
        if (!taskId) {
          return { ok: false, nodes: snap.nodes, error: `未能确认切换到槽位对话「${title}」` }
        }
      }

      // Go on by nearly a view. How far that is depends on the number of conversations, so it is measured.
      const seen = listSidebarButtons(snap.nodes)
      let connected = false
      while (!connected && at < 0.999 && moves < 20) {
        const position = findSidebarPosition(snap.nodes)
        if (!position) break
        moves += 1
        snap = await this.moveSidebar(position, Math.min(1, at + step))
        if (!snap.ok) return snap
        const shared = countSharedRows(seen, listSidebarButtons(snap.nodes))
        // Without two rows in common, some in between may have been passed over.
        connected = shared.some((count) => count >= 2)
        if (connected) {
          // Read, not computed: Gemini adds older conversations when the end comes into view.
          at = Number(findSidebarPosition(snap.nodes)?.label ?? 1)
          firstNew = shared[0]
          if (shared.length === 1) step *= (seen.length - 3) / Math.max(1, seen.length - firstNew)
        } else {
          step /= 2
        }
      }
      if (!connected) break
    }

    return {
      ok: false,
      nodes: snap.nodes,
      onlyOthers,
      error: onlyOthers
        ? `名为「${title}」的对话里没有找到任务 ${taskId}，没有操作任何对话`
        : `在 Gemini.app 侧边栏未找到槽位对话「${title}」，请先运行 prepare-slots 或手动重建槽位`,
    }
  }

  async dispatch(input: AppDispatchInput): Promise<AppDispatchOutput> {
    return this.runExclusive(async () => {
      if (input.isFollowup && !input.slot.convTitle) {
        return { ok: false, error: '原 App 槽位未绑定对话标题，拒绝在未绑定对话中追问' }
      }

      let snap = input.slot.convTitle
        ? await this.showConversation(input.slot.convTitle, input.isFollowup ? input.taskId : null)
        : await this.ensureSnapshot()
      if (!snap.ok) {
        return { ok: false, error: snap.error }
      }

      // Never send a new unbound task into whatever private chat happens to be open.
      if (!input.slot.convTitle && !input.isFollowup) {
        const newChatBtn = findNewChatButton(snap.nodes)
        if (!newChatBtn) {
          return {
            ok: false,
            error: '未找到「发起新对话」按钮，为防误发到当前私聊已中止派发',
          }
        }
        if (!newChatBtn.selected) {
          const clickNew = await this.computer.click(APP_NAME, newChatBtn.index)
          if (!clickNew.ok) {
            return { ok: false, error: clickNew.error ?? '无法在 Gemini.app 发起新对话' }
          }
          await this.sleep(450)
          snap = await this.ensureSnapshot()
          if (!snap.ok) {
            return { ok: false, error: snap.error }
          }
        }
      }

      // Switch to Task mode if the mode switcher is visible and not already selected
      const taskBtn = findTaskModeButton(snap.nodes)
      if (taskBtn && !taskBtn.selected) {
        const clickTask = await this.computer.click(APP_NAME, taskBtn.index)
        if (!clickTask.ok) {
          return { ok: false, error: clickTask.error ?? '切换 Gemini.app 到任务模式失败' }
        }
        await this.sleep(450)
        snap = await this.ensureSnapshot()
        if (!snap.ok) {
          return { ok: false, error: snap.error }
        }
      }

      const composer = findComposerTextArea(snap.nodes)
      if (!composer) {
        return { ok: false, error: '未在 Gemini.app 中找到可写入的任务输入框' }
      }

      const setRes = await this.computer.setValue(APP_NAME, composer.index, input.prompt)
      if (!setRes.ok) {
        return { ok: false, error: setRes.error ?? '向 Gemini.app 输入框写入提示词失败' }
      }

      await this.sleep(300)
      const afterWrite = await this.ensureSnapshot()
      if (!afterWrite.ok) {
        return { ok: false, error: afterWrite.error }
      }

      const sendBtn = findSendButton(afterWrite.nodes)
      if (!sendBtn) {
        return { ok: false, error: '写入提示词后未找到可用的发送按钮' }
      }

      // Capture sidebar titles before sending so unbound dispatches can bind the new chat title.
      const captureNewTitle = !input.slot.convTitle && !input.isFollowup
      const beforeTitles = captureNewTitle ? new Set(listSidebarConversations(snap.nodes)) : null

      // Single send click ONLY: never double-click to avoid duplicate task execution.
      const sendClick = await this.computer.click(APP_NAME, sendBtn.index)
      if (!sendClick.ok) {
        return {
          ok: false,
          maybeSent: true,
          error: `发送点击返回异常：${sendClick.error ?? '未知错误'}`,
        }
      }

      // Verify submitted: either stop button appeared or composer cleared/changed.
      let submitted = false
      let lastCheckNodes: AxNode[] = []
      for (let i = 0; i < 6; i++) {
        await this.sleep(400)
        const check = await this.ensureSnapshot()
        if (!check.ok) continue
        lastCheckNodes = check.nodes
        if (findStopButton(check.nodes)) {
          submitted = true
          break
        }
        const ta = findComposerTextArea(check.nodes)
        if (!ta || isComposerEmpty(check.nodes, ta)) {
          submitted = true
          break
        }
      }

      if (!submitted) {
        return {
          ok: false,
          maybeSent: true,
          error: '已点击发送，但没有看到输入框清空或停止按钮',
        }
      }

      let detectedTitle: string | null = null
      if (captureNewTitle && beforeTitles) {
        const pickTitle = (nodes: AxNode[]): string | null => {
          const winTitle = extractWindowConversationTitle(nodes)
          if (winTitle) return winTitle
          const selected = findSelectedSidebarConversation(nodes)
          if (selected && !isPlaceholderChatTitle(selected)) return selected
          const added = listSidebarConversations(nodes).find(
            (t) => !beforeTitles.has(t) && !isPlaceholderChatTitle(t),
          )
          if (added) {
            const cleaned = normalizeSidebarTitle(added)
            if (!isPlaceholderChatTitle(cleaned)) return cleaned
          }
          return null
        }
        detectedTitle = pickTitle(lastCheckNodes)
        for (let i = 0; i < 6 && !detectedTitle; i++) {
          await this.sleep(500)
          const extra = await this.ensureSnapshot()
          if (extra.ok) {
            detectedTitle = pickTitle(extra.nodes)
          }
        }
      }

      return {
        ok: true,
        convId: input.slot.convId,
        convTitle: detectedTitle ?? input.slot.convTitle,
      }
    })
  }

  async poll(
    slot: SlotRecord,
    permission: PermissionLevel,
    projectDir?: string | null,
  ): Promise<AppPollOutput> {
    return this.runExclusive(async () => {
      const lang = loadConfig(this.stateDir).language
      const isEn = lang === 'en'
      const taskId = slot.currentTaskId
      if (!taskId) {
        const snap = await this.ensureSnapshot()
        if (!snap.ok) {
          return {
            reachable: false,
            busy: false,
            needsApproval: false,
            error: snap.error ?? (isEn ? 'Unable to connect to Gemini.app' : '无法连接 Gemini.app'),
          }
        }
        const confirmation = findDetectedConfirmation(snap.nodes)
        if (confirmation) {
          return {
            reachable: true,
            busy: true,
            needsApproval: true,
            approvalPrompt: confirmation.title,
            approvalReason: isEn
              ? 'App slot is not bound to a specific conversation; cannot verify confirmation ownership, handed off for manual approval'
              : '当前 App 槽位未绑定具体对话，无法确认弹窗归属，已转人工处理',
          }
        }
        return {
          reachable: true,
          busy: Boolean(findStopButton(snap.nodes)),
          needsApproval: false,
          error: null,
        }
      }

      if (permission === 'ask' && slot.convTitle) {
        const peek = await this.ensureSnapshot()
        if (!peek.ok) {
          return {
            reachable: false,
            busy: true,
            needsApproval: false,
            error: peek.error ?? null,
          }
        }
        if (!isTaskConversationOpen(peek.nodes, taskId)) {
          const rows = findSidebarConversationButtons(peek.nodes, slot.convTitle)
          if (rows.length === 0) {
            return {
              reachable: false,
              busy: true,
              needsApproval: false,
              error: null,
            }
          }
          const waiting = rows.some(
            (row) => !row.selected && /[，,]\s*(?:需要注意|Needs attention)$/i.test(row.label),
          )
          // The window stays where it is unless the title is known to repeat and the sidebar cannot tell whose
          // approval is pending: the row on screen is not this task's, or one of several rows is waiting.
          const mustOpen = rows.length === 1 ? rows[0].selected : waiting
          if (!mustOpen && waiting) {
            // Only the title was read here, so the text must not claim more once the title is known to repeat.
            const repeated =
              !isPinnedAppSlotTitle(slot.convTitle) &&
              loadTasks(this.stateDir, 0).some(
                (t) => t.target === 'app' && t.id !== taskId && t.convTitle === slot.convTitle,
              )
            const prompt = isEn
              ? `Conversation "${slot.convTitle}" is waiting for manual approval`
              : `对话「${slot.convTitle}」等待人工确认`
            const repeatedPrompt = isEn
              ? 'A conversation with the same title is waiting for approval. Check in Gemini which one it is.'
              : '有同名对话在等授权，请到 Gemini 里确认是哪一个'
            return {
              reachable: true,
              busy: true,
              needsApproval: true,
              convTitle: slot.convTitle,
              approvalPrompt: repeated ? repeatedPrompt : prompt,
              approvalReason: isEn
                ? 'Permission is set to Ask; please confirm this action in Gemini.app'
                : '当前权限为「请求批准」，请在 Gemini.app 中确认操作',
            }
          }
          if (!mustOpen) {
            return {
              reachable: true,
              busy: true,
              needsApproval: false,
              convTitle: slot.convTitle,
              error: null,
            }
          }
        }
      }

      const snap = await this.showConversation(slot.convTitle, taskId)
      if (!snap.ok) {
        return {
          reachable: false,
          busy: true,
          needsApproval: false,
          error: snap.error ?? null,
        }
      }

      const observedTitle =
        extractWindowConversationTitle(snap.nodes) ?? findSelectedSidebarConversation(snap.nodes)
      const validTitle = observedTitle && !isPlaceholderChatTitle(observedTitle) ? observedTitle : null

      const confirmation = findDetectedConfirmation(snap.nodes)
      if (confirmation) {
        const allowedFolderNames: string[] = []
        const targetDir = (projectDir || slot.mountDir || '').trim().replace(/\/+$/, '')
        if (targetDir) {
          allowedFolderNames.push(path.basename(targetDir))
        }
        const decision = evaluateConfirmationPolicy(
          permission,
          confirmation.kind,
          confirmation.toolName,
          allowedFolderNames,
          lang,
        )
        if (decision.allow) {
          const clickRes = await this.computer.click(APP_NAME, confirmation.button.index)
          if (clickRes.ok) {
            return {
              reachable: true,
              busy: true,
              needsApproval: false,
              convTitle: validTitle,
              autoAllowedAction: `${confirmation.title}（${decision.reason}）`,
            }
          }
        }
        return {
          reachable: true,
          busy: true,
          needsApproval: true,
          convTitle: validTitle,
          approvalPrompt: confirmation.title,
          approvalReason: decision.reason,
        }
      }

      const stopBtn = findStopButton(snap.nodes)
      return {
        reachable: true,
        busy: Boolean(stopBtn),
        needsApproval: false,
        convTitle: validTitle,
        error: null,
      }
    })
  }

  async stopTask(slot: SlotRecord): Promise<boolean> {
    return this.runExclusive(async () => {
      if (!slot.currentTaskId) return false
      // What was pressed does not count, only a conversation of the task that shows neither a card nor 停止.
      let quietReads = 1
      for (let i = 0; i < 15; i++) {
        const snap = await this.showConversation(slot.convTitle, slot.currentTaskId)
        if (!snap.ok) return false
        const confirmation = findDetectedConfirmation(snap.nodes)
        const button = confirmation?.denyButton ?? findStopButton(snap.nodes)
        if (button) {
          await this.computer.click(APP_NAME, button.index)
          // The reply goes on about 1.5 s after its card was refused.
          quietReads = confirmation ? 5 : 1
        } else {
          if (confirmation) return false
          quietReads -= 1
          if (quietReads === 0) return true
        }
        await this.sleep(400)
      }
      return false
    })
  }

  async focusWindow(
    convTitle?: string | null,
    taskId?: string | null,
  ): Promise<{ ok: boolean; error?: string }> {
    const res = await this.computer.launchAppActivate(APP_NAME)
    let activated = res.ok
    if (!activated) {
      try {
        await execFileAsync('/usr/bin/open', ['-a', '/Applications/Gemini.app'])
        activated = true
      } catch (err) {
        return { ok: false, error: res.error ?? (err instanceof Error ? err.message : String(err)) }
      }
    }
    if (convTitle?.trim() && taskId) {
      try {
        const shown = await this.runExclusive(() => this.showConversation(convTitle.trim(), taskId))
        if (shown.onlyOthers) return { ok: false, error: shown.error }
      } catch {
        // best-effort conversation selection; window activation already succeeded
      }
    }
    return { ok: true }
  }

  async prepareSlot(slotIndex: number, mountDir: string): Promise<AppPrepareSlotOutput> {
    return this.runExclusive(async () => {
      const snap = await this.ensureSnapshot()
      if (!snap.ok) return { ok: false, error: snap.error }

      const desiredTitle = `Bridge Slot ${slotIndex}`
      const existing = findSidebarConversationButton(snap.nodes, desiredTitle)
      if (existing) {
        return { ok: true, convTitle: desiredTitle }
      }

      const newChatBtn = findNewChatButton(snap.nodes)
      if (newChatBtn) {
        await this.computer.click(APP_NAME, newChatBtn.index)
        await this.sleep(400)
      }
      const refreshed = await this.ensureSnapshot()
      const taskBtn = refreshed.ok ? findTaskModeButton(refreshed.nodes) : null
      if (taskBtn && !taskBtn.selected) {
        await this.computer.click(APP_NAME, taskBtn.index)
        await this.sleep(400)
      }

      return {
        ok: false,
        error:
          `orca computer 不暴露 macOS 顶部菜单与文件夹弹出菜单。请先在 Gemini.app 任务模式中手动挂载「${mountDir}」并将该对话重命名为「${desiredTitle}」，随后再派发任务。`,
      }
    })
  }
}
