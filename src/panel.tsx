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
import { t, type BridgeLanguage, type UiStrings } from './core/i18n.ts'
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
const EXPORT_MAX_BYTES = 10 * 1024 * 1024
const EXPORT_MAX_MB = 10
const EXPORT_PAGE_BYTES = 64_000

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

function getCurrentLang(): BridgeLanguage {
  return read(bridgeState)?.config.language === 'en' ? 'en' : 'zh'
}

function getPermissionOptions(s: UiStrings) {
  return [
    { value: 'ask', label: s.permissionAsk },
    { value: 'safe_auto', label: s.permissionSafeAuto },
    { value: 'full_access', label: s.permissionFullAccess },
  ]
}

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

function permissionLabel(perm: BridgePermission, s: UiStrings): string {
  if (perm === 'ask') return s.permissionAsk
  if (perm === 'full_access') return s.permissionFullAccess
  return s.permissionSafeAuto
}

function targetLabel(task: Pick<BridgeTaskView, 'target' | 'slotId' | 'webMode'>, s: UiStrings): string {
  if (task.target === 'web') {
    const idx = task.slotId?.split('-')[1]
    return task.webMode === 'task' ? s.targetWebTask(idx) : s.targetWebChat(idx)
  }
  const idx = task.slotId?.split('-')[1]
  return s.targetAppSlot(idx)
}

function taskStatusMeta(status: BridgeTaskView['status'], s: UiStrings): {
  label: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
} {
  if (status === 'needs_approval') return { label: s.statusNeedsApproval, tone: 'warning' }
  if (status === 'running') return { label: s.statusRunning, tone: 'accent' }
  if (status === 'queued') return { label: s.statusQueued, tone: 'neutral' }
  if (status === 'done') return { label: s.statusDone, tone: 'success' }
  if (status === 'cancelled') return { label: s.statusCancelled, tone: 'neutral' }
  return { label: s.statusFailed, tone: 'danger' }
}

function slotStatusMeta(status: BridgeSlotStatus, s: UiStrings): {
  label: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
} {
  if (status === 'idle') return { label: s.slotIdle, tone: 'success' }
  if (status === 'busy') return { label: s.slotBusy, tone: 'accent' }
  if (status === 'needs_approval') return { label: s.slotNeedsApproval, tone: 'warning' }
  if (status === 'error') return { label: s.slotError, tone: 'danger' }
  return { label: s.slotUninitialized, tone: 'neutral' }
}

function doctorTone(status: BridgeDoctorStatus): 'success' | 'warning' | 'danger' {
  if (status === 'ok') return 'success'
  if (status === 'warn') return 'warning'
  return 'danger'
}

function doctorLabel(status: BridgeDoctorStatus, s: UiStrings): string {
  if (status === 'ok') return s.doctorOk
  if (status === 'warn') return s.doctorWarn
  return s.doctorFail
}

async function refreshAll(): Promise<void> {
  const s = t(getCurrentLang())
  set(busy, true)
  set(actionFeedback, null)
  try {
    const next = await plugin.request('bridge.refresh')
    set(initError, null)
    set(bridgeState, next)
  } catch (err) {
    const msg = s.refreshFailed(err instanceof Error ? err.message : String(err))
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
  const s = t(getCurrentLang())
  const permission = nextVal as BridgePermission
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.setPermission', { permission })
    set(bridgeState, res.state)
    if (!res.ok) {
      setFeedback(s.permissionChangeFailed(res.error ?? s.unknownError), 'danger')
    }
  } catch (err) {
    setFeedback(s.permissionChangeFailed(err instanceof Error ? err.message : String(err)), 'danger')
  }
}

async function handleLanguageToggle(): Promise<void> {
  const current = getCurrentLang()
  const nextLang: BridgeLanguage = current === 'en' ? 'zh' : 'en'
  const s = t(current)
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.setLanguage', { language: nextLang })
    set(bridgeState, res.state)
    if (!res.ok) {
      setFeedback(s.languageChangeFailed(res.error ?? s.unknownError), 'danger')
    }
  } catch (err) {
    setFeedback(s.languageChangeFailed(err instanceof Error ? err.message : String(err)), 'danger')
  }
}

