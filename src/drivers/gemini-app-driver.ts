import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildAppInitialPrompt } from '../core/handoff.ts'
import type { BridgeLanguage } from '../core/i18n.ts'
import { withLock } from '../core/lock.ts'
import { evaluateConfirmationPolicy } from '../core/orchestrator.ts'
import { reasonText, type ReasonText } from '../core/reasons.ts'
import { isPinnedAppSlotTitle, loadTask, loadTasks } from '../core/store.ts'
import type { PermissionLevel, SlotRecord } from '../core/types.ts'
import type {
  AppDispatchInput,
  AppDispatchOutput,
  AppDriver,
  AppPollOutput,
  AppPrepareSlotOutput,
  StopOutcome,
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
const LIBRARY_LABELS = /^(?:库|Library)$/i
const SIDEBAR_TOGGLE_LABELS = /^(?:打开\/关闭边栏|Toggle sidebar|Show sidebar)$/i
const WAITING_MARK = /[，,]\s*(?:需要注意|Needs attention)$/i
/** Rows of conversations with something to stop. 准备就绪 is left out: opening those would mark them as read. */
const BUSY_MARK = /[，,]\s*(?:进行中|需要注意|In progress|Needs attention)$/i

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
  return listOtherButtons(nodes).find((n) => TASK_MODE_LABELS.test(n.label)) ?? null
}

export function findNewChatButton(nodes: AxNode[]): AxNode | null {
  return listOtherButtons(nodes).find((n) => NEW_CHAT_LABELS.test(n.label)) ?? null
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
    listOtherButtons(nodes).find(
      (n) =>
        !n.disabled &&
        (SEND_LABELS.test(n.label) ||
          (n.secondaryActions !== null && /\bsend\b|发送/i.test(n.secondaryActions))),
    ) ?? null
  )
}

