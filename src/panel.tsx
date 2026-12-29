import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  files,
  Heading,
  IconButton,
  KeyValue,
  List,
  ListItem,
  Markdown,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Skeleton,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  update,
  type PanelContext,
} from 'orca'
import type {
  BridgeDoctorStatus,
  BridgePermission,
  BridgeSlotStatus,
  BridgeSlotView,
  BridgeStateView,
  BridgeTaskView,
} from './protocol.ts'

// Orca caps each rendered text prop at 16 KiB UTF-8 bytes and tree data at 512 KiB.
const MAX_CHUNK_BYTES = 12_000
const MAX_INLINE_CHUNKS = 4
const MAX_STREAM_CHUNKS = 24
const STREAM_PAGE_BYTES = 36_000
const STREAM_LIVE_MAX_BYTES = 64_000
const STREAM_WINDOW_MAX_BYTES = 200_000
const MAX_CACHED_RESULTS = 10

export function willNextPageReplaceWindow(
  chunksBytes: number,
  totalBytes: number,
  loadedBytes: number,
): boolean {
  const nextPageEst = Math.min(STREAM_PAGE_BYTES, Math.max(0, totalBytes - loadedBytes))
  return chunksBytes + nextPageEst > STREAM_WINDOW_MAX_BYTES
}

interface FenceState {
  mark: string
  header: string
}

interface ResultLoadState {
  status: 'loading' | 'loaded' | 'empty' | 'error'
  chunks: string[]
  chunksBytes: number
  loadedBytes: number
  windowStartOffset: number
  totalBytes: number
  totalChars: number
  hasMore: boolean
  loadingMore: boolean
  truncated: boolean
  trailingFence: FenceState | null
  path: string | null
  taskResultPath: string | null
  taskStatus: BridgeTaskView['status']
  taskFinishedAt: number | null
  taskPreviewLen: number
  taskPreviewTail: string
  message?: string
}

const bridgeState = atom<BridgeStateView | null>(null)
const initError = atom<string | null>(null)
const activeTab = atom('activeTab', 'tasks', { persist: 'plugin' })
const resultStates = atom<Record<string, ResultLoadState>>({})
const actionFeedback = atom<string | null>(null)
const actionTone = atom<'neutral' | 'success' | 'danger'>('danger')
const busy = atom<boolean>(false)
const showAllFinished = atom<boolean>(false)

function setFeedback(message: string | null, tone: 'neutral' | 'success' | 'danger' = 'danger'): void {
  set(actionTone, tone)
  set(actionFeedback, message)
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function shortenHomePath(filePath: string): string {
  return filePath.replace(/^\/(?:Users|home)\/[^/]+\//, '~/')
}

const PERMISSION_OPTIONS = [
  { value: 'ask', label: '请求批准' },
  { value: 'safe_auto', label: '替我批准' },
  { value: 'full_access', label: '完全访问' },
]

function utf8ByteLength(str: string): number {
  let bytes = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      i += 1
    } else bytes += 3
  }
  return bytes
}

function updateFenceState(current: FenceState | null, line: string): FenceState | null {
  const trimmed = line.trim()
  if (!current) {
    const openMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/)
    if (openMatch) {
      return { mark: openMatch[1], header: line.trimEnd() }
    }
    return null
  }
  const ch = current.mark[0]
  if (
    trimmed.length >= current.mark.length &&
    trimmed.split('').every((c) => c === ch)
  ) {
    return null
  }
  return current
}