async function handleFocusGemini(taskId?: string): Promise<void> {
  const s = t(getCurrentLang())
  setFeedback(null)
  try {
    const res = taskId
      ? await plugin.request('bridge.focusGemini', { taskId })
      : await plugin.request('bridge.focusGemini')
    if (!res.ok) {
      setFeedback(s.focusGeminiFailed(res.error ?? s.unknownError), 'danger')
    }
  } catch (err) {
    setFeedback(s.focusGeminiFailed(err instanceof Error ? err.message : String(err)), 'danger')
  }
}

async function handleFocusCaller(taskId: string): Promise<void> {
  const s = t(getCurrentLang())
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.focusCaller', { taskId })
    if (res.ok) {
      setFeedback(res.message ?? s.focusCallerSuccessDefault, 'success')
    } else {
      setFeedback(res.error ?? s.focusCallerNotFoundDefault, 'danger')
    }
  } catch (err) {
    setFeedback(s.focusCallerFailed(err instanceof Error ? err.message : String(err)), 'danger')
  }
}

async function handleOpenResult(taskId: string): Promise<void> {
  const s = t(getCurrentLang())
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.openResult', { taskId })
    if (res.ok) {
      setFeedback(res.message ?? s.openResultSuccessDefault, 'success')
    } else {
      setFeedback(res.error ?? s.openResultFailed(s.unknownError), 'danger')
    }
  } catch (err) {
    setFeedback(s.openResultFailed(err instanceof Error ? err.message : String(err)), 'danger')
  }
}

async function handleCopyPath(taskId: string): Promise<void> {
  const s = t(getCurrentLang())
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.copyPath', { taskId })
    if (res.ok) {
      setFeedback(s.copyPathSuccess(shortenHomePath(res.path ?? '')), 'success')
    } else {
      setFeedback(res.error ?? s.copyPathFailed(s.unknownError), 'danger')
    }
  } catch (err) {
    setFeedback(s.copyPathFailed(err instanceof Error ? err.message : String(err)), 'danger')
  }
}

async function handleCopyInstallCommand(): Promise<void> {
  const s = t(getCurrentLang())
  setFeedback(null)
  const res = await plugin.request('bridge.copyInstallCommand').catch(() => null)
  if (res?.ok) setFeedback(s.copyInstallSuccess(res.command), 'success')
  else setFeedback(s.copyInstallFailed, 'danger')
}

async function handlePruneHistory(): Promise<void> {
  const s = t(getCurrentLang())
  set(busy, true)
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.pruneHistory', { dryRun: false })
    set(bridgeState, res.state)
    if (res.ok) {
      const r = res.result
      setFeedback(s.pruneSuccess(r.prunedTasks, r.prunedWebDirs, r.prunedAppDirs, r.keptTasks), 'success')
    } else {
      setFeedback(s.pruneFailed(res.error ?? s.unknownError), 'danger')
    }
  } catch (err) {
    setFeedback(s.pruneFailed(err instanceof Error ? err.message : String(err)), 'danger')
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
  const s = t(getCurrentLang())
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.cancelTask', { taskId })
    set(bridgeState, res.state)
    if (!res.ok && res.error) {
      setFeedback(s.cancelFailed(res.error), 'danger')
    }
  } catch (err) {
    setFeedback(s.cancelFailed(err instanceof Error ? err.message : String(err)), 'danger')
  }
}

async function handleReleaseSlot(slotId: string): Promise<void> {
  const s = t(getCurrentLang())
  setFeedback(null)
  try {
    const res = await plugin.request('bridge.releaseSlot', { slotId })
    set(bridgeState, res.state)
    if (!res.ok && res.error) {
      setFeedback(s.releaseSlotFailed(res.error), 'danger')
    }
  } catch (err) {
    setFeedback(s.releaseSlotFailed(err instanceof Error ? err.message : String(err)), 'danger')
  }
}

async function handleRunDoctor(): Promise<void> {
  const s = t(getCurrentLang())
  set(busy, true)
  setFeedback(null)
  try {
    const next = await plugin.request('bridge.runDoctor')
    set(bridgeState, next)
  } catch (err) {
    setFeedback(s.doctorFailed(err instanceof Error ? err.message : String(err)), 'danger')
  } finally {
    set(busy, false)
  }
}

