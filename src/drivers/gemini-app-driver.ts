import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { loadConfig } from '../core/config.ts'
import { withLock } from '../core/lock.ts'
import { evaluateConfirmationPolicy } from '../core/orchestrator.ts'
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
const CONTINUE_LABELS = /^(?:继续|Continue)(?:[，,].*)?$/i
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

export function normalizeSidebarTitle(label: string): string {
  return label
    .trim()
    .replace(
      /[，,]\s*(?:进行中|需要注意|已完成|已暂停|等待中|In progress|Needs attention|Completed)$/i,
      '',
    )
    .replace(/^[“"「『]([^”"」』]+)[”"」』]$/, '$1')
    .trim()
}

export function findSidebarConversationButton(nodes: AxNode[], title: string): AxNode | null {
  const wanted = normalizeSidebarTitle(title)
  if (!wanted) return null
  const sidebarList = nodes.find(
    (n) => (n.role === '列表' || n.role === 'list') && /边栏|sidebar/i.test(n.label),
  )
  const scopedMatches = sidebarList
    ? nodes.filter(
        (n) =>
          n.role === 'button' &&
          n.depth > sidebarList.depth &&
          normalizeSidebarTitle(n.label) === wanted,
      )
    : []
  if (scopedMatches.length === 1) return scopedMatches[0]
  if (scopedMatches.length > 1) return null
  const exactMatches = nodes.filter(
    (n) => n.role === 'button' && normalizeSidebarTitle(n.label) === wanted,
  )
  return exactMatches.length === 1 ? exactMatches[0] : null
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

export function isSlotConversationActive(
  nodes: AxNode[],
  slot: Pick<SlotRecord, 'convTitle' | 'currentTaskId'>,
): boolean {
  if (slot.convTitle && isSlotConversationSelected(nodes, slot.convTitle)) {
    return true
  }
  if (slot.currentTaskId) {
    const needle = `.gemini-bridge/${slot.currentTaskId}/`
    const hasTaskHeading = nodes.some(
      (n) => (n.role === 'heading' || n.role === 'text') && `${n.label} ${n.value ?? ''}`.includes(needle),
    )
    if (hasTaskHeading) return true
  }
  return false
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
  kind: 'backup_continue' | 'folder_access' | 'tool_confirmation'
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

  return null
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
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

  private async ensureSnapshot(): Promise<{ ok: boolean; nodes: AxNode[]; error?: string }> {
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

  private async selectConversationIfConfigured(
    slot: SlotRecord,
  ): Promise<{ ok: boolean; nodes: AxNode[]; error?: string }> {
    let snap = await this.ensureSnapshot()
    if (!snap.ok) return snap

    if (!slot.convTitle) {
      return snap
    }

    // Fast path: already viewing the exact task conversation (immune to title rename / scroll).
    if (isSlotConversationActive(snap.nodes, slot)) {
      return snap
    }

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

    let targetBtn = findSidebarConversationButton(snap.nodes, slot.convTitle)
    if (!targetBtn) {
      const scrollArea = findSidebarScrollArea(snap.nodes)
      if (scrollArea) {
        for (let attempt = 0; attempt < 3 && !targetBtn; attempt++) {
          await this.computer.scroll(APP_NAME, scrollArea.index, 'up', 1)
          await this.sleep(200)
          snap = await this.ensureSnapshot()
          if (!snap.ok) return snap
          targetBtn = findSidebarConversationButton(snap.nodes, slot.convTitle)
        }
        for (let attempt = 0; attempt < 6 && !targetBtn; attempt++) {
          await this.computer.scroll(APP_NAME, scrollArea.index, 'down', 1)
          await this.sleep(250)
          snap = await this.ensureSnapshot()
          if (!snap.ok) return snap
          targetBtn = findSidebarConversationButton(snap.nodes, slot.convTitle)
        }
      }
    }

    if (!targetBtn) {
      return {
        ok: false,
        nodes: snap.nodes,
        error: `在 Gemini.app 侧边栏未找到槽位对话「${slot.convTitle}」，请先运行 prepare-slots 或手动重建槽位`,
      }
    }

    if (!targetBtn.selected) {
      const clickRes = await this.computer.click(APP_NAME, targetBtn.index)
      if (!clickRes.ok) {
        return { ok: false, nodes: snap.nodes, error: clickRes.error ?? '后台切换槽位对话失败' }
      }
      await this.sleep(400)
      snap = await this.ensureSnapshot()
      if (!snap.ok) return snap
      if (!isSlotConversationActive(snap.nodes, slot)) {
        return {
          ok: false,
          nodes: snap.nodes,
          error: `未能确认切换到槽位对话「${slot.convTitle}」`,
        }
      }
    }

    return snap
  }

  async dispatch(input: AppDispatchInput): Promise<AppDispatchOutput> {
    return this.runExclusive(async () => {
      if (input.isFollowup && !input.slot.convTitle) {
        return { ok: false, error: '原 App 槽位未绑定对话标题，拒绝在未绑定对话中追问' }
      }

      let snap = await this.selectConversationIfConfigured(input.slot)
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
          error: `发送点击返回异常（可能已发出，禁止自动重发）：${sendClick.error ?? '未知错误'}`,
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
          error: '已点击发送但未确认输入框清空或出现停止按钮（MAYBE_SENT），为防重复发送已停止重试',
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
      if (!slot.convTitle && !slot.currentTaskId) {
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
        if (!isSlotConversationActive(peek.nodes, slot)) {
          const sidebarBtn = findSidebarConversationButton(peek.nodes, slot.convTitle)
          if (!sidebarBtn) {
            return {
              reachable: false,
              busy: true,
              needsApproval: false,
              error: null,
            }
          }
          if (/[，,]\s*(?:需要注意|Needs attention)$/i.test(sidebarBtn.label)) {
            return {
              reachable: true,
              busy: true,
              needsApproval: true,
              convTitle: slot.convTitle,
              approvalPrompt: isEn
                ? `Conversation "${slot.convTitle}" is waiting for manual approval`
                : `对话「${slot.convTitle}」等待人工确认`,
              approvalReason: isEn
                ? 'Permission is set to Ask; please confirm this action in Gemini.app'
                : '当前权限为「请求批准」，请在 Gemini.app 中确认操作',
            }
          }
          return {
            reachable: true,
            busy: true,
            needsApproval: false,
            convTitle: slot.convTitle,
            error: null,
          }
        }
      }

      const snap = await this.selectConversationIfConfigured(slot)
      if (!snap.ok || !isSlotConversationActive(snap.nodes, slot)) {
        return {
          reachable: false,
          busy: true,
          needsApproval: false,
          error: snap.ok ? null : (snap.error ?? null),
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
      if (!slot.convTitle && !slot.currentTaskId) return false
      const snap = await this.selectConversationIfConfigured(slot)
      if (!snap.ok || !isSlotConversationActive(snap.nodes, slot)) {
        return false
      }
      const confirmation = findDetectedConfirmation(snap.nodes)
      if (confirmation?.denyButton) {
        await this.computer.click(APP_NAME, confirmation.denyButton.index)
        for (let i = 0; i < 5; i++) {
          await this.sleep(400)
          const next = await this.selectConversationIfConfigured(slot)
          if (!next.ok || !isSlotConversationActive(next.nodes, slot)) {
            break
          }
          const nextConfirm = findDetectedConfirmation(next.nodes)
          if (nextConfirm?.denyButton) {
            await this.computer.click(APP_NAME, nextConfirm.denyButton.index)
            continue
          }
          const stopBtn = findStopButton(next.nodes)
          if (stopBtn) {
            const clickRes = await this.computer.click(APP_NAME, stopBtn.index)
            return clickRes.ok
          }
        }
        return true
      }
      const stopBtn = findStopButton(snap.nodes)
      if (!stopBtn) return true
      const res = await this.computer.click(APP_NAME, stopBtn.index)
      return res.ok
    })
  }

  async focusWindow(convTitle?: string | null): Promise<{ ok: boolean; error?: string }> {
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
    if (convTitle && convTitle.trim()) {
      try {
        await this.runExclusive(() =>
          this.selectConversationIfConfigured({
            id: 'focus',
            target: 'app',
            index: 0,
            status: 'needs_approval',
            convTitle: convTitle.trim(),
            convId: null,
            mountDir: null,
            taskSpaceName: null,
            currentTaskId: null,
            leasePid: null,
            leaseStartedAt: null,
            lastError: null,
            updatedAt: 0,
          }),
        )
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