export function splitMarkdownChunks(
  text: string,
  maxBytes = MAX_CHUNK_BYTES,
  maxChunks = MAX_INLINE_CHUNKS,
  initialOpenFence: FenceState | null = null,
): {
  chunks: string[]
  truncated: boolean
  openFence: FenceState | null
} {
  if (!text) return { chunks: [], truncated: false, openFence: initialOpenFence }
  const lines = text.split(/\r?\n/)
  const chunks: string[] = []
  let openFence: FenceState | null = initialOpenFence
  let current = initialOpenFence ? initialOpenFence.header : ''
  let currentBytes = initialOpenFence ? utf8ByteLength(current) + 1 : 0

  const flush = (reopenNext: boolean) => {
    if (current.length > 0) {
      if (openFence && current !== openFence.header) {
        chunks.push(`${current}\n${openFence.mark}`)
      } else if (openFence && current === openFence.header) {
        // Skip emitting an empty fence wrapper by itself
      } else {
        chunks.push(current)
      }
      if (reopenNext && openFence) {
        current = openFence.header
        currentBytes = utf8ByteLength(current) + 1
      } else {
        current = ''
        currentBytes = 0
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const hasMoreLines = i < lines.length - 1
    const lineBytes = utf8ByteLength(line) + 1
    if (lineBytes > maxBytes) {
      flush(true)
      if (chunks.length >= maxChunks) {
        return { chunks, truncated: true, openFence }
      }
      let slice = ''
      let sliceBytes = 0
      const chars = Array.from(line)
      for (let c = 0; c < chars.length; c++) {
        const ch = chars[c]
        const chBytes = utf8ByteLength(ch)
        if (sliceBytes + chBytes > maxBytes) {
          chunks.push(openFence ? `${openFence.header}\n${slice}\n${openFence.mark}` : slice)
          slice = ''
          sliceBytes = 0
          if (chunks.length >= maxChunks) {
            return { chunks, truncated: true, openFence }
          }
        }
        slice += ch
        sliceBytes += chBytes
      }
      if (slice.length > 0) {
        chunks.push(openFence ? `${openFence.header}\n${slice}\n${openFence.mark}` : slice)
        if (chunks.length >= maxChunks && hasMoreLines) {
          return { chunks, truncated: true, openFence }
        }
      }
      openFence = updateFenceState(openFence, line)
      if (openFence && current.length === 0) {
        current = openFence.header
        currentBytes = utf8ByteLength(current) + 1
      }
      continue
    }

    if (currentBytes + lineBytes > maxBytes) {
      flush(true)
      if (chunks.length >= maxChunks) {
        return { chunks, truncated: true, openFence }
      }
    }
    current = current.length === 0 ? line : `${current}\n${line}`
    currentBytes += lineBytes
    openFence = updateFenceState(openFence, line)
  }

  flush(false)
  if (chunks.length > maxChunks) {
    return { chunks: chunks.slice(0, maxChunks), truncated: true, openFence }
  }
  return { chunks, truncated: false, openFence }
}

function permissionLabel(perm: BridgePermission): string {
  if (perm === 'ask') return '请求批准'
  if (perm === 'full_access') return '完全访问'
  return '替我批准'
}

function targetLabel(task: Pick<BridgeTaskView, 'target' | 'slotId' | 'webMode'>): string {
  if (task.target === 'web') {
    const idx = task.slotId?.split('-')[1]
    const modeTag = task.webMode === 'task' ? '网页任务' : '网页版'
    return idx ? `${modeTag} #${idx}` : modeTag
  }
  const idx = task.slotId?.split('-')[1]
  return idx ? `App 槽#${idx}` : 'App'
}

function taskStatusMeta(status: BridgeTaskView['status']): {
  label: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
} {
  if (status === 'needs_approval') return { label: '待审批', tone: 'warning' }
  if (status === 'running') return { label: '进行中', tone: 'accent' }
  if (status === 'queued') return { label: '排队中', tone: 'neutral' }
  if (status === 'done') return { label: '已完成', tone: 'success' }
  if (status === 'cancelled') return { label: '已停止', tone: 'neutral' }
  return { label: '失败', tone: 'danger' }
}

function slotStatusMeta(status: BridgeSlotStatus): {
  label: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
} {
  if (status === 'idle') return { label: '空闲', tone: 'success' }
  if (status === 'busy') return { label: '忙碌', tone: 'accent' }
  if (status === 'needs_approval') return { label: '待审批', tone: 'warning' }
  if (status === 'error') return { label: '异常', tone: 'danger' }
  return { label: '待初始化', tone: 'neutral' }
}

function doctorTone(status: BridgeDoctorStatus): 'success' | 'warning' | 'danger' {
  if (status === 'ok') return 'success'
  if (status === 'warn') return 'warning'
  return 'danger'
}

function doctorLabel(status: BridgeDoctorStatus): string {
  if (status === 'ok') return '正常'
  if (status === 'warn') return '待完善'
  return '缺失'
}

async function refreshAll(): Promise<void> {
  set(busy, true)
  set(actionFeedback, null)
  try {
    const next = await plugin.request('bridge.refresh')
    set(initError, null)
    set(bridgeState, next)
  } catch (err) {
    const msg = `刷新失败：${err instanceof Error ? err.message : String(err)}`
    if (!read(bridgeState)) {
      set(initError, msg)
    } else {
      setFeedback(msg, 'danger')
    }
  } finally {
    set(busy, false)
  }
}

async function handlePermissionChange(nextVal: string): Promise<void> {
  const permission = nextVal as BridgePermission
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.setPermission', { permission })
    set(bridgeState, res.state)
  } catch (err) {
    setFeedback(`切换权限失败：${err instanceof Error ? err.message : String(err)}`, 'danger')
  }
}

async function handleFocusGemini(): Promise<void> {
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.focusGemini')
    if (!res.ok) {
      setFeedback(`未能切到 Gemini.app：${res.error ?? '未知错误'}`, 'danger')
    }
  } catch (err) {
    setFeedback(`未能切到 Gemini.app：${err instanceof Error ? err.message : String(err)}`, 'danger')
  }
}

async function handleFocusCaller(taskId: string): Promise<void> {
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.focusCaller', { taskId })
    if (res.ok) {
      setFeedback(res.message ?? '已跳回发起任务的主会话', 'success')
    } else {
      setFeedback(res.error ?? '未找到可跳转的主会话', 'danger')
    }
  } catch (err) {
    setFeedback(`跳回主会话失败：${err instanceof Error ? err.message : String(err)}`, 'danger')
  }
}

async function handleOpenResult(taskId: string): Promise<void> {
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.openResult', { taskId })
    if (res.ok) {
      setFeedback(res.message ?? '已打开结果文件', 'success')
    } else {
      setFeedback(res.error ?? '打开结果文件失败', 'danger')
    }
  } catch (err) {
    setFeedback(`打开结果文件失败：${err instanceof Error ? err.message : String(err)}`, 'danger')
  }
}

async function handleCopyPath(taskId: string): Promise<void> {
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.copyPath', { taskId })
    if (res.ok) {
      setFeedback(`已复制结果路径：${shortenHomePath(res.path ?? '')}`, 'success')
    } else {
      setFeedback(res.error ?? '复制路径失败', 'danger')
    }
  } catch (err) {
    setFeedback(`复制路径失败：${err instanceof Error ? err.message : String(err)}`, 'danger')
  }
}

async function handlePruneHistory(): Promise<void> {
  set(busy, true)
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.pruneHistory', { dryRun: false })
    set(bridgeState, res.state)
    if (res.ok) {
      const r = res.result
      setFeedback(
        `已清理过期历史：任务 ${r.prunedTasks} 条、task-files ${r.prunedWebDirs} 个、项目目录 ${r.prunedAppDirs} 个（保留 ${r.keptTasks} 条）`,
        'success',
      )
    } else {
      setFeedback(`清理失败：${res.error ?? '未知错误'}`, 'danger')
    }
  } catch (err) {
    setFeedback(`清理失败：${err instanceof Error ? err.message : String(err)}`, 'danger')
  } finally {
    set(busy, false)
  }
}

function handleCollapseResult(taskId: string): void {
  update(resultStates, (prev): Record<string, ResultLoadState> => {
    if (!(taskId in prev)) return prev
    const next = { ...prev }
    delete next[taskId]
    return next
  })
}

async function handleCancelTask(taskId: string): Promise<void> {
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.cancelTask', { taskId })
    set(bridgeState, res.state)
    if (!res.ok && res.error) {
      setFeedback(`停止失败：${res.error}`, 'danger')
    }
  } catch (err) {
    setFeedback(`停止失败：${err instanceof Error ? err.message : String(err)}`, 'danger')
  }
}