function setTaskResultState(taskId: string, next: ResultLoadState): void {
  // Keep only a single expanded result so rendered tree stays well below Orca's 512 KiB cap.
  set(resultStates, { [taskId]: next })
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
        message: res.error ?? t(getCurrentLang()).readResultFailed(t(getCurrentLang()).unknownError),
      })
      return
    }
    const content = res.content ?? ''
    if (!content.trim()) {
      const s = t(getCurrentLang())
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
            ? s.waitingFirstOutput
            : (res.message ?? s.emptyResultFallback),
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
      message: t(getCurrentLang()).readResultFailed(err instanceof Error ? err.message : String(err)),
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
        message: res.error ?? t(getCurrentLang()).loadMoreFailed(t(getCurrentLang()).unknownError),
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
      message: t(getCurrentLang()).loadMoreFailed(err instanceof Error ? err.message : String(err)),
    })
  }
}

async function handleExportResult(task: BridgeTaskView): Promise<void> {
  const s = t(getCurrentLang())
  const parts: string[] = []
  let offset = 0
  let totalReadBytes = 0
  try {
    while (true) {
      const res = await plugin.request('bridge.readResult', {
        taskId: task.id,
        offset,
        maxBytes: EXPORT_PAGE_BYTES,
        currentTurnOnly: true,
      })
      if (!res.ok) {
        setFeedback(s.exportReadFailed(res.error ?? s.unknownError), 'danger')
        return
      }
      if (typeof res.totalBytes === 'number' && res.totalBytes > EXPORT_MAX_BYTES) {
        setFeedback(s.exportTooLarge(EXPORT_MAX_MB), 'danger')
        return
      }
      const chunk = res.content ?? ''
      if (chunk) {
        parts.push(chunk)
        totalReadBytes += utf8ByteLength(chunk)
        if (totalReadBytes > EXPORT_MAX_BYTES) {
          setFeedback(s.exportTooLarge(EXPORT_MAX_MB), 'danger')
          return
        }
      }
      if (!res.hasMore) break
      const nextOffset = typeof res.nextOffset === 'number' ? res.nextOffset : offset + utf8ByteLength(chunk)
      if (nextOffset <= offset) break
      offset = nextOffset
    }
  } catch (err) {
    setFeedback(s.exportReadFailed(err instanceof Error ? err.message : String(err)), 'danger')
    return
  }
  const content = parts.join('')
  if (!content) {
    setFeedback(s.exportEmpty, 'neutral')
    return
  }
  try {
    await files.saveAs({
      suggestedName: `${task.id}-result.md`,
      mimeType: 'text/markdown',
      data: content,
    })
  } catch (err) {
    setFeedback(s.exportFailed(err instanceof Error ? err.message : String(err)), 'danger')
  }
}