export function findStopButton(nodes: AxNode[]): AxNode | null {
  return (
    listOtherButtons(nodes).find(
      (n) =>
        STOP_LABELS.test(n.label) ||
        (n.secondaryActions !== null && /\bstop\b|停止/i.test(n.secondaryActions)),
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

/** The top often reads as something like 1.19e-07. */
function isSidebarAtTop(nodes: AxNode[]): boolean {
  const position = findSidebarPosition(nodes)
  return !position || Number(position.label) < 0.001
}

/** All there is in the sidebar, top to bottom. Null without a sidebar in the tree. */
function readSidebar(nodes: AxNode[]): AxNode[] | null {
  const start = nodes.findIndex((n) => (n.role === '列表' || n.role === 'list') && /边栏|sidebar/i.test(n.label))
  if (start === -1) return null
  const rest = nodes.slice(start + 1)
  const end = rest.findIndex((n) => n.depth <= nodes[start].depth)
  return end === -1 ? rest : rest.slice(0, end)
}

/** The buttons in the sidebar, top to bottom. Without a sidebar in the tree, all there are. */
function listSidebarButtons(nodes: AxNode[]): AxNode[] {
  return (readSidebar(nodes) ?? nodes).filter((n) => n.role === 'button')
}

/**
 * The buttons that are not in the sidebar. Whatever is looked for by name is looked for here: a conversation may be
 * titled 任务, 提交 周报 or Stop the timer, and its row comes first in the tree.
 */
function listOtherButtons(nodes: AxNode[]): AxNode[] {
  const sidebar = new Set(readSidebar(nodes))
  return nodes.filter((n) => n.role === 'button' && !sidebar.has(n))
}

function readTitles(rows: AxNode[]): string[] {
  return rows.map((n) => normalizeSidebarTitle(n.label))
}

/**
 * How many rows at the end of one view of the sidebar can be the first ones of the next, fewest first. Repeated
 * titles allow for several answers.
 */
function countSharedRows(before: AxNode[], after: AxNode[]): number[] {
  const [upper, lower] = [before, after].map(readTitles)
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

/** With nothing in the input box there is no Send button. */
function isNewChat(nodes: AxNode[]): boolean {
  return Boolean(findNewChatButton(nodes)?.selected) && !findSendButton(nodes)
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

/**
 * The title of the task's conversation, or null as long as that is not certain: it has to be on screen, and window
 * and sidebar have to agree. Gemini names a conversation 2 to 20 seconds after the first message, and the bridge may
 * be in another one by then.
 */
function readTaskTitle(nodes: AxNode[], taskId: string): string | null {
  if (!isTaskConversationOpen(nodes, taskId)) return null
  const title = extractWindowConversationTitle(nodes)
  return title === findSelectedSidebarConversation(nodes) ? title : null
}

/** A row goes by the first message until Gemini has named it, and that message names the task. */
const UNNAMED_TASK_ROW = '.gemini-bridge/'

/** The rows that are or may be the task's, by its title or by its first message. */
function findTaskRows(nodes: AxNode[], title: string | null, taskId: string): AxNode[] {
  if (title) return findSidebarConversationButtons(nodes, title)
  return listSidebarButtons(nodes).filter((n) => n.label.includes(`${UNNAMED_TASK_ROW}${taskId}/`))
}

/** Rows with one of these marks that may be the task's. All of them count if none goes by its title. */
function findMarkedRows(nodes: AxNode[], title: string | null, taskId: string, mark: RegExp): AxNode[] {
  const own = findTaskRows(nodes, title, taskId)
  const rows = own.length > 0 ? own : listSidebarButtons(nodes).filter((n) => !n.label.includes(UNNAMED_TASK_ROW))
  return rows.filter((n) => mark.test(n.label))
}

/**
 * Which rows wait for approval, by title and place among the rows with that title. Empty when none does. Stays the
 * same whatever is on screen and however rows are numbered, and changes when one approval is given as another comes up.
 */
function describeWaiting(nodes: AxNode[], title: string | null, taskId: string): string {
  const titles = new Map(listSidebarButtons(nodes).map((n) => [n, normalizeSidebarTitle(n.label)]))
  const rows = findMarkedRows(nodes, title, taskId, WAITING_MARK).map((row) => {
    const same = [...titles.keys()].filter((n) => titles.get(n) === titles.get(row))
    return [titles.get(row), same.indexOf(row)]
  })
  return rows.length > 0 ? JSON.stringify(rows) : ''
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

export function findDetectedConfirmation(
  nodes: AxNode[],
  language: BridgeLanguage = 'zh',
): DetectedConfirmation | null {
  const byIdx = new Map<number, AxNode>()
  for (const n of nodes) byIdx.set(n.index, n)
  const allButtons = listOtherButtons(nodes)
  const buttonsIn = (container: AxNode, labels: RegExp) =>
    allButtons.filter((b) => !b.disabled && labels.test(b.label) && isDescendantOf(nodes, b.index, container.index))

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
      const buttons = buttonsIn(container, ALLOW_LABELS)
      if (buttons.length === 1) {
        const denyButtons = buttonsIn(container, DENY_LABELS)
        return {
          kind: 'tool_confirmation',
          title: node.label || node.value || toolName,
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
      const buttons = buttonsIn(container, ALLOW_LABELS)
      if (buttons.length === 1) {
        const denyButtons = buttonsIn(container, DENY_LABELS)
        return {
          kind: 'folder_access',
          title: stripBidiMarks(node.label || node.value || folderName).trim(),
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
      const buttons = buttonsIn(container, CONTINUE_LABELS)
      if (buttons.length === 1) {
        const denyButtons = buttonsIn(container, DENY_LABELS)
        return {
          kind: 'backup_continue',
          title: node.label || reasonText(language).confirmBackup,
          toolName: 'backup_continue',
          button: buttons[0],
          denyButton: denyButtons.length === 1 ? denyButtons[0] : null,
        }
      }
      ancestorIdx = container.parentIndex
    }
  }

  // 3. Any other card with one 允许 and one 取消. What it asks is not known here, so its own words are the title.
  for (const allow of allButtons) {
    if (allow.disabled || !ALLOW_LABELS.test(allow.label)) continue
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

/** A way down the sidebar: where it is, 0 to 1, by how much it goes on, and how many moves it may still take. */
interface SidebarWalk {
  at: number
  step: number
  movesLeft: number
  /**
   * Two views follow on each other if they have two rows in common. With many repeated titles that can be chance, so
   * a walk that has to be certain asks for half a view.
   */
  certain: boolean
}

interface ShownConversation extends WindowRead {
  /** Conversations that may be the task's were looked at and none is. */
  onlyOthers?: boolean
  /** One of them did not load, so it may still be the task's. */
  undecided?: boolean
}

export class GeminiAppDriver implements AppDriver {
  readonly computer: OrcaComputerRunner
  readonly sleep: (ms: number) => Promise<void>
  private readonly language: () => BridgeLanguage
  private readonly stateDir: string | undefined
  private readonly useFileLock: boolean
  private localQueue: Promise<unknown> = Promise.resolve()
  /**
   * What the last look at the waiting conversations showed, by task: what its own asks for, or null if none of them is
   * its own. Only holds while the same rows wait. Kept in memory, because the process that polls a task lives as long
   * as it.
   */
  private readonly lastLook = new Map<string, { waiting: string; result: AppPollOutput | null }>()
  /** Where the task's own row was among the others at the last poll, by task. Null once it was lost. */
  private readonly lastRow = new Map<string, { titles: string[]; place: number } | null>()

  /** `language` is asked each time there is something to say, so a change of the setting counts at once. */
  constructor(options?: {
    computer?: OrcaComputerRunner
    sleep?: (ms: number) => Promise<void>
    stateDir?: string
    language?: () => BridgeLanguage
  }) {
    this.language = options?.language ?? (() => 'zh')
    this.computer = options?.computer ?? new OrcaComputerClient(this.language)
    this.sleep = options?.sleep ?? defaultSleep
    this.stateDir = options?.stateDir
    this.useFileLock = !options?.computer || options?.stateDir !== undefined
  }

  private get text(): ReasonText {
    return reasonText(this.language())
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
        return { ok: false, nodes: [], error: launched.error ?? this.text.appNotStarted }
      }
      await this.sleep(1800)
      state = await this.computer.getAppState(APP_NAME)
    }
    if (!state.ok || !state.snapshot) {
      return { ok: false, nodes: [], error: state.error ?? this.text.appNotReadable }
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
      if (!position || isSidebarAtTop(snap.nodes)) break
      snap = await this.moveSidebar(position, 0)
    }
    return snap
  }

  /** Opens the sidebar if it is closed, and goes to its top. */
  private async startOfSidebar(nodes: AxNode[]): Promise<WindowRead> {
    let snap: WindowRead = { ok: true, nodes }
    const toggle = findSidebarScrollArea(nodes) ? null : findSidebarToggleButton(nodes)
    if (toggle) {
      await this.computer.click(APP_NAME, toggle.index)
      await this.sleep(400)
      snap = await this.ensureSnapshot()
      if (!snap.ok) return snap
    }
    return this.moveSidebarToTop(snap.nodes)
  }

  /**
   * Goes on by nearly a view. How far that is depends on the number of conversations, so it is measured. `shared` is
   * what countSharedRows() says of the two views, or null if there is no way on.
   */
  private async moveSidebarDown(
    nodes: AxNode[],
    walk: SidebarWalk,
  ): Promise<{ snap: WindowRead; shared: number[] | null }> {
    const seen = listSidebarButtons(nodes)
    const common = walk.certain ? Math.ceil(seen.length / 2) : 2
    let snap: WindowRead = { ok: true, nodes }
    while (walk.at < 0.999 && walk.movesLeft > 0) {
      const position = findSidebarPosition(snap.nodes)
      if (!position) break
      walk.movesLeft -= 1
      snap = await this.moveSidebar(position, Math.min(1, walk.at + walk.step))
      if (!snap.ok) break
      const shared = countSharedRows(seen, listSidebarButtons(snap.nodes))
      // With fewer rows in common, some in between may have been passed over.
      if (shared.some((count) => count >= common)) {
        // Read, not computed: Gemini adds older conversations when the end comes into view.
        walk.at = Number(findSidebarPosition(snap.nodes)?.label ?? 1)
        if (shared.length === 1) walk.step *= (seen.length - common - 1) / Math.max(1, seen.length - shared[0])
        return { snap, shared }
      }
      walk.step /= 2
    }
    return { snap, shared: null }
  }

  /**
   * Looks through the whole sidebar for a "Bridge Slot N", opening nothing, and leaves it at its top. Until a task has
   * sent its first message there, only the title tells that conversation from others, so `ok` means that no second one
   * has it. `at` is where the sidebar has to be to show its row, or null if there is none.
   */
  private async findSlotRow(title: string): Promise<WindowRead & { at: number | null }> {
    let snap = await this.ensureSnapshot()
    if (snap.ok) snap = await this.startOfSidebar(snap.nodes)
    // Up to some 900 conversations, for which it takes about a minute. The first step is short: if it went too far,
    // only the titles could tell, and they may all be the same.
    const walk: SidebarWalk = { at: 0, step: 0.02, movesLeft: 100, certain: true }
    // Have Gemini add all older conversations first: each time it does, every position means another place.
    for (let end = findSidebarPosition(snap.nodes); end && Number(end.label) < 0.999 && walk.movesLeft > 0; ) {
      walk.movesLeft -= 1
      snap = await this.moveSidebar(end, 1)
      end = findSidebarPosition(snap.nodes)
    }
    snap = snap.ok ? await this.moveSidebarToTop(snap.nodes) : snap

    const wanted = normalizeSidebarTitle(title)
    let at: number | null = null
    let count = 0
    let firstNew = 0
    while (snap.ok) {
      const rows = readTitles(listSidebarButtons(snap.nodes)).slice(firstNew)
      if (at === null && rows.includes(wanted)) at = walk.at
      count += rows.filter((row) => row === wanted).length
      const next = await this.moveSidebarDown(snap.nodes, walk)
      snap = next.snap
      if (!next.shared) break
      // The answer with most rows in common, so that a row in both views is counted once. Two rows never pass for one:
      // they would have to be further apart than the rows in common are many, and both together exceed a view.
      firstNew = next.shared[next.shared.length - 1]
    }
    const complete = findSidebarScrollArea(snap.nodes) && (walk.at >= 0.999 || !findSidebarPosition(snap.nodes))
    snap = snap.ok ? await this.moveSidebarToTop(snap.nodes) : snap
    if (!snap.ok) return { ...snap, at }

    let error: string | undefined
    if (count > 1) {
      error = this.text.appTitleRepeated(count, title)
    } else if (!complete) {
      error = this.text.appSidebarIncomplete(title)
    }
    return { ok: !error, nodes: snap.nodes, at, error }
  }

  /** Shows the conversation of a "Bridge Slot N" for the first message of a task. */
  private async showSlotConversation(title: string): Promise<WindowRead> {
    const found = await this.findSlotRow(title)
    if (!found.ok) return found
    if (found.at === null) {
      return { ok: false, nodes: found.nodes, error: this.text.appSlotConversationMissing(title) }
    }

    let snap: WindowRead = found
    const position = findSidebarPosition(snap.nodes)
    if (position && found.at > 0) snap = await this.moveSidebar(position, found.at)
    const row = findSidebarConversationButton(snap.nodes, title)
    // The result is not used: clicking a row marked 准备就绪 reports a failure although it opens.
    if (row && !row.selected) await this.computer.click(APP_NAME, row.index)
    for (let wait = 0; wait < 5 && snap.ok && !isSlotConversationSelected(snap.nodes, title); wait++) {
      await this.sleep(400)
      snap = await this.ensureSnapshot()
    }
    if (!snap.ok) return snap
    const shown = isSlotConversationSelected(snap.nodes, title)
    snap = await this.moveSidebarToTop(snap.nodes)
    return snap.ok && !shown ? { ok: false, nodes: snap.nodes, error: this.text.appSlotConversationNotShown(title) } : snap
  }

  /**
   * Shows the conversation of `taskId`; `ok` means it is on screen. The title only picks the sidebar rows worth
   * opening, the task folder named in the conversation decides. With a `mark` the rows at the top that have it are
   * tried: of those with the title, or of all when no row is known to be the task's.
   */
  private async showConversation(
    title: string | null,
    taskId: string,
    mark: RegExp | null = null,
  ): Promise<ShownConversation> {
    const found = await this.searchConversation(title, taskId, mark)
    // `ask` reads pending approvals off the sidebar without scrolling it, and the latest tasks are at its top.
    const snap = await this.moveSidebarToTop(found.nodes)
    if (!snap.ok) return snap
    if (found.ok && !isTaskConversationOpen(snap.nodes, taskId)) {
      return { ok: false, nodes: snap.nodes, error: this.text.appOtherConversation(taskId) }
    }
    return { ...found, nodes: snap.nodes }
  }

  private async searchConversation(
    title: string | null,
    taskId: string,
    mark: RegExp | null,
  ): Promise<ShownConversation> {
    let snap = await this.ensureSnapshot()
    if (!snap.ok || isTaskConversationOpen(snap.nodes, taskId)) return snap

    snap = await this.startOfSidebar(snap.nodes)
    if (!snap.ok) return snap

    // Rows are told apart by their place: scrolling hands the number of one to another.
    const walk: SidebarWalk = { at: 0, step: 0.1, movesLeft: 20, certain: false }
    let onlyOthers = false
    let undecided = false
    let firstNew = 0
    while (true) {
      for (let place = firstNew; place < listSidebarButtons(snap.nodes).length; place++) {
        const rows = mark ? findMarkedRows(snap.nodes, title, taskId, mark) : findTaskRows(snap.nodes, title, taskId)
        const row = listSidebarButtons(snap.nodes)[place]
        if (!rows.includes(row)) continue
        onlyOthers = true
        if (row.selected) {
          if (hasMessages(snap.nodes)) continue
        } else {
          // The result is not used: clicking a row marked 准备就绪 reports a failure although it opens.
          await this.computer.click(APP_NAME, row.index)
        }
        let loaded = false
        for (let wait = 0; wait < 5 && !loaded; wait++) {
          await this.sleep(400)
          snap = await this.ensureSnapshot()
          if (!snap.ok || isTaskConversationOpen(snap.nodes, taskId)) return snap
          loaded = Boolean(listSidebarButtons(snap.nodes)[place]?.selected) && hasMessages(snap.nodes)
        }
        if (!loaded) undecided = true
      }
      // Marks are only read at the top, where the latest conversations are.
      if (!title || mark) break

      const next = await this.moveSidebarDown(snap.nodes, walk)
      snap = next.snap
      if (!snap.ok) return snap
      if (!next.shared) break
      firstNew = next.shared[0]
    }

    let error = this.text.appConversationUntitled(taskId)
    if (title) {
      error = onlyOthers
        ? this.text.appTaskNotInConversation(title, taskId)
        : this.text.appSlotConversationMissing(title)
    }
    return { ok: false, nodes: snap.nodes, onlyOthers, undecided, error }
  }

  /** Takes what was written out of the input box again. Whether that worked is read from the window. */
  private async clearComposer(nodes: AxNode[]): Promise<boolean> {
    const written = findComposerTextArea(nodes)
    if (written) await this.computer.setValue(APP_NAME, written.index, '')
    await this.sleep(300)
    const after = await this.ensureSnapshot()
    const composer = findComposerTextArea(after.nodes)
    return after.ok && composer !== null && isComposerEmpty(after.nodes, composer)
  }

  /** What the click returns is not used, only what the window shows. */
  private async openNewChat(button: AxNode): Promise<WindowRead> {
    await this.computer.click(APP_NAME, button.index)
    let snap: WindowRead = { ok: true, nodes: [] }
    for (let wait = 0; wait < 5 && snap.ok && !isNewChat(snap.nodes); wait++) {
      await this.sleep(400)
      snap = await this.ensureSnapshot()
    }
    return snap
  }

  /**
   * Goes to a new chat over Library, whose row is above all conversations, and takes the message of the stopped task out
   * of the input box there. That comes last: nothing but the message tells that the window may still belong to the task,
   * and if something fails on the way, the next try has to know it as well.
   */
  private async leaveStoppedTask(nodes: AxNode[]): Promise<WindowRead> {
    let snap = await this.startOfSidebar(nodes)
    const library = readSidebar(snap.nodes)?.find((n) => n.role === 'button' && LIBRARY_LABELS.test(n.label))
    if (!snap.ok || !library) return snap
    await this.computer.click(APP_NAME, library.index)
    await this.sleep(400)
    snap = await this.ensureSnapshot()
    const newChat = findNewChatButton(snap.nodes)
    if (!snap.ok || !newChat || newChat.selected) return { ...snap, ok: false, error: snap.error ?? this.explainNoNewChat(snap.nodes) }
    snap = await this.openNewChat(newChat)
    if (!snap.ok || !this.holdsOwnMessage(snap.nodes)) return snap
    const isCleared = await this.clearComposer(snap.nodes)
    snap = await this.ensureSnapshot()
    return isCleared || !snap.ok ? snap : { ...snap, ok: false, error: this.explainNoNewChat(snap.nodes) }
  }

  /** For the user, when the window is not at a new chat. A text in the input box would be there again after a detour. */
  private explainNoNewChat(nodes: AxNode[]): string {
    const box = findComposerTextArea(nodes)
    return box && !isComposerEmpty(nodes, box) ? this.text.appTextInTheWay : this.text.appNewChatFailed
  }

  /** Whether the input box holds, word for word, what the bridge wrote for a task. Anything else may be the user's. */
  private holdsOwnMessage(nodes: AxNode[]): boolean {
    const box = findComposerTextArea(nodes)
    const text = nodes.find((n) => n.index === box?.parentIndex)?.value ?? ''
    const id = text.match(/\.gemini-bridge\/([\w-]+)\/brief\.md/)?.[1]
    const task = id ? loadTask(id, this.stateDir) : null
    if (!task?.projectDir) return false
    return text === buildAppInitialPrompt(task.projectDir, task.mountDir, task.id)
  }

  async dispatch(input: AppDispatchInput): Promise<AppDispatchOutput> {
    return this.runExclusive(async () => {
      // Another task may have had the window for a while.
      if (input.isWanted?.() === false) {
        await input.onUnsent?.()
        return { ok: false }
      }
      const { convTitle: title } = input.slot
      let snap: WindowRead
      if (input.isFollowup) snap = await this.showConversation(title, input.taskId)
      else snap = title ? await this.showSlotConversation(title) : await this.ensureSnapshot()
      if (!snap.ok) {
        return { ok: false, error: snap.error }
      }

      // Never send a new unbound task into whatever private chat happens to be open.
      if (!input.slot.convTitle && !input.isFollowup) {
        const newChatBtn = findNewChatButton(snap.nodes)
        if (!newChatBtn) {
          return {
            ok: false,
            error: this.text.appNoNewChatButton,
          }
        }
        if (!isNewChat(snap.nodes)) snap = await this.openNewChat(newChatBtn)
        // After a task was stopped within seconds that changes nothing. The button is selected already, the message is in
        // the input box again, and what is sent next may join that task.
        if (snap.ok && !isNewChat(snap.nodes) && this.holdsOwnMessage(snap.nodes)) {
          snap = await this.leaveStoppedTask(snap.nodes)
        }
        if (!snap.ok) {
          return { ok: false, error: snap.error }
        }
        if (!isNewChat(snap.nodes)) {
          return { ok: false, error: this.explainNoNewChat(snap.nodes) }
        }
      }

      // Switch to Task mode if the mode switcher is visible and not already selected
      const taskBtn = findTaskModeButton(snap.nodes)
      if (taskBtn && !taskBtn.selected) {
        const clickTask = await this.computer.click(APP_NAME, taskBtn.index)
        if (!clickTask.ok) {
          return { ok: false, error: clickTask.error ?? this.text.appTaskModeFailed }
        }
        await this.sleep(450)
        snap = await this.ensureSnapshot()
        if (!snap.ok) {
          return { ok: false, error: snap.error }
        }
      }

      const composer = findComposerTextArea(snap.nodes)
      if (!composer) {
        return { ok: false, error: this.text.appNoInputBox }
      }

      const setRes = await this.computer.setValue(APP_NAME, composer.index, input.prompt)
      if (!setRes.ok) {
        return { ok: false, error: setRes.error ?? this.text.appPromptNotEntered }
      }

      await this.sleep(300)
      const afterWrite = await this.ensureSnapshot()
      // From here to the click nothing else is waited for.
      if (input.isWanted?.() === false) {
        const isCleared = await this.clearComposer(afterWrite.nodes)
        await input.onUnsent?.(isCleared ? undefined : this.text.textLeft.app)
        return { ok: false }
      }
      if (!afterWrite.ok) {
        return { ok: false, error: afterWrite.error }
      }
      // The user may have opened a conversation of their own meanwhile.
      if (!title && !input.isFollowup && !findNewChatButton(afterWrite.nodes)?.selected) {
        return { ok: false, error: this.explainNoNewChat(afterWrite.nodes) }
      }

      const sendBtn = findSendButton(afterWrite.nodes)
      if (!sendBtn) {
        return { ok: false, error: this.text.appNoSendButton }
      }

      // Single send click ONLY: never double-click to avoid duplicate task execution.
      const sendClick = await this.computer.click(APP_NAME, sendBtn.index)
      if (!sendClick.ok) {
        return {
          ok: false,
          maybeSent: true,
          error: this.text.appSendClickFailed(sendClick.error),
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
          error: this.text.appSendUnconfirmed,
        }
      }

      // Not waited for any longer: a poll that has the conversation on screen reads the title as well.
      let convTitle = input.slot.convTitle ?? readTaskTitle(lastCheckNodes, input.taskId)
      for (let i = 0; i < 6 && !convTitle; i++) {
        await this.sleep(500)
        convTitle = readTaskTitle((await this.ensureSnapshot()).nodes, input.taskId)
      }

      return { ok: true, convId: input.slot.convId, convTitle }
    })
  }

  /**
   * Whether the task's own row is in view for certain, so that the marks in view speak for it as well. Its title does
   * not tell: another conversation in view may have the same, while the task's has gone out of view. But rows are
   * sorted by activity and go at the end, so the task's is still there if the last row known from the poll before was
   * below it. Once lost, only the conversation itself can tell again.
   */
  private isRowInView(nodes: AxNode[], taskId: string): boolean {
    if (findTaskRows(nodes, null, taskId).length > 0) return true
    const before = this.lastRow.get(taskId)
    if (!before || !isSidebarAtTop(nodes)) return false
    const titles = readTitles(listSidebarButtons(nodes))
    const own = before.titles[before.place]
    const last = titles.filter((title) => before.titles.includes(title)).at(-1)
    const inView =
      (titles.includes(own) || own.includes(UNNAMED_TASK_ROW)) &&
      last !== undefined &&
      before.titles.indexOf(last) > before.place
    if (!inView) this.lastRow.set(taskId, null)
    return inView
  }

  private noteRow(nodes: AxNode[], taskId: string, row: AxNode | undefined): void {
    const rows = listSidebarButtons(nodes)
    if (row) this.lastRow.set(taskId, { titles: readTitles(rows), place: rows.indexOf(row) })
  }

  /** While the same rows wait, the task's comes at the same rank among those with its title, wherever it has moved. */
  private followRow(nodes: AxNode[], taskId: string): void {
    const before = this.lastRow.get(taskId)
    if (!before || !this.isRowInView(nodes, taskId)) return
    const title = before.titles[before.place]
    const rank = before.titles.slice(0, before.place).filter((t) => t === title).length
    const same = listSidebarButtons(nodes).filter((n) => normalizeSidebarTitle(n.label) === title)
    this.noteRow(nodes, taskId, same[rank])
  }

  async poll(
    slot: SlotRecord,
    permission: PermissionLevel,
    projectDir?: string | null,
    lookInside = false,
  ): Promise<AppPollOutput> {
    return this.runExclusive(async () => {
      const lang = this.language()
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
        const confirmation = findDetectedConfirmation(snap.nodes, lang)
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

      const title = slot.convTitle
      const lost = (error?: string): AppPollOutput => ({
        reachable: false,
        busy: true,
        needsApproval: false,
        error: error ?? null,
      })
      const notWaiting: AppPollOutput = {
        reachable: true,
        busy: true,
        needsApproval: false,
        convTitle: title,
        error: null,
      }
      const readWaiting = (nodes: AxNode[], byTitle = title): string => {
        const waiting = describeWaiting(nodes, byTitle, taskId)
        return waiting && `${permission} ${waiting}`
      }
      // The task's row does not wait, if it is there. Otherwise nothing is known, and what was reported stays.
      const unmarked = (snap: WindowRead) => (this.isRowInView(snap.nodes, taskId) ? notWaiting : lost(snap.error))

      let snap: ShownConversation = await this.ensureSnapshot()
      if (!snap.ok) return lost(snap.error)

      if (lookInside && !isTaskConversationOpen(snap.nodes, taskId)) {
        snap = await this.showConversation(title, taskId, title ? null : BUSY_MARK)
        if (!snap.ok) return lost(snap.error)
      }

      if (!isTaskConversationOpen(snap.nodes, taskId)) {
        const rows = findTaskRows(snap.nodes, title, taskId)
        const last = this.lastLook.get(taskId)
        let waiting = readWaiting(snap.nodes)
        if (waiting && last?.waiting === waiting && last.result) {
          this.followRow(snap.nodes, taskId)
          return last.result
        }

        // Under `ask` nothing is pressed, so the window stays where it is as long as the sidebar has the answer.
        if (permission === 'ask' && rows.length === 1 && !rows[0].selected) {
          // Before anything is known of it, the only row with the title is taken for the task's.
          const isNew = !this.lastRow.has(taskId) && slot.status !== 'needs_approval'
          if (isNew || this.isRowInView(snap.nodes, taskId)) this.noteRow(snap.nodes, taskId, rows[0])
          if (!waiting) return unmarked(snap)
          // Only the row was read here, so the text must not claim more once the title is known to repeat.
          const rowTitle = title ?? normalizeSidebarTitle(rows[0].label)
          const repeated =
            !isPinnedAppSlotTitle(title) &&
            loadTasks(this.stateDir, 0).some((t) => t.target === 'app' && t.id !== taskId && t.convTitle === rowTitle)
          const prompt = isEn
            ? `Conversation "${rowTitle}" is waiting for manual approval`
            : `对话「${rowTitle}」等待人工确认`
          const repeatedPrompt = isEn
            ? 'A conversation with the same title is waiting for approval. Check in Gemini which one it is.'
            : '有同名对话在等授权，请到 Gemini 里确认是哪一个'
          return {
            reachable: true,
            busy: true,
            needsApproval: true,
            convTitle: title,
            approvalPrompt: repeated ? repeatedPrompt : prompt,
            approvalReason: isEn
              ? 'Permission is set to Ask; please confirm this action in Gemini.app'
              : '当前权限为「请求批准」，请在 Gemini.app 中确认操作',
          }
        }

        const byTitle = title !== null && (permission !== 'ask' || rows.length === 1)
        if (byTitle) {
          snap = await this.showConversation(title, taskId)
          if (!snap.ok && rows.length > 0) return lost(snap.error)
          waiting = readWaiting(snap.nodes)
        }
        // The title is unknown, not in the sidebar or not the only one: open what waits, and that once.
        if (!byTitle || !snap.ok) {
          if (!waiting) return unmarked(snap)
          if (last?.waiting === waiting) return last.result ?? unmarked(snap)
          snap = await this.showConversation(title, taskId, WAITING_MARK)
          if (!snap.ok) {
            // Not a result unless every one of them was seen and the same ones still wait.
            if (!snap.onlyOthers || snap.undecided || readWaiting(snap.nodes) !== waiting) return lost(snap.error)
            this.lastLook.set(taskId, { waiting, result: null })
            return unmarked(snap)
          }
        }
      }

      const validTitle = readTaskTitle(snap.nodes, taskId)
      const row = listSidebarButtons(snap.nodes).find((n) => n.selected)
      const marked = Boolean(row && WAITING_MARK.test(row.label))
      this.noteRow(snap.nodes, taskId, row)
      this.lastLook.delete(taskId)
      const remember = (result: AppPollOutput | null): void => {
        // Card and mark do not change in the same instant. Only what both say is kept.
        if (!row || marked !== Boolean(result)) return
        this.lastLook.set(taskId, { waiting: readWaiting(snap.nodes, validTitle ?? title), result })
      }

      const confirmation = findDetectedConfirmation(snap.nodes, lang)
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
              autoAllowedAction: this.text.autoAllowed(confirmation.title, decision.reason),
            }
          }
        }
        const result: AppPollOutput = {
          reachable: true,
          busy: true,
          needsApproval: true,
          convTitle: validTitle,
          approvalPrompt: confirmation.title,
          approvalReason: decision.reason,
        }
        remember(result)
        return result
      }

      remember(null)
      const stopBtn = findStopButton(snap.nodes)
      return {
        reachable: !marked,
        busy: Boolean(stopBtn),
        needsApproval: false,
        convTitle: validTitle,
        error: null,
      }
    })
  }

  async stopTask(slot: SlotRecord, isUnsent?: () => boolean): Promise<StopOutcome> {
    return this.runExclusive(async () => {
      if (isUnsent?.()) return 'not_sent'
      if (!slot.currentTaskId) return false
      // What was pressed does not count, only a conversation of the task that shows neither a card nor 停止.
      let quietReads = 1
      for (let i = 0; i < 15; i++) {
        const snap = await this.showConversation(slot.convTitle, slot.currentTaskId, slot.convTitle ? null : BUSY_MARK)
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
      const desiredTitle = `Bridge Slot ${slotIndex}`
      const snap = await this.findSlotRow(desiredTitle)
      if (!snap.ok) return { ok: false, error: snap.error }
      if (snap.at !== null) {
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
        error: this.text.appSlotNeedsHands(mountDir, desiredTitle),
      }
    })
  }
}