async function handleReleaseSlot(slotId: string): Promise<void> {
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.releaseSlot', { slotId })
    set(bridgeState, res.state)
    if (!res.ok && res.error) {
      setFeedback(`释放槽位失败：${res.error}`, 'danger')
    }
  } catch (err) {
    setFeedback(`释放槽位失败：${err instanceof Error ? err.message : String(err)}`, 'danger')
  }
}

async function handleRunDoctor(): Promise<void> {
  set(busy, true)
  setFeedback(null)
  try {
    const next = await plugin.request('bridge.runDoctor')
    set(bridgeState, next)
  } catch (err) {
    setFeedback(`体检失败：${err instanceof Error ? err.message : String(err)}`, 'danger')
  } finally {
    set(busy, false)
  }
}

function setTaskResultState(taskId: string, next: ResultLoadState): void {
  update(resultStates, (prev): Record<string, ResultLoadState> => {
    const out: Record<string, ResultLoadState> = { ...prev }
    delete out[taskId]
    out[taskId] = next
    const keys = Object.keys(out)
    while (keys.length > MAX_CACHED_RESULTS) {
      const oldest = keys.shift()
      if (oldest) delete out[oldest]
    }
    return out
  })
}

function getFreshResultState(task: BridgeTaskView): ResultLoadState | undefined {
  const cached = read(resultStates)[task.id]
  if (!cached) return undefined
  if (
    cached.taskResultPath !== task.resultPath ||
    cached.taskFinishedAt !== task.finishedAt
  ) {
    return undefined
  }
  if (task.status === 'done' && cached.taskStatus !== 'done' && cached.taskStatus !== 'running') {
    return undefined
  }
  if (cached.taskStatus !== 'running' && task.status !== 'running' && cached.taskPreviewLen !== task.resultPreview.length) {
    return undefined
  }
  return cached
}

async function handleLoadFullResult(
  task: BridgeTaskView,
  maxBytes = STREAM_PAGE_BYTES,
): Promise<void> {
  const existing = getFreshResultState(task)
  const keepVisible = existing?.status === 'loaded' && existing.chunks.length > 0
  const previewTail = task.resultPreview.slice(-40)
  setTaskResultState(task.id, {
    status: keepVisible ? 'loaded' : 'loading',
    chunks: keepVisible ? existing.chunks : [],
    chunksBytes: keepVisible ? existing.chunksBytes : 0,
    loadedBytes: keepVisible ? existing.loadedBytes : 0,
    windowStartOffset: 0,
    totalBytes: task.resultBytes,
    totalChars: keepVisible ? existing.totalChars : 0,
    hasMore: false,
    loadingMore: keepVisible,
    truncated: false,
    trailingFence: keepVisible ? existing.trailingFence : null,
    path: existing?.path ?? null,
    taskResultPath: task.resultPath,
    taskStatus: task.status,
    taskFinishedAt: task.finishedAt,
    taskPreviewLen: task.resultPreview.length,
    taskPreviewTail: previewTail,
  })

  try {
    const res = await plugin.request('bridge.readResult', {
      taskId: task.id,
      offset: 0,
      maxBytes,
    })
    if (!res.ok) {
      setTaskResultState(task.id, {
        status: 'error',
        chunks: [],
        chunksBytes: 0,
        loadedBytes: 0,
        windowStartOffset: 0,
        totalBytes: res.totalBytes ?? 0,
        totalChars: 0,
        hasMore: false,
        loadingMore: false,
        truncated: false,
        trailingFence: null,
        path: res.path,
        taskResultPath: task.resultPath,
        taskStatus: task.status,
        taskFinishedAt: task.finishedAt,
        taskPreviewLen: task.resultPreview.length,
        taskPreviewTail: previewTail,
        message: res.error ?? '读取结果文件失败',
      })
      return
    }
    const content = res.content ?? ''
    if (!content.trim()) {
      setTaskResultState(task.id, {
        status: 'empty',
        chunks: [],
        chunksBytes: 0,
        loadedBytes: 0,
        windowStartOffset: 0,
        totalBytes: res.totalBytes ?? 0,
        totalChars: 0,
        hasMore: false,
        loadingMore: false,
        truncated: false,
        trailingFence: null,
        path: res.path,
        taskResultPath: task.resultPath,
        taskStatus: task.status,
        taskFinishedAt: task.finishedAt,
        taskPreviewLen: task.resultPreview.length,
        taskPreviewTail: previewTail,
        message:
          task.status === 'running'
            ? '正在等待首段输出写入 result.md，写入后将自动实时展示…'
            : (res.message ?? 'result.md 尚未生成或为空'),
      })
      return
    }
    const split = splitMarkdownChunks(content, MAX_CHUNK_BYTES, MAX_STREAM_CHUNKS, null)
    const contentBytes = utf8ByteLength(content)
    const nextOffset = typeof res.nextOffset === 'number' ? res.nextOffset : contentBytes
    const totalBytes = typeof res.totalBytes === 'number' ? res.totalBytes : Math.max(nextOffset, task.resultBytes)
    setTaskResultState(task.id, {
      status: 'loaded',
      chunks: split.chunks,
      chunksBytes: contentBytes,
      loadedBytes: nextOffset,
      windowStartOffset: 0,
      totalBytes,
      totalChars: res.totalChars ?? content.length,
      hasMore: Boolean(res.hasMore),
      loadingMore: false,
      truncated: split.truncated,
      trailingFence: split.openFence,
      path: res.path,
      taskResultPath: task.resultPath,
      taskStatus: task.status,
      taskFinishedAt: task.finishedAt,
      taskPreviewLen: task.resultPreview.length,
      taskPreviewTail: previewTail,
      ...(res.message ? { message: res.message } : {}),
    })
  } catch (err) {
    setTaskResultState(task.id, {
      status: 'error',
      chunks: [],
      chunksBytes: 0,
      loadedBytes: 0,
      windowStartOffset: 0,
      totalBytes: 0,
      totalChars: 0,
      hasMore: false,
      loadingMore: false,
      truncated: false,
      trailingFence: null,
      path: null,
      taskResultPath: task.resultPath,
      taskStatus: task.status,
      taskFinishedAt: task.finishedAt,
      taskPreviewLen: task.resultPreview.length,
      taskPreviewTail: previewTail,
      message: `读取结果失败：${err instanceof Error ? err.message : String(err)}`,
    })
  }
}