function renderTaskCard(task: BridgeTaskView, approvalTimeoutMin: number, s: UiStrings) {
  const meta = taskStatusMeta(task.status, s)
  const loadState = getFreshResultState(task)
  const ts = task.finishedAt ?? task.startedAt ?? task.createdAt
  const stopLossAt =
    approvalTimeoutMin > 0 && task.approvalRequiredAt !== null
      ? task.approvalRequiredAt + approvalTimeoutMin * 60 * 1000
      : null

  const tierLabel = [task.model, task.thinkingLevel].filter(Boolean).join(' / ')
  const modelValue = task.appliedModeLabel
    ? `${tierLabel || 'auto'} · ${s.actualLabel} ${task.appliedModeLabel}`
    : tierLabel
  const callerLabel = task.caller
    ? `${task.caller.agent ?? 'cli'} · ${task.caller.title || task.caller.repo || s.externalCli}`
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
    jumpKind === 'terminal' || jumpKind === 'bot_chat' ? s.jumpToSession : s.openWorkspace
  const jumpTooltip =
    jumpKind === 'terminal'
      ? s.jumpTerminalTooltip
      : jumpKind === 'bot_chat'
        ? s.jumpBotTooltip(task.caller?.repo ?? 'Bot')
        : s.jumpWorkspaceTooltip
  const kvItems = [
    { label: s.kvCarrier, value: targetLabel(task, s) },
    ...(modelValue ? [{ label: s.kvModelEffort, value: modelValue }] : []),
    ...(task.workType ? [{ label: s.kvWorkType, value: task.workType }] : []),
    ...(task.projectName ? [{ label: s.kvProject, value: task.projectName }] : []),
    ...(callerLabel ? [{ label: s.kvCaller, value: callerLabel }] : []),
    ...(task.resultPath
      ? [
          {
            label: s.kvResultFile,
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
      description={`${targetLabel(task, s)}${task.projectName ? ` · ${task.projectName}` : ''} · ${meta.label}`}
      defaultOpen={task.status === 'needs_approval' || task.status === 'running' || Boolean(loadState)}
    >
      <Stack gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone={meta.tone}>{meta.label}</Badge>
          <Badge tone="neutral">{targetLabel(task, s)}</Badge>
          {task.overflowedFromApp ? <Badge tone="accent">{s.overflowedToWeb}</Badge> : null}
          <Text muted size="xs">
            <RelativeTime at={ts} />
          </Text>
        </Row>

        <KeyValue label={s.taskInfoLabel} items={kvItems} />

        {typeof task.workspaceChanged === 'boolean' ? (
          <Text size="xs">{task.workspaceChanged ? s.workspaceChanged : s.workspaceUnchanged}</Text>
        ) : null}

        {task.status === 'needs_approval' ? (
          <Callout tone="warning" title={s.cardApprovalTitle} icon="warning">
            <Stack gap="xs">
              <Text size="xs">{task.approvalPrompt ?? s.cardApprovalFallback}</Text>
              {task.approvalReason ? <Text muted size="xs">{task.approvalReason}</Text> : null}
              {stopLossAt ? (
                <Text muted size="xs">
                  {s.autoStopLossLabel}<RelativeTime at={stopLossAt} />
                </Text>
              ) : (
                <Text muted size="xs">{s.noStopLossHint}</Text>
              )}
              <Row gap="xs">
                <Button tone="warning" size="xs" icon="open-external" onPress={() => void handleFocusGemini(task.id)}>
                  {s.focusGeminiToApprove}
                </Button>
                <Button variant="outline" tone="danger" size="xs" icon="stop" onPress={() => void handleCancelTask(task.id)}>
                  {s.stopTask}
                </Button>
              </Row>
            </Stack>
          </Callout>
        ) : null}

        {task.status === 'running' || task.status === 'queued' ? (
          <Row gap="xs" align="center" justify="between">
            <Row gap="xs" align="center">
              <Spinner label={s.runningSpinnerLabel} labelHidden />
              <Text muted size="xs">{task.routedReason}</Text>
            </Row>
            <Button variant="outline" tone="danger" size="xs" icon="stop" onPress={() => void handleCancelTask(task.id)}>
              {s.stop}
            </Button>
          </Row>
        ) : null}

        {task.error ? (
          <Callout tone="danger" title={s.execErrorTitle} icon="error">
            <Stack gap="xs">
              {task.attention?.next_steps.map((step) => (
                <Text key={step} size="xs">{step}</Text>
              ))}
              <Text muted={Boolean(task.attention)} size="xs">{task.error}</Text>
            </Stack>
          </Callout>
        ) : null}

        {task.note ? <Text muted size="xs">{task.note}</Text> : null}

        {loadState?.status === 'loading' ? (
          <Box padding="sm" border radius="md" background="card">
            <Skeleton shape="text" lines={3} label={s.loadingFullResultLabel} />
          </Box>
        ) : loadState?.status === 'error' ? (
          <Callout tone="danger" title={s.fullResultLoadErrorTitle} icon="error">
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
                    ? s.windowPrefix(formatBytes(loadState.windowStartOffset), formatBytes(loadState.loadedBytes), formatBytes(loadState.totalBytes))
                    : s.loadedPrefix(formatBytes(loadState.loadedBytes), formatBytes(Math.max(loadState.totalBytes, task.resultBytes)))}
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
                      {s.backToStart}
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
                        ? s.loadingShort
                        : nextReplacesWindow
                          ? s.loadNextWindowBtn(formatBytes(loadState.loadedBytes), formatBytes(loadState.totalBytes))
                          : s.loadMoreBtn(formatBytes(loadState.loadedBytes), formatBytes(loadState.totalBytes))}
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
                <Text size="xs">{loadState.message ?? s.emptyResultFallback}</Text>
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
                <Text muted size="xs">{s.noResultYet}</Text>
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
              {s.collapseResult}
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
                ? s.loadingShort
                : task.status === 'running'
                  ? s.viewLiveOutput
                  : s.loadFullResult}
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
              {s.openResult}
            </Button>
          ) : null}
          {task.resultPath ? (
            <Button
              variant="ghost"
              size="xs"
              icon="copy"
              onPress={() => void handleCopyPath(task.id)}
            >
              {s.copyPath}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="xs"
            icon="download"
            onPress={() => void handleExportResult(task)}
          >
            {s.exportFullResult}
          </Button>
        </Row>
      </Stack>
    </Collapsible>
  )
}

function renderSlotsList(slots: BridgeSlotView[], s: UiStrings) {
  if (slots.length === 0) {
    return (
      <EmptyState
        icon="layers"
        title={s.slotsEmptyTitle}
        description={s.slotsEmptyDesc}
      />
    )
  }

  return (
    <List label={s.slotsListLabel}>
      {slots.map((slot) => {
        const meta = slotStatusMeta(slot.status, s)
        const title =
          slot.target === 'app'
            ? s.slotAppTitle(slot.index)
            : s.slotWebTitle(slot.index)
        const descParts = [
          meta.label,
          slot.convTitle ?? slot.taskSpaceName ?? '',
          slot.mountDir ?? '',
          slot.lastError ?? '',
        ].filter((part) => part.length > 0)
        const canRelease =
          slot.status === 'error' ||
          (!slot.currentTaskId && (slot.status === 'busy' || slot.status === 'needs_approval'))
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
              {canRelease ? (
                <Button variant="ghost" size="xs" onPress={() => void handleReleaseSlot(slot.id)}>
                  {s.releaseSlot}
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
  const lang: BridgeLanguage = state?.config.language === 'en' ? 'en' : 'zh'
  const s = t(lang)

  if (!state) {
    if (loadErr) {
      return (
        <Callout tone="danger" title={s.loadStateErrorTitle} icon="error">
          <Stack gap="xs">
            <Text size="xs">{loadErr}</Text>
            <Button variant="outline" size="xs" icon="refresh" onPress={() => void refreshAll()}>
              {s.retry}
            </Button>
          </Stack>
        </Callout>
      )
    }
    return (
      <Stack gap="md">
        <Skeleton shape="text" lines={2} label={s.loadingStateLabel} />
        <Skeleton shape="block" label={s.loadingTasksLabel} />
      </Stack>
    )
  }

  const approvalTasks = state.tasks.filter((tItem) => tItem.status === 'needs_approval')
  const activeTasks = state.tasks.filter((tItem) => tItem.status === 'running' || tItem.status === 'queued')
  const finishedTasks = state.tasks.filter(
    (tItem) => tItem.status === 'done' || tItem.status === 'failed' || tItem.status === 'cancelled',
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
            label={s.defaultPermissionLabel}
            labelHidden
            value={state.config.defaultPermission}
            options={getPermissionOptions(s)}
            onChange={(val) => void handlePermissionChange(val)}
          />
          <Button
            variant="ghost"
            size="xs"
            tooltip={s.langToggleTooltip}
            disabled={isBusy}
            onPress={() => void handleLanguageToggle()}
          >
            {s.langToggleLabel}
          </Button>
          <IconButton
            icon="refresh"
            label={s.refreshLabel}
            tooltip={s.refreshTooltip}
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
              {s.dismiss}
            </Button>
          </Row>
        </Callout>
      ) : null}

      {approvalTasks.length > 0 ? (
        <Callout
          tone="warning"
          icon="warning"
          title={s.approvalBannerTitle(approvalTasks.length)}
        >
          <Stack gap="xs">
            <Text size="xs">
              {s.approvalBannerEntry(approvalTasks[0].title, approvalTasks[0].approvalPrompt ?? s.approvalBannerFallback)}
            </Text>
            <Text muted size="xs">
              {state.config.approvalTimeoutMin > 0
                ? s.approvalBannerTimeoutHint(state.config.approvalTimeoutMin)
                : s.approvalBannerNoTimeoutHint}
            </Text>
            <Row gap="xs">
              <Button tone="warning" size="sm" icon="open-external" onPress={() => void handleFocusGemini(approvalTasks[0].id)}>
                {s.focusGeminiToApprove}
              </Button>
              <Button variant="outline" tone="danger" size="sm" icon="stop" onPress={() => void handleCancelTask(approvalTasks[0].id)}>
                {s.stopTask}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      <Tabs
        label={s.tabsAriaLabel}
        value={tab}
        onChange={(nextTab) => {
          set(activeTab, nextTab)
          set(actionFeedback, null)
        }}
      >
        <Tab value="tasks" label={s.tabTasks} icon="activity">
          <Stack gap="sm">
            {state.tasks.length === 0 ? (
              <EmptyState
                icon="bot"
                title={s.emptyTasksTitle}
                description={s.emptyTasksDesc}
              />
            ) : (
              <Stack gap="sm">
                {approvalTasks.length > 0 ? (
                  <Stack gap="xs">
                    <Heading level={3}>{s.sectionNeedsApproval(approvalTasks.length)}</Heading>
                    {approvalTasks.map((tItem) => renderTaskCard(tItem, state.config.approvalTimeoutMin, s))}
                  </Stack>
                ) : null}

                {activeTasks.length > 0 ? (
                  <Stack gap="xs">
                    <Heading level={3}>{s.sectionActive(activeTasks.length)}</Heading>
                    {activeTasks.map((tItem) => renderTaskCard(tItem, state.config.approvalTimeoutMin, s))}
                  </Stack>
                ) : null}

                {finishedTasks.length > 0 ? (
                  <Stack gap="xs">
                    <Separator />
                    <Heading level={3}>
                      {s.sectionRecent(visibleFinished.length, finishedTasks.length)}
                    </Heading>
                    {visibleFinished.map((tItem) => renderTaskCard(tItem, state.config.approvalTimeoutMin, s))}
                    {finishedTasks.length > 12 ? (
                      <Button
                        variant="ghost"
                        size="xs"
                        icon={expandedFinished ? 'collapse' : 'expand'}
                        onPress={() => set(showAllFinished, !expandedFinished)}
                      >
                        {expandedFinished
                          ? s.collapseFinished
                          : s.showMoreFinished(finishedTasks.length - 12)}
                      </Button>
                    ) : null}
                  </Stack>
                ) : null}
              </Stack>
            )}
          </Stack>
        </Tab>

        <Tab value="slots" label={s.tabSlots} icon="layers">
          <Stack gap="sm">
            <Text muted size="xs">
              {s.slotsIntro(state.counts.appTotal + state.counts.webTotal)}
            </Text>
            {renderSlotsList(state.slots, s)}
          </Stack>
        </Tab>

        <Tab value="safety" label={s.tabEnv} icon="settings">
          <Stack gap="sm">
            <Row justify="between" align="center">
              <Heading level={3}>{s.resourcesHeading}</Heading>
              <Button variant="outline" size="xs" icon="delete" disabled={isBusy} onPress={() => void handlePruneHistory()}>
                {s.pruneHistory}
              </Button>
            </Row>

            {state.telemetry ? (
              <Card
                title={s.telemetryCardTitle}
                description={
                  state.telemetry.memory.available
                    ? s.telemetryDescWithMem(
                        state.telemetry.memory.totalRssMb,
                        state.telemetry.memory.systemPct,
                        formatBytes(state.telemetry.storage.totalBytes),
                      )
                    : s.telemetryDescNoMem(formatBytes(state.telemetry.storage.totalBytes))
                }
              >
                <Stack gap="xs">
                  <KeyValue
                    label={s.telemetryKvLabel}
                    items={[
                      ...(state.telemetry.memory.available
                        ? [
                            {
                              label: 'Gemini.app',
                              value: s.memDetail(state.telemetry.memory.geminiAppMb, s.procCount(state.telemetry.memory.geminiAppProcs)),
                            },
                            {
                              label: 'ego-browser',
                              value: s.memDetail(state.telemetry.memory.egoBrowserMb, s.procCount(state.telemetry.memory.egoBrowserProcs)),
                            },
                            {
                              label: s.memMcpLabel,
                              value: s.memDetail(state.telemetry.memory.mcpServersMb, s.instanceCount(state.telemetry.memory.mcpServerCount)),
                            },
                            {
                              label: s.memPollersLabel,
                              value: s.memDetail(state.telemetry.memory.pollersMb, s.procCount(state.telemetry.memory.pollerCount)),
                            },
                          ]
                        : []),
                      {
                        label: 'tasks/',
                        value: s.storageTasksVal(state.telemetry.storage.tasksCount, formatBytes(state.telemetry.storage.tasksBytes)),
                      },
                      {
                        label: 'task-files/',
                        value: s.storageDirsVal(state.telemetry.storage.taskFilesDirs, formatBytes(state.telemetry.storage.taskFilesBytes)),
                      },
                      {
                        label: 'events.jsonl',
                        value: `${formatBytes(state.telemetry.storage.eventsBytes)} / ${formatBytes(state.telemetry.storage.eventsLimitBytes)}`,
                      },
                      {
                        label: s.storageProjectsLabel,
                        value: s.storageProjectsVal(
                          state.telemetry.storage.projectHandoffDirs,
                          formatBytes(state.telemetry.storage.projectHandoffBytes),
                        ),
                      },
                    ]}
                  />
                  <Progress
                    label={s.eventsRotationLabel(eventsPctText)}
                    value={eventsPctNum}
                  />
                  <Text muted size="xs">
                    {s.retentionHint}
                  </Text>
                </Stack>
              </Card>
            ) : (
              <EmptyState
                icon="gauge"
                title={s.telemetryEmptyTitle}
                description={s.telemetryEmptyDesc}
              />
            )}

            <Separator />

            <Row justify="between" align="center">
              <Heading level={3}>{s.doctorHeading}</Heading>
              <Button variant="outline" size="xs" icon="refresh" disabled={isBusy} onPress={() => void handleRunDoctor()}>
                {s.rerunDoctor}
              </Button>
            </Row>

            {state.doctor ? (
              <Stack gap="xs">
                {state.doctor.items.map((item) => (
                  <Card key={item.id} title={item.label} description={item.detail}>
                    <Stack gap="xs">
                      <Badge tone={doctorTone(item.status)}>{doctorLabel(item.status, s)}</Badge>
                      {item.steps.map((step, sIdx) => (
                        <Text key={`${item.id}-${sIdx}`} muted size="xs">{step}</Text>
                      ))}
                      {item.id === 'mcp_binary' && item.status === 'fail' ? (
                        <Button variant="outline" size="xs" icon="copy" onPress={() => void handleCopyInstallCommand()}>
                          {s.copyInstallCommand}
                        </Button>
                      ) : null}
                    </Stack>
                  </Card>
                ))}
              </Stack>
            ) : (
              <EmptyState
                icon="settings"
                title={s.doctorEmptyTitle}
                description={s.doctorEmptyDesc}
              />
            )}

            <Separator />

            <Card title={s.safetyCardTitle}>
              <Stack gap="xs">
                <KeyValue
                  label={s.safetyKvLabel}
                  items={[
                    { label: s.kvDefaultPermission, value: permissionLabel(state.config.defaultPermission, s) },
                    { label: s.kvLanguage, value: lang === 'en' ? s.languageValueEn : s.languageValueZh },
                    { label: s.kvDefaultModel, value: state.config.defaultModel },
                    { label: s.kvDefaultEffort, value: state.config.defaultThinkingLevel },
                    ...(state.config.modelMenuKeywords
                      ? [{ label: s.kvModelMenuKeywords, value: state.config.modelMenuKeywords }]
                      : []),
                    { label: s.kvSlotLimits, value: `App ${state.config.maxAppSlots} + Web ${state.config.maxWebSlots}` },
                    {
                      label: s.kvApprovalTimeout,
                      value:
                        state.config.approvalTimeoutMin > 0
                          ? s.approvalTimeoutMinVal(state.config.approvalTimeoutMin)
                          : s.approvalTimeoutOff,
                    },
                    ...(state.doctor?.connectedFolders?.length
                      ? [{ label: s.kvConnectedFolders, value: state.doctor.connectedFolders.join(', ') }]
                      : []),
                  ]}
                />
                <Text muted size="xs">
                  {s.safetyFooter}
                </Text>
              </Stack>
            </Card>
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}