async function handleLoadMoreResult(
  task: BridgeTaskView,
  replaceWindow = false,
): Promise<void> {
  const existing = read(resultStates)[task.id]
  if (!existing || existing.status !== 'loaded' || existing.loadingMore) return
  if (existing.taskResultPath !== task.resultPath) return
  const requestOffset = existing.loadedBytes

  setTaskResultState(task.id, {
    ...existing,
    loadingMore: true,
    taskStatus: task.status,
    taskFinishedAt: task.finishedAt,
    taskPreviewLen: task.resultPreview.length,
  })

  try {
    const res = await plugin.request('bridge.readResult', {
      taskId: task.id,
      offset: requestOffset,
      maxBytes: STREAM_PAGE_BYTES,
    })
    const latest = read(resultStates)[task.id]
    if (!latest || latest.taskResultPath !== task.resultPath) return

    if (!res.ok) {
      setTaskResultState(task.id, {
        ...latest,
        loadingMore: false,
        message: res.error ?? '继续加载失败',
      })
      return
    }
    const content = res.content ?? ''
    const totalBytes = typeof res.totalBytes === 'number' ? res.totalBytes : Math.max(latest.totalBytes, task.resultBytes)
    const nextOffset = typeof res.nextOffset === 'number' ? res.nextOffset : requestOffset + utf8ByteLength(content)
    if (!content) {
      setTaskResultState(task.id, {
        ...latest,
        loadingMore: false,
        loadedBytes: nextOffset,
        totalBytes,
        hasMore: Boolean(res.hasMore),
        taskStatus: task.status,
        taskFinishedAt: task.finishedAt,
        taskPreviewLen: task.resultPreview.length,
      })
      return
    }
    const split = splitMarkdownChunks(
      content,
      MAX_CHUNK_BYTES,
      MAX_STREAM_CHUNKS,
      latest.trailingFence,
    )
    const addedBytes = utf8ByteLength(content)
    const shouldReplace = replaceWindow || latest.chunksBytes + addedBytes > STREAM_WINDOW_MAX_BYTES
    const mergedChunks = shouldReplace ? split.chunks : [...latest.chunks, ...split.chunks]
    const mergedBytes = shouldReplace ? addedBytes : latest.chunksBytes + addedBytes
    const mergedStart = shouldReplace ? (res.offset ?? requestOffset) : latest.windowStartOffset

    setTaskResultState(task.id, {
      ...latest,
      status: 'loaded',
      chunks: mergedChunks,
      chunksBytes: mergedBytes,
      loadedBytes: nextOffset,
      windowStartOffset: mergedStart,
      totalBytes,
      totalChars: shouldReplace ? content.length : latest.totalChars + content.length,
      hasMore: Boolean(res.hasMore),
      loadingMore: false,
      truncated: split.truncated,
      trailingFence: split.openFence,
      path: res.path ?? latest.path,
      taskStatus: task.status,
      taskFinishedAt: task.finishedAt,
      taskPreviewLen: task.resultPreview.length,
      taskPreviewTail: task.resultPreview.slice(-40),
      ...(res.message ? { message: res.message } : {}),
    })
  } catch (err) {
    const latest = read(resultStates)[task.id]
    if (!latest || latest.taskResultPath !== task.resultPath) return
    setTaskResultState(task.id, {
      ...latest,
      loadingMore: false,
      message: `继续加载失败：${err instanceof Error ? err.message : String(err)}`,
    })
  }
}

async function handleExportResult(task: BridgeTaskView): Promise<void> {
  let content = ''
  try {
    const res = await plugin.request('bridge.readResult', { taskId: task.id, full: true })
    if (!res.ok) {
      setFeedback(res.error ?? '导出前读取失败', 'danger')
      return
    }
    content = res.content ?? ''
  } catch (err) {
    setFeedback(`导出前读取失败：${err instanceof Error ? err.message : String(err)}`, 'danger')
    return
  }
  if (!content) {
    setFeedback('当前任务暂无可导出的 result.md 内容', 'neutral')
    return
  }
  try {
    await files.saveAs({
      suggestedName: `${task.id}-result.md`,
      mimeType: 'text/markdown',
      data: content,
    })
  } catch (err) {
    setFeedback(`导出失败：${err instanceof Error ? err.message : String(err)}`, 'danger')
  }
}

function renderTaskCard(task: BridgeTaskView, approvalTimeoutMin: number) {
  const meta = taskStatusMeta(task.status)
  const loadState = getFreshResultState(task)
  const ts = task.finishedAt ?? task.startedAt ?? task.createdAt
  const stopLossAt =
    approvalTimeoutMin > 0 && task.approvalRequiredAt !== null
      ? task.approvalRequiredAt + approvalTimeoutMin * 60 * 1000
      : null

  const tierLabel = [task.model, task.thinkingLevel].filter(Boolean).join(' / ')
  const modelValue = task.appliedModeLabel
    ? `${tierLabel || 'auto'} · 实际 ${task.appliedModeLabel}`
    : tierLabel
  const callerLabel = task.caller
    ? `${task.caller.agent ?? 'cli'} · ${task.caller.title || task.caller.repo || '外部 CLI'}`
    : null
  const jumpKind = task.caller
    ? task.caller.jumpKind !== undefined
      ? task.caller.jumpKind
      : task.caller.terminalId
        ? 'terminal'
        : task.caller.workspaceId || task.caller.cwd || task.projectDir
          ? 'workspace'
          : null
    : null
  const canJumpCaller = jumpKind !== null
  const jumpLabel =
    jumpKind === 'terminal' || jumpKind === 'bot_chat' ? '跳回主会话' : '打开所在工作区'
  const jumpTooltip =
    jumpKind === 'terminal'
      ? '聚焦发起任务的终端面板'
      : jumpKind === 'bot_chat'
        ? `直接切回 ${task.caller?.repo ?? 'Bot'} 的对应支线会话`
        : '当前发起方为普通聊天会话，将打开其所在工作区'
  const kvItems = [
    { label: '载体', value: targetLabel(task) },
    ...(modelValue ? [{ label: '模型 / 思考', value: modelValue }] : []),
    ...(task.workType ? [{ label: '任务档位', value: task.workType }] : []),
    ...(task.projectName ? [{ label: '项目', value: task.projectName }] : []),
    ...(callerLabel ? [{ label: '发起会话', value: callerLabel }] : []),
    ...(task.resultPath
      ? [
          {
            label: '结果文件',
            value: `${shortenHomePath(task.resultPath)}${task.resultBytes > 0 ? ` (${formatBytes(task.resultBytes)})` : ''}`,
            code: true,
          },
        ]
      : []),
  ]

  const previewSplit = splitMarkdownChunks(task.resultPreview)
  const nextReplacesWindow = loadState
    ? willNextPageReplaceWindow(loadState.chunksBytes, loadState.totalBytes, loadState.loadedBytes)
    : false

  return (
    <Collapsible
      key={task.id}
      title={task.title}
      description={`${targetLabel(task)}${task.projectName ? ` · ${task.projectName}` : ''} · ${meta.label}`}
      defaultOpen={task.status === 'needs_approval' || task.status === 'running' || Boolean(loadState)}
    >
      <Stack gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone={meta.tone}>{meta.label}</Badge>
          <Badge tone="neutral">{targetLabel(task)}</Badge>
          {task.overflowedFromApp ? <Badge tone="accent">已溢出网页版</Badge> : null}
          <Text muted size="xs">
            <RelativeTime at={ts} />
          </Text>
        </Row>

        <KeyValue label="任务信息" items={kvItems} />

        {task.status === 'needs_approval' ? (
          <Callout tone="warning" title="等待你在 Gemini 中确认" icon="warning">
            <Stack gap="xs">
              <Text size="xs">{task.approvalPrompt ?? 'Gemini.app 正在等待操作许可'}</Text>
              {task.approvalReason ? <Text muted size="xs">{task.approvalReason}</Text> : null}
              {stopLossAt ? (
                <Text muted size="xs">
                  自动止损时间：<RelativeTime at={stopLossAt} />
                </Text>
              ) : (
                <Text muted size="xs">已关闭审批自动止损（持续等待人工确认或手动停止）</Text>
              )}
              <Row gap="xs">
                <Button tone="warning" size="xs" icon="open-external" onPress={() => void handleFocusGemini()}>
                  切去 Gemini 审批
                </Button>
                <Button variant="outline" tone="danger" size="xs" icon="stop" onPress={() => void handleCancelTask(task.id)}>
                  停止任务
                </Button>
              </Row>
            </Stack>
          </Callout>
        ) : null}

        {task.status === 'running' || task.status === 'queued' ? (
          <Row gap="xs" align="center" justify="between">
            <Row gap="xs" align="center">
              <Spinner label="正在执行" labelHidden />
              <Text muted size="xs">{task.routedReason}</Text>
            </Row>
            <Button variant="outline" tone="danger" size="xs" icon="stop" onPress={() => void handleCancelTask(task.id)}>
              停止
            </Button>
          </Row>
        ) : null}

        {task.error ? (
          <Callout tone="danger" title="执行异常" icon="error">
            <Text size="xs">{task.error}</Text>
          </Callout>
        ) : null}

        {loadState?.status === 'loading' ? (
          <Box padding="sm" border radius="md" background="card">
            <Skeleton shape="text" lines={3} label="正在加载完整结果" />
          </Box>
        ) : loadState?.status === 'error' ? (
          <Callout tone="danger" title="完整结果加载失败" icon="error">
            <Text size="xs">{loadState.message}</Text>
          </Callout>
        ) : loadState?.status === 'loaded' ? (
          <Stack gap="xs">
            {loadState.message ? (
              <Callout tone="neutral" icon="info">
                <Text size="xs">{loadState.message}</Text>
              </Callout>
            ) : null}
            <Box scroll="y" maxHeight={300} padding="sm" border radius="md" background="card">
              <Stack gap="xs">
                {loadState.chunks.map((chunk, idx) => (
                  <Markdown key={`${task.id}-full-${loadState.windowStartOffset}-${idx}`} content={chunk} />
                ))}
              </Stack>
            </Box>
            {loadState.windowStartOffset > 0 || loadState.hasMore || loadState.truncated ? (
              <Row gap="xs" align="center" justify="between" wrap>
                <Text muted size="xs">
                  {loadState.windowStartOffset > 0
                    ? `当前窗口：${formatBytes(loadState.windowStartOffset)}–${formatBytes(loadState.loadedBytes)} / ${formatBytes(loadState.totalBytes)}`
                    : `已流式加载 ${formatBytes(loadState.loadedBytes)} / ${formatBytes(Math.max(loadState.totalBytes, task.resultBytes))}`}
                </Text>
                <Row gap="xs" wrap>
                  {loadState.windowStartOffset > 0 ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      icon="refresh"
                      disabled={loadState.loadingMore}
                      onPress={() => void handleLoadFullResult(task)}
                    >
                      回到开头
                    </Button>
                  ) : null}
                  {loadState.hasMore ? (
                    <Button
                      variant="outline"
                      size="xs"
                      icon="expand"
                      disabled={loadState.loadingMore}
                      onPress={() => void handleLoadMoreResult(task, nextReplacesWindow)}
                    >
                      {loadState.loadingMore
                        ? '加载中…'
                        : nextReplacesWindow
                          ? `加载下一段（释放前段 · ${formatBytes(loadState.loadedBytes)} / ${formatBytes(loadState.totalBytes)}）`
                          : `继续流式加载（已读 ${formatBytes(loadState.loadedBytes)} / ${formatBytes(loadState.totalBytes)}）`}
                    </Button>
                  ) : null}
                </Row>
              </Row>
            ) : null}
          </Stack>
        ) : (
          <Stack gap="xs">
            {loadState?.status === 'empty' ? (
              <Callout tone="neutral" icon="info">
                <Text size="xs">{loadState.message ?? 'result.md 尚未生成或为空'}</Text>
              </Callout>
            ) : null}
            {previewSplit.chunks.length > 0 ? (
              <Box scroll="y" maxHeight={260} padding="sm" border radius="md" background="card">
                <Stack gap="xs">
                  {previewSplit.chunks.map((chunk, idx) => (
                    <Markdown key={`${task.id}-prev-${idx}`} content={chunk} />
                  ))}
                </Stack>
              </Box>
            ) : loadState?.status !== 'empty' ? (
              <Callout tone="neutral" icon="file-text">
                <Text muted size="xs">尚无 result.md 内容输出。</Text>
              </Callout>
            ) : null}
          </Stack>
        )}

        <Row gap="xs" wrap>
          {loadState?.status === 'loaded' ? (
            <Button
              variant="ghost"
              size="xs"
              icon="collapse"
              onPress={() => handleCollapseResult(task.id)}
            >
              收起结果
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="xs"
              icon="file-text"
              disabled={loadState?.status === 'loading'}
              onPress={() => void handleLoadFullResult(task)}
            >
              {loadState?.status === 'loading'
                ? '加载中…'
                : task.status === 'running'
                  ? '实时查看输出'
                  : '加载完整结果'}
            </Button>
          )}
          {canJumpCaller ? (
            <Button
              variant="ghost"
              size="xs"
              icon="link"
              tooltip={jumpTooltip}
              onPress={() => void handleFocusCaller(task.id)}
            >
              {jumpLabel}
            </Button>
          ) : null}
          {task.resultPath ? (
            <Button
              variant="ghost"
              size="xs"
              icon="open-external"
              onPress={() => void handleOpenResult(task.id)}
            >
              打开结果
            </Button>
          ) : null}
          {task.resultPath ? (
            <Button
              variant="ghost"
              size="xs"
              icon="copy"
              onPress={() => void handleCopyPath(task.id)}
            >
              复制路径
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="xs"
            icon="download"
            onPress={() => void handleExportResult(task)}
          >
            导出完整结果
          </Button>
        </Row>
      </Stack>
    </Collapsible>
  )
}

function renderSlotsList(slots: BridgeSlotView[]) {
  if (slots.length === 0) {
    return (
      <EmptyState
        icon="layers"
        title="尚无槽位记录"
        description="点击右上角刷新按钮同步槽位状态。"
      />
    )
  }

  return (
    <List label="槽位列表">
      {slots.map((slot) => {
        const meta = slotStatusMeta(slot.status)
        const title =
          slot.target === 'app'
            ? `App 槽位 #${slot.index}`
            : `网页版槽位 #${slot.index}`
        const descParts = [
          meta.label,
          slot.convTitle ?? slot.taskSpaceName ?? '',
          slot.mountDir ?? '',
          slot.lastError ?? '',
        ].filter((part) => part.length > 0)
        return (
          <ListItem
            key={slot.id}
            title={title}
            description={descParts.join(' · ')}
            icon={slot.target === 'app' ? 'bot' : 'globe'}
            current={slot.status === 'busy' || slot.status === 'needs_approval'}
          >
            <Row gap="xs" align="center">
              <Badge tone={meta.tone}>{meta.label}</Badge>
              {slot.status === 'busy' || slot.status === 'needs_approval' || slot.status === 'error' ? (
                <Button variant="ghost" size="xs" onPress={() => void handleReleaseSlot(slot.id)}>
                  释放槽位
                </Button>
              ) : null}
            </Row>
          </ListItem>
        )
      })}
    </List>
  )
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('bridge.stateChanged', (next) => {
      set(initError, null)
      set(bridgeState, next)
      const byId = new Map(next.tasks.map((t) => [t.id, t]))
      const toReload: { task: BridgeTaskView; maxBytes: number }[] = []

      update(resultStates, (prev): Record<string, ResultLoadState> => {
        let changed = false
        const out: Record<string, ResultLoadState> = {}
        for (const [id, val] of Object.entries(prev)) {
          const task = byId.get(id)
          if (!task) {
            changed = true
            continue
          }
          out[id] = val
          if (
            val.status === 'empty' &&
            !val.loadingMore &&
            val.taskResultPath === task.resultPath &&
            (task.resultBytes > 0 || task.status === 'done')
          ) {
            toReload.push({
              task,
              maxBytes: Math.min(STREAM_LIVE_MAX_BYTES, Math.max(STREAM_PAGE_BYTES, task.resultBytes)),
            })
          } else if (
            val.status === 'loaded' &&
            !val.loadingMore &&
            val.taskResultPath === task.resultPath
          ) {
            if (val.taskStatus === 'running' && task.status === 'done') {
              toReload.push({
                task,
                maxBytes: Math.min(STREAM_LIVE_MAX_BYTES, Math.max(STREAM_PAGE_BYTES, task.resultBytes)),
              })
            } else if (
              task.status === 'running' &&
              val.windowStartOffset === 0 &&
              (task.resultBytes !== val.totalBytes ||
                task.resultPreview.slice(-40) !== val.taskPreviewTail)
            ) {
              toReload.push({
                task,
                maxBytes: Math.min(STREAM_LIVE_MAX_BYTES, Math.max(STREAM_PAGE_BYTES, task.resultBytes)),
              })
            }
          }
        }
        return changed ? out : prev
      })

      for (const item of toReload) {
        void handleLoadFullResult(item.task, item.maxBytes)
      }
    }),
  )
  void plugin
    .request('bridge.getState')
    .then((initial) => {
      set(initError, null)
      set(bridgeState, initial)
    })
    .catch((err) => {
      set(initError, err instanceof Error ? err.message : String(err))
    })
}

export default function Panel() {
  const state = read(bridgeState)
  const loadErr = read(initError)
  const tab = read(activeTab)
  const feedback = read(actionFeedback)
  const feedbackTone = read(actionTone)
  const isBusy = read(busy)

  if (!state) {
    if (loadErr) {
      return (
        <Callout tone="danger" title="无法读取 Gemini Bridge 状态" icon="error">
          <Stack gap="xs">
            <Text size="xs">{loadErr}</Text>
            <Button variant="outline" size="xs" icon="refresh" onPress={() => void refreshAll()}>
              重试
            </Button>
          </Stack>
        </Callout>
      )
    }
    return (
      <Stack gap="md">
        <Skeleton shape="text" lines={2} label="正在读取 Gemini Bridge 状态" />
        <Skeleton shape="block" label="正在加载任务列表" />
      </Stack>
    )
  }

  const approvalTasks = state.tasks.filter((t) => t.status === 'needs_approval')
  const activeTasks = state.tasks.filter((t) => t.status === 'running' || t.status === 'queued')
  const finishedTasks = state.tasks.filter(
    (t) => t.status === 'done' || t.status === 'failed' || t.status === 'cancelled',
  )
  const expandedFinished = read(showAllFinished)
  const visibleFinished = expandedFinished ? finishedTasks : finishedTasks.slice(0, 12)
  const eventsRatio = state.telemetry
    ? state.telemetry.storage.eventsBytes / Math.max(1, state.telemetry.storage.eventsLimitBytes)
    : 0
  const eventsPctNum = Math.min(100, Math.round(eventsRatio * 100))
  const eventsPctText =
    !state.telemetry || state.telemetry.storage.eventsBytes === 0
      ? '0%'
      : eventsRatio * 100 < 1
        ? '<1%'
        : `${eventsPctNum}%`

  return (
    <Stack gap="sm">
      <Row gap="xs" align="center" justify="between" wrap>
        <Row gap="xs" align="center">
          <Badge tone={approvalTasks.length > 0 ? 'warning' : state.counts.appBusy > 0 ? 'accent' : 'neutral'}>
            {`App ${state.counts.appBusy}/${state.counts.appTotal}`}
          </Badge>
          {state.config.webEnabled ? (
            <Badge tone={state.counts.webBusy > 0 ? 'accent' : 'neutral'}>
              {`Web ${state.counts.webBusy}/${state.counts.webTotal}`}
            </Badge>
          ) : null}
        </Row>
        <Row gap="xs" align="center">
          <Select
            label="默认权限档位"
            labelHidden
            value={state.config.defaultPermission}
            options={PERMISSION_OPTIONS}
            onChange={(val) => void handlePermissionChange(val)}
          />
          <IconButton
            icon="refresh"
            label="刷新状态"
            tooltip="刷新任务与槽位状态"
            variant="ghost"
            size="sm"
            disabled={isBusy}
            onPress={() => void refreshAll()}
          />
        </Row>
      </Row>

      {feedback ? (
        <Callout tone={feedbackTone} icon={feedbackTone === 'danger' ? 'error' : feedbackTone === 'success' ? 'check' : 'info'}>
          <Row justify="between" align="center" gap="xs">
            <Text size="xs">{feedback}</Text>
            <Button
              variant="ghost"
              size="xs"
              icon="close"
              onPress={() => set(actionFeedback, null)}
            >
              关闭
            </Button>
          </Row>
        </Callout>
      ) : null}

      {approvalTasks.length > 0 ? (
        <Callout
          tone="warning"
          icon="warning"
          title={`有 ${approvalTasks.length} 个任务等待你在 Gemini 中确认`}
        >
          <Stack gap="xs">
            <Text size="xs">
              「{approvalTasks[0].title}」· {approvalTasks[0].approvalPrompt ?? '请确认操作'}
            </Text>
            <Text muted size="xs">
              {state.config.approvalTimeoutMin > 0
                ? `超过 ${state.config.approvalTimeoutMin} 分钟未处理将自动中止并返回已有进度。`
                : '已关闭审批自动止损，任务将持续保留进度等你确认或手动停止。'}
            </Text>
            <Row gap="xs">
              <Button tone="warning" size="sm" icon="open-external" onPress={() => void handleFocusGemini()}>
                切去 Gemini 审批
              </Button>
              <Button variant="outline" tone="danger" size="sm" icon="stop" onPress={() => void handleCancelTask(approvalTasks[0].id)}>
                停止任务
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      <Tabs
        label="Gemini Bridge 视图"
        value={tab}
        onChange={(nextTab) => {
          set(activeTab, nextTab)
          set(actionFeedback, null)
        }}
      >
        <Tab value="tasks" label="任务" icon="activity">
          <Stack gap="sm">
            {state.tasks.length === 0 ? (
              <EmptyState
                icon="bot"
                title="暂无 Gemini 任务"
                description="在 AGY、Codex 或 Claude 中通过 gemini-bridge MCP 派发，例如：「让 Gemini 调研缓存方案对比」或「给 parser.ts 补单元测试」。"
              />
            ) : (
              <Stack gap="sm">
                {approvalTasks.length > 0 ? (
                  <Stack gap="xs">
                    <Heading level={3}>待审批 ({approvalTasks.length})</Heading>
                    {approvalTasks.map((t) => renderTaskCard(t, state.config.approvalTimeoutMin))}
                  </Stack>
                ) : null}

                {activeTasks.length > 0 ? (
                  <Stack gap="xs">
                    <Heading level={3}>进行中 ({activeTasks.length})</Heading>
                    {activeTasks.map((t) => renderTaskCard(t, state.config.approvalTimeoutMin))}
                  </Stack>
                ) : null}

                {finishedTasks.length > 0 ? (
                  <Stack gap="xs">
                    <Separator />
                    <Heading level={3}>
                      {finishedTasks.length > visibleFinished.length
                        ? `最近完成 (${visibleFinished.length}/${finishedTasks.length})`
                        : `最近完成 (${finishedTasks.length})`}
                    </Heading>
                    {visibleFinished.map((t) => renderTaskCard(t, state.config.approvalTimeoutMin))}
                    {finishedTasks.length > 12 ? (
                      <Button
                        variant="ghost"
                        size="xs"
                        icon={expandedFinished ? 'collapse' : 'expand'}
                        onPress={() => set(showAllFinished, !expandedFinished)}
                      >
                        {expandedFinished
                          ? '收起至最近 12 条'
                          : `展开其余 ${finishedTasks.length - 12} 条`}
                      </Button>
                    ) : null}
                  </Stack>
                ) : null}
              </Stack>
            )}
          </Stack>
        </Tab>

        <Tab value="slots" label="槽位" icon="layers">
          <Stack gap="sm">
            <Text muted size="xs">
              支持 App 与网页版各 1–10 槽（当前合计 {state.counts.appTotal + state.counts.webTotal} 槽），可在 Orca Settings 调整。
            </Text>
            {renderSlotsList(state.slots)}
          </Stack>
        </Tab>

        <Tab value="safety" label="环境与资源" icon="settings">
          <Stack gap="sm">
            <Row justify="between" align="center">
              <Heading level={3}>资源与存储监控</Heading>
              <Button variant="outline" size="xs" icon="delete" disabled={isBusy} onPress={() => void handlePruneHistory()}>
                清理过期历史
              </Button>
            </Row>

            {state.telemetry ? (
              <Card
                title="本机会话内存与磁盘占用"
                description={
                  state.telemetry.memory.available
                    ? `总内存 RSS ${state.telemetry.memory.totalRssMb} MB（占系统 ${state.telemetry.memory.systemPct}%）· 总磁盘 ${formatBytes(state.telemetry.storage.totalBytes)}`
                    : `总磁盘 ${formatBytes(state.telemetry.storage.totalBytes)}（当前环境未采集进程 RSS）`
                }
              >
                <Stack gap="xs">
                  <KeyValue
                    label="内存与存储明细"
                    items={[
                      ...(state.telemetry.memory.available
                        ? [
                            {
                              label: 'Gemini.app',
                              value: `${state.telemetry.memory.geminiAppMb} MB（${state.telemetry.memory.geminiAppProcs} 进程）`,
                            },
                            {
                              label: 'ego-browser',
                              value: `${state.telemetry.memory.egoBrowserMb} MB（${state.telemetry.memory.egoBrowserProcs} 进程）`,
                            },
                            {
                              label: 'MCP 常驻',
                              value: `${state.telemetry.memory.mcpServersMb} MB（${state.telemetry.memory.mcpServerCount} 实例）`,
                            },
                            {
                              label: '后台轮询',
                              value: `${state.telemetry.memory.pollersMb} MB（${state.telemetry.memory.pollerCount} 进程）`,
                            },
                          ]
                        : []),
                      {
                        label: 'tasks/',
                        value: `${state.telemetry.storage.tasksCount} 条 · ${formatBytes(state.telemetry.storage.tasksBytes)}`,
                      },
                      {
                        label: 'task-files/',
                        value: `${state.telemetry.storage.taskFilesDirs} 目录 · ${formatBytes(state.telemetry.storage.taskFilesBytes)}`,
                      },
                      {
                        label: 'events.jsonl',
                        value: `${formatBytes(state.telemetry.storage.eventsBytes)} / ${formatBytes(state.telemetry.storage.eventsLimitBytes)}`,
                      },
                      {
                        label: '项目 .gemini-bridge/',
                        value: `${state.telemetry.storage.projectHandoffDirs} 项目 · ${formatBytes(state.telemetry.storage.projectHandoffBytes)}`,
                      },
                    ]}
                  />
                  <Progress
                    label={`events.jsonl 轮转水位（${eventsPctText}）`}
                    value={eventsPctNum}
                  />
                  <Text muted size="xs">
                    默认保留最近 14 天且最多 200 条终态任务；events.jsonl 满 5 MB 自动轮转。
                  </Text>
                </Stack>
              </Card>
            ) : (
              <EmptyState
                icon="gauge"
                title="暂无资源采样"
                description="点击右上角刷新按钮采样进程内存与磁盘占用。"
              />
            )}

            <Separator />

            <Row justify="between" align="center">
              <Heading level={3}>环境自检</Heading>
              <Button variant="outline" size="xs" icon="refresh" disabled={isBusy} onPress={() => void handleRunDoctor()}>
                重新检查
              </Button>
            </Row>

            {state.doctor ? (
              <Stack gap="xs">
                {state.doctor.items.map((item) => (
                  <Card key={item.id} title={item.label} description={item.detail}>
                    <Stack gap="xs">
                      <Badge tone={doctorTone(item.status)}>{doctorLabel(item.status)}</Badge>
                      {item.steps.map((step, sIdx) => (
                        <Text key={`${item.id}-${sIdx}`} muted size="xs">{step}</Text>
                      ))}
                    </Stack>
                  </Card>
                ))}
              </Stack>
            ) : (
              <EmptyState
                icon="settings"
                title="尚未运行体检"
                description="点击「重新检查」核实 Gemini.app 关联目录、后台驱动权限与槽位状态。"
              />
            )}

            <Separator />

            <Card title="安全策略与默认档位">
              <Stack gap="xs">
                <KeyValue
                  label="当前策略"
                  items={[
                    { label: '默认权限', value: permissionLabel(state.config.defaultPermission) },
                    { label: '默认模型', value: state.config.defaultModel },
                    { label: '默认思考', value: state.config.defaultThinkingLevel },
                    ...(state.config.modelMenuKeywords
                      ? [{ label: '菜单关键词', value: state.config.modelMenuKeywords }]
                      : []),
                    { label: '并发槽位', value: `App ${state.config.maxAppSlots} + Web ${state.config.maxWebSlots}` },
                    {
                      label: '审批止损',
                      value:
                        state.config.approvalTimeoutMin > 0
                          ? `${state.config.approvalTimeoutMin} 分钟`
                          : '已关闭（持续等待）',
                    },
                    ...(state.doctor?.connectedFolders?.length
                      ? [{ label: '已关联目录', value: state.doctor.connectedFolders.join(', ') }]
                      : []),
                  ]}
                />
                <Text muted size="xs">
                  打开 Orca 设置 → 插件 → Gemini Bridge 可调整模型档位、权限与并发上限。默认权限为请求批准（ask），自动放行（safe_auto / full_access）需手动开启；主控 Agent 只能降权，不能越权提权。
                </Text>
              </Stack>
            </Card>
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}
