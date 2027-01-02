import { execFile, spawn } from 'node:child_process'
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { taskAttention } from './core/attention.ts'
import { INSTALL_COMMAND } from './core/command-check.ts'
import { isPermissionLevel, loadConfig, readConfig, saveConfig } from './core/config.ts'
import { runDoctor } from './core/doctor.ts'
import { readResultText } from './core/handoff.ts'
import { isBridgeLanguage, t } from './core/i18n.ts'
import { BridgeOrchestrator } from './core/orchestrator.ts'
import { ensureStateDirs, resolveOrcaBin } from './core/paths.ts'
import {
  buildSnapshot,
  ensureSlotsLocked,
  hasDeadLeases,
  isBeingStopped,
  loadSlots,
  loadTask,
  loadTasks,
  pruneHistoryLocked,
  reapDeadLeasesLocked,
} from './core/store.ts'
import { stoppedNote } from './core/task-payload.ts'
import { collectResourceTelemetry } from './core/telemetry.ts'
import type { BridgeConfig, BridgeLanguage, BridgeSnapshot, SlotRecord, TaskRecord } from './core/types.ts'
import { GeminiAppDriver } from './drivers/gemini-app-driver.ts'
import { cleanAppliedModeLabel, GeminiWebDriver } from './drivers/gemini-web-driver.ts'
import type {
  BridgeReadResultOutput,
  BridgeStateView,
  BridgeTaskView,
  BridgeTelemetryView,
} from './protocol.ts'

const execFileAsync = promisify(execFile)

const STATUS_BAR_ID = 'gemini-bridge-status'
const POLL_INTERVAL_MS = 2000
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000
const TELEMETRY_TTL_MS = 15_000
const BOT_NAMES_TTL_MS = 60_000
const DEFAULT_STREAM_CHUNK_BYTES = 36_000
const MIN_STREAM_CHUNK_BYTES = 4_096
const MAX_STREAM_CHUNK_BYTES = 64_000
const MAX_FULL_EXPORT_BYTES = 512 * 1024
/** Orca refuses a notification with a longer body. */
const NOTIFICATION_BODY_MAX_CHARS = 1000
export const PANEL_PREVIEW_MAX_CHARS = 500
export const PANEL_MAX_TASKS = 25

let activeTimer: ReturnType<typeof setInterval> | null = null
let activeDisposables: { dispose(): void }[] = []
let lastPostedFingerprint = ''
let lastStatusBarJson = ''
/** What has been notified, or passed over, since the worker started. Nothing is kept on disk. */
let notified = new Set<string>()
let finishedBaselined = false
let syncing = false
let lastPruneAt = 0
let cachedTelemetry: BridgeTelemetryView | null = null
let cachedPluginKey: string | null = null
let cachedBotNames: { names: Set<string>; sampledAt: number } | null = null

async function openPluginPanel(
  logFn: (msg: string) => void,
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  if (process.env.GEMINI_BRIDGE_DISABLE_TIMER === '1') {
    return { ok: true, skipped: true }
  }
  const orcaBin = resolveOrcaBin()
  if (!cachedPluginKey) {
    try {
      const listOut = await execFileAsync(orcaBin, ['plugin', 'list', '--json'], { timeout: 3000 })
      const parsed = JSON.parse(listOut.stdout) as {
        ok?: boolean
        result?: { plugins?: Array<{ pluginKey?: string; status?: string }> }
      }
      const plugins = parsed?.result?.plugins ?? []
      const preferred =
        plugins.find((p) => p.pluginKey === 'local.gemini-bridge' && p.status === 'running') ??
        plugins.find((p) => p.pluginKey?.endsWith('.gemini-bridge') && p.status === 'running') ??
        plugins.find((p) => p.pluginKey === 'local.gemini-bridge') ??
        plugins.find((p) => p.pluginKey?.endsWith('.gemini-bridge'))
      cachedPluginKey = preferred?.pluginKey || 'local.gemini-bridge'
    } catch (err) {
      logFn(`plugin list skipped: ${err instanceof Error ? err.message : String(err)}`)
      cachedPluginKey = 'local.gemini-bridge'
    }
  }
  try {
    const out = await execFileAsync(
      orcaBin,
      ['plugin', 'open', cachedPluginKey, '--panel', 'gemini-bridge-panel', '--json'],
      { timeout: 5000 },
    )
    const parsed = JSON.parse(out.stdout) as { ok?: boolean; error?: { message?: string } }
    if (!parsed?.ok) {
      cachedPluginKey = null
      return { ok: false, error: parsed?.error?.message || t(loadConfig().language).workerCannotOpenPanel }
    }
    return { ok: true }
  } catch (err) {
    cachedPluginKey = null
    let message = err instanceof Error ? err.message : String(err)
    if (err && typeof err === 'object' && 'stdout' in err && typeof err.stdout === 'string') {
      try {
        const parsed = JSON.parse(err.stdout) as { error?: { message?: string } }
        if (parsed?.error?.message) message = parsed.error.message
      } catch {
        // Keep raw error message
      }
    }
    return { ok: false, error: message }
  }
}

function safeFileSize(filePath: string | null | undefined): number {
  if (!filePath) return 0
  try {
    return existsSync(filePath) ? statSync(filePath).size : 0
  } catch {
    return 0
  }
}

function normalizePathNoSlash(p: string): string {
  const resolved = path.resolve(p)
  return resolved === '/' ? resolved : resolved.replace(/\/+$/, '')
}

function copyTextToClipboard(text: string): Promise<boolean> {
  return new Promise((resolve) => {
    const cmd =
      process.platform === 'darwin'
        ? { bin: 'pbcopy', args: [] as string[] }
        : process.platform === 'win32'
          ? { bin: 'clip', args: [] as string[] }
          : { bin: 'xclip', args: ['-selection', 'clipboard'] }
    try {
      const child = spawn(cmd.bin, cmd.args, { stdio: ['pipe', 'ignore', 'ignore'] })
      child.on('error', () => {
        if (process.platform === 'linux') {
          try {
            const wl = spawn('wl-copy', [], { stdio: ['pipe', 'ignore', 'ignore'] })
            wl.stdin.on('error', () => {})
            wl.on('error', () => resolve(false))
            wl.on('close', (code) => resolve(code === 0))
            wl.stdin.write(text)
            wl.stdin.end()
          } catch {
            resolve(false)
          }
          return
        }
        resolve(false)
      })
      child.stdin.on('error', () => {})
      child.on('close', (code) => resolve(code === 0))
      child.stdin.write(text)
      child.stdin.end()
    } catch {
      resolve(false)
    }
  })
}

async function revealInFileManager(filePath: string): Promise<{ ok: boolean; error?: string }> {
  try {
    if (process.platform === 'darwin') {
      await execFileAsync('/usr/bin/open', ['-R', filePath])
      return { ok: true }
    }
    if (process.platform === 'win32') {
      await execFileAsync('explorer.exe', [`/select,${filePath}`])
      return { ok: true }
    }
    await execFileAsync('xdg-open', [path.dirname(filePath)])
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function getBotNames(logFn: (msg: string) => void): Promise<Set<string>> {
  if (process.env.GEMINI_BRIDGE_DISABLE_TIMER === '1') {
    return new Set()
  }
  const now = Date.now()
  if (cachedBotNames && now - cachedBotNames.sampledAt < BOT_NAMES_TTL_MS) {
    return cachedBotNames.names
  }
  const names = new Set<string>()
  try {
    const out = await execFileAsync(resolveOrcaBin(), ['bot', 'list', '--json'], { timeout: 3000 })
    const parsed = JSON.parse(out.stdout) as {
      ok?: boolean
      result?: { bots?: Array<{ name?: string }> }
    }
    for (const bot of parsed?.result?.bots ?? []) {
      if (bot.name && typeof bot.name === 'string') {
        names.add(bot.name)
      }
    }
    cachedBotNames = { names, sampledAt: now }
  } catch (err) {
    logFn(`bot list skipped: ${err instanceof Error ? err.message : String(err)}`)
    cachedBotNames = { names: cachedBotNames?.names ?? names, sampledAt: now }
  }
  return cachedBotNames.names
}

async function openBotChat(
  botName: string,
  sessionId: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const out = await execFileAsync(
      resolveOrcaBin(),
      ['bot', 'chats', 'open', sessionId, '--bot', botName, '--focus', '--json'],
      { timeout: 5000 },
    )
    const parsed = JSON.parse(out.stdout) as { ok?: boolean; error?: { message?: string } }
    if (!parsed?.ok) {
      return { ok: false, error: parsed?.error?.message || t(loadConfig().language).workerCannotOpenBotChat }
    }
    return { ok: true }
  } catch (err) {
    let message = err instanceof Error ? err.message : String(err)
    if (err && typeof err === 'object' && 'stdout' in err && typeof err.stdout === 'string') {
      try {
        const parsed = JSON.parse(err.stdout) as { error?: { message?: string } }
        if (parsed?.error?.message) message = parsed.error.message
      } catch {
        // Keep raw error message
      }
    }
    return { ok: false, error: message }
  }
}

export function readFileChunkUtf8(
  filePath: string,
  offset = 0,
  maxBytes = DEFAULT_STREAM_CHUNK_BYTES,
): {
  content: string
  totalBytes: number
  offset: number
  nextOffset: number
  hasMore: boolean
} {
  const fd = openSync(filePath, 'r')
  try {
    const totalBytes = fstatSync(fd).size
    const safeOffset = Math.max(0, Math.min(totalBytes, Math.floor(offset)))
    const safeMax = Math.max(
      MIN_STREAM_CHUNK_BYTES,
      Math.min(MAX_STREAM_CHUNK_BYTES, Math.floor(maxBytes)),
    )
    const remaining = totalBytes - safeOffset
    if (remaining <= 0) {
      return { content: '', totalBytes, offset: safeOffset, nextOffset: safeOffset, hasMore: false }
    }
    const readLen = Math.min(safeMax, remaining)
    const buf = Buffer.allocUnsafe(readLen)
    const bytesRead = readSync(fd, buf, 0, readLen, safeOffset)
    if (bytesRead <= 0) {
      return { content: '', totalBytes, offset: safeOffset, nextOffset: safeOffset, hasMore: false }
    }

    let validEnd = bytesRead
    if (safeOffset + bytesRead < totalBytes) {
      let leadIdx = bytesRead - 1
      while (leadIdx >= 0 && bytesRead - 1 - leadIdx < 3 && (buf[leadIdx] & 0xc0) === 0x80) {
        leadIdx -= 1
      }
      if (leadIdx >= 0) {
        const lead = buf[leadIdx]
        const expectedLen =
          (lead & 0x80) === 0
            ? 1
            : (lead & 0xe0) === 0xc0
              ? 2
              : (lead & 0xf0) === 0xe0
                ? 3
                : (lead & 0xf8) === 0xf0
                  ? 4
                  : 1
        if (leadIdx + expectedLen > bytesRead) {
          validEnd = leadIdx
        }
      }
      if (validEnd > 0) {
        const minNlIdx = Math.floor(validEnd / 2)
        for (let i = validEnd - 1; i >= minNlIdx; i -= 1) {
          if (buf[i] === 0x0a) {
            validEnd = i + 1
            break
          }
        }
      }
    }

    if (validEnd <= 0) {
      validEnd = bytesRead
    }
    const nextOffset = safeOffset + validEnd
    return {
      content: buf.subarray(0, validEnd).toString('utf8'),
      totalBytes,
      offset: safeOffset,
      nextOffset,
      hasMore: nextOffset < totalBytes,
    }
  } finally {
    closeSync(fd)
  }
}

export function toTaskView(
  task: TaskRecord,
  botNames?: ReadonlySet<string>,
  language: BridgeLanguage = 'zh',
  slots: SlotRecord[] = [],
): BridgeTaskView {
  const attention = taskAttention(task, language, slots)
  const note = stoppedNote(task, language)
  const rawPreview = task.resultPreview ?? ''
  const resultPreview =
    rawPreview.length > PANEL_PREVIEW_MAX_CHARS
      ? `${rawPreview.slice(0, PANEL_PREVIEW_MAX_CHARS)}…`
      : rawPreview
  const jumpKind: BridgeTaskView['caller'] extends infer _ ? 'terminal' | 'bot_chat' | 'workspace' | null : never =
    !task.caller
      ? null
      : task.caller.terminalId
        ? 'terminal'
        : task.caller.sessionId && task.caller.repo && botNames?.has(task.caller.repo)
          ? 'bot_chat'
          : task.caller.workspaceId || task.caller.cwd || task.projectDir
            ? 'workspace'
            : null
  return {
    id: task.id,
    title: task.title,
    target: task.target,
    webMode: task.webMode ?? null,
    status: task.status,
    projectName: task.projectDir ? path.basename(task.projectDir) : null,
    projectDir: task.projectDir,
    slotId: task.slotId,
    model: task.model ?? null,
    thinkingLevel: task.thinkingLevel ?? null,
    workType: task.workType ?? null,
    appliedModeLabel: cleanAppliedModeLabel(task.appliedModeLabel),
    caller: task.caller
      ? {
          agent: task.caller.agent ?? null,
          sessionId: task.caller.sessionId ?? null,
          terminalId: task.caller.terminalId ?? null,
          paneKey: task.caller.paneKey ?? null,
          workspaceId: task.caller.workspaceId ?? null,
          title: task.caller.title ?? null,
          repo: task.caller.repo ?? null,
          cwd: task.caller.cwd ?? null,
          jumpKind,
        }
      : null,
    resultPath: task.resultPath,
    resultBytes: safeFileSize(task.resultPath),
    resultPreview,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    approvalRequiredAt: task.approvalRequiredAt,
    approvalPrompt: task.approvalPrompt,
    approvalReason: task.approvalReason,
    error: task.error,
    reason: task.reason,
    ...(attention ? { attention } : {}),
    ...(note ? { note } : {}),
    overflowedFromApp: task.overflowedFromApp,
    routedReason: task.routedReason,
    workspaceChanged: task.workspace?.changed ?? null,
  }
}

export function snapshotToView(
  snap: BridgeSnapshot,
  telemetry: BridgeTelemetryView | null = null,
  botNames?: ReadonlySet<string>,
): BridgeStateView {
  return {
    updatedAt: snap.updatedAt,
    config: {
      language: snap.config.language,
      defaultPermission: snap.config.defaultPermission,
      defaultModel: snap.config.defaultModel,
      defaultThinkingLevel: snap.config.defaultThinkingLevel,
      modelMenuKeywords: snap.config.modelMenuKeywords,
      maxAppSlots: snap.config.maxAppSlots,
      maxWebSlots: snap.config.maxWebSlots,
      approvalTimeoutMin: snap.config.approvalTimeoutMin,
      webEnabled: snap.config.webEnabled,
      webAllowOverflow: snap.config.webAllowOverflow,
      egoServerName: snap.config.egoServerName,
      systemNotifications: snap.config.systemNotifications,
    },
    counts: { ...snap.counts },
    tasks: snap.tasks.map((task) => toTaskView(task, botNames, snap.config.language, snap.slots)),
    slots: snap.slots.map((s) => ({
      id: s.id,
      target: s.target,
      index: s.index,
      status: s.status,
      convTitle: s.convTitle,
      mountDir: s.mountDir,
      taskSpaceName: s.taskSpaceName,
      currentTaskId: s.currentTaskId,
      lastError: s.lastError,
    })),
    // Its sentences are stored as they were written, so in another language it counts as not run yet.
    doctor: snap.doctor && snap.doctor.language === snap.config.language
      ? {
          checkedAt: snap.doctor.checkedAt,
          ok: snap.doctor.ok,
          items: snap.doctor.items.map((item) => ({
            id: item.id,
            label: item.label,
            status: item.status,
            detail: item.detail,
            steps: [...item.steps],
          })),
          connectedFolders: [...(snap.doctor.connectedFolders ?? [])],
        }
      : null,
    telemetry,
  }
}

function buildStateFingerprint(view: BridgeStateView): string {
  return JSON.stringify({
    counts: view.counts,
    config: view.config,
    tasks: view.tasks.map((t) => [
      t.id,
      t.status,
      t.resultPath,
      t.resultBytes,
      t.appliedModeLabel,
      t.approvalPrompt,
      t.error,
      t.resultPreview.length,
      t.resultPreview.slice(-40),
      t.finishedAt ?? 0,
    ]),
    slots: view.slots.map((s) => [s.id, s.status, s.currentTaskId, s.convTitle, s.lastError]),
    doctorAt: view.doctor?.checkedAt ?? 0,
  })
}

const SYNCED_SETTING_KEYS = new Set<keyof BridgeConfig>([
  'language',
  'defaultPermission',
  'defaultModel',
  'defaultThinkingLevel',
  'modelMenuKeywords',
  'maxAppSlots',
  'maxWebSlots',
  'approvalTimeoutMin',
  'webEnabled',
  'webAllowOverflow',
  'egoServerName',
  'systemNotifications',
])

/**
 * config.json is what every task runs with, whoever wrote it, so at startup the settings page follows it.
 * The other way round only when there is no readable config.json.
 */
async function syncSettingsAtStartup(orca: OrcaWorkerApi): Promise<void> {
  try {
    const settings = await orca.settings.get()
    const config = readConfig()
    if (!config) {
      saveConfig(Object.fromEntries([...SYNCED_SETTING_KEYS].map((key) => [key, settings[key]])))
    } else {
      for (const key of SYNCED_SETTING_KEYS) {
        if (settings[key] === config[key]) continue
        await orca.settings.set(key, config[key]).catch((err) => {
          orca.log(`settings.set(${key}) failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    }
    await ensureSlotsLocked(loadConfig())
  } catch (err) {
    orca.log(`syncSettingsAtStartup failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function syncSettingKeyToDisk(orca: OrcaWorkerApi, changed: string): Promise<void> {
  const key = changed as keyof BridgeConfig
  if (!SYNCED_SETTING_KEYS.has(key)) return
  try {
    const val = await orca.settings.get(key)
    if (val === undefined) return
    // Orca reports our own settings.set too, and config.json has that value already.
    if (val !== loadConfig()[key]) saveConfig({ [key]: val })
    if (key === 'maxAppSlots' || key === 'maxWebSlots') {
      await ensureSlotsLocked(loadConfig())
    }
  } catch (err) {
    orca.log(`syncSettingKeyToDisk(${key}) failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** True the first time a key is seen, which is the only time it may be notified. */
function firstSight(key: string): boolean {
  if (notified.has(key)) return false
  notified.add(key)
  return true
}

async function showNotification(
  orca: OrcaWorkerApi,
  { title, body }: { title: string; body: string },
): Promise<void> {
  try {
    await orca.host.call('notifications.show', {
      title,
      body:
        body.length > NOTIFICATION_BODY_MAX_CHARS
          ? `${body.slice(0, NOTIFICATION_BODY_MAX_CHARS - 1)}…`
          : body,
    })
  } catch (err) {
    orca.log(`notifications.show skipped: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function finishedNotice(task: TaskRecord, language: BridgeLanguage): { title: string; body: string } {
  const s = t(language)
  if (task.status === 'done') {
    return { title: s.notifyDoneTitle(task.title), body: s.notifyDoneBody }
  }
  return { title: s.notifyFailedTitle(task.title), body: task.error ?? s.unknownError }
}

/**
 * Reads every record, not the panel's list: that one has room for 25 and, past 60 records, skips old
 * ids, so a follow-up on an old task drops out of it on finishing. A round is told apart by when it
 * finished. The first pass after activation only marks what had finished before. One that ran out of time
 * waits for a later pass until it is known whether Gemini stopped.
 */
async function notifyFinishedTasks(
  orca: OrcaWorkerApi,
  config: BridgeStateView['config'],
): Promise<void> {
  const announce = finishedBaselined && config.systemNotifications
  finishedBaselined = true
  // All are marked before the first await, so an overlapping pass cannot send what this one passes over.
  const slots = loadSlots()
  const fresh = loadTasks(undefined, 0).filter(
    (task) =>
      (task.status === 'done' || task.status === 'failed') &&
      !isBeingStopped(task, slots) &&
      firstSight(`finished:${task.id}:${task.finishedAt ?? 0}`),
  )
  if (!announce) return
  for (const task of fresh) {
    await showNotification(orca, finishedNotice(task, config.language ?? 'zh'))
  }
}

async function updateStatusBarAndNotifications(
  orca: OrcaWorkerApi,
  view: BridgeStateView,
): Promise<void> {
  const s = t(view.config.language ?? 'zh')
  const { needsApproval, running, appBusy, appTotal, webBusy, webTotal } = view.counts
  const statusParams =
    needsApproval > 0
      ? {
          id: STATUS_BAR_ID,
          text: s.statusBarApproval(needsApproval),
          icon: 'warning' as const,
          tone: 'warning' as const,
          tooltip: s.statusBarApprovalTooltip(needsApproval),
        }
      : running > 0
        ? {
            id: STATUS_BAR_ID,
            text: s.statusBarRunning(running),
            icon: 'activity' as const,
            tone: 'accent' as const,
            tooltip: `App ${appBusy}/${appTotal} · Web ${webBusy}/${webTotal}`,
          }
        : {
            id: STATUS_BAR_ID,
            text: s.statusBarIdle,
            icon: 'bot' as const,
            tone: 'neutral' as const,
            tooltip: `App 0/${appTotal} · Web 0/${webTotal}`,
          }

  const nextStatusJson = JSON.stringify(statusParams)
  if (nextStatusJson !== lastStatusBarJson) {
    try {
      await orca.host.call('statusBar.update', statusParams)
      lastStatusBarJson = nextStatusJson
    } catch (err) {
      orca.log(`statusBar.update skipped: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const activeApprovalKeys = new Set(
    view.tasks
      .filter((tItem) => tItem.status === 'needs_approval')
      .map((tItem) => `approval:${tItem.id}:${tItem.approvalRequiredAt ?? 0}`),
  )
  // Finished keys stay: a follow-up that fails to send puts the previous round back as it was.
  for (const key of notified) {
    if (key.startsWith('approval:') && !activeApprovalKeys.has(key)) {
      notified.delete(key)
    }
  }

  if (!view.config.systemNotifications) return

  for (const task of view.tasks) {
    if (task.status !== 'needs_approval') continue
    if (!firstSight(`approval:${task.id}:${task.approvalRequiredAt ?? 0}`)) continue
    const prompt = task.approvalPrompt ?? s.notifyApprovalFallback
    await showNotification(orca, {
      title: s.notifyApprovalTitle(task.title),
      body:
        view.config.approvalTimeoutMin > 0
          ? s.notifyApprovalWithTimeout(prompt, view.config.approvalTimeoutMin)
          : s.notifyApprovalNoTimeout(prompt),
    })
  }
}

export function readTaskResultRobust(
  taskId: string,
  opts?: { offset?: number; maxBytes?: number; full?: boolean; currentTurnOnly?: boolean },
): BridgeReadResultOutput {
  const s = t(loadConfig().language)
  const task = loadTask(taskId)
  if (!task) {
    return {
      ok: false,
      exists: false,
      content: '',
      totalChars: 0,
      totalBytes: 0,
      offset: 0,
      nextOffset: 0,
      hasMore: false,
      path: null,
      error: s.workerTaskNotFound(taskId),
    }
  }

  let chosenPath: string | null = null
  let fallbackMessage: string | undefined

  if (task.resultPath && existsSync(task.resultPath) && safeFileSize(task.resultPath) > 0) {
    chosenPath = task.resultPath
  } else if (!opts?.currentTurnOnly) {
    for (let i = task.followups.length - 1; i >= 0; i--) {
      const fp = task.followups[i].resultPath
      if (!fp || fp === task.resultPath || !existsSync(fp)) continue
      if (safeFileSize(fp) > 0) {
        chosenPath = fp
        fallbackMessage = s.workerFallbackHistoryMsg
        break
      }
    }
  }

  if (!chosenPath) {
    return {
      ok: true,
      exists: existsSync(task.resultPath),
      content: '',
      totalChars: 0,
      totalBytes: 0,
      offset: 0,
      nextOffset: 0,
      hasMore: false,
      path: task.resultPath,
      message: s.emptyResultFallback,
    }
  }

  if (opts?.full === true) {
    const size = safeFileSize(chosenPath)
    if (size > MAX_FULL_EXPORT_BYTES) {
      return {
        ok: false,
        exists: true,
        content: '',
        totalChars: 0,
        totalBytes: size,
        offset: 0,
        nextOffset: 0,
        hasMore: true,
        path: chosenPath,
        error: s.workerFullExportTooLarge,
      }
    }
    const content = readResultText(chosenPath)
    return {
      ok: true,
      exists: true,
      content,
      totalChars: content.length,
      totalBytes: size,
      offset: 0,
      nextOffset: size,
      hasMore: false,
      path: chosenPath,
      ...(fallbackMessage ? { message: fallbackMessage } : {}),
    }
  }

  const chunk = readFileChunkUtf8(chosenPath, opts?.offset ?? 0, opts?.maxBytes ?? DEFAULT_STREAM_CHUNK_BYTES)
  return {
    ok: true,
    exists: true,
    content: chunk.content,
    totalChars: chunk.content.length,
    totalBytes: chunk.totalBytes,
    offset: chunk.offset,
    nextOffset: chunk.nextOffset,
    hasMore: chunk.hasMore,
    path: chosenPath,
    ...(fallbackMessage ? { message: fallbackMessage } : {}),
  }
}

function getOrSampleTelemetry(
  snap: BridgeSnapshot,
  force = false,
): BridgeTelemetryView | null {
  if (!force && cachedTelemetry) {
    return cachedTelemetry
  }
  if (!force && !cachedTelemetry) {
    return null
  }
  cachedTelemetry = collectResourceTelemetry({
    tasks: snap.tasks,
    skipProcessScan: process.env.GEMINI_BRIDGE_DISABLE_TIMER === '1',
  })
  return cachedTelemetry
}

export default function activate(orca: OrcaWorkerApi): void {
  ensureStateDirs()
  lastPostedFingerprint = ''
  lastStatusBarJson = ''
  notified = new Set<string>()
  finishedBaselined = false
  activeDisposables = []
  lastPruneAt = 0
  cachedTelemetry = null

  const language = () => loadConfig().language
  const appDriver = new GeminiAppDriver({ language })
  const webDriver = new GeminiWebDriver({ language })
  const orchestrator = new BridgeOrchestrator({ appDriver, webDriver })

  const readCurrentView = (forceTelemetry = false): BridgeStateView => {
    const snap = buildSnapshot(undefined, undefined, { maxTasks: PANEL_MAX_TASKS })
    const telemetry = getOrSampleTelemetry(snap, forceTelemetry)
    return snapshotToView(snap, telemetry, cachedBotNames?.names)
  }

  const pushState = async (force = false, forceTelemetry = false): Promise<BridgeStateView> => {
    if (hasDeadLeases()) {
      await reapDeadLeasesLocked()
    }
    if (force || !cachedBotNames) {
      await getBotNames((m) => orca.log(m))
    }
    const view = readCurrentView(forceTelemetry)
    const fp = buildStateFingerprint(view)
    if (force || fp !== lastPostedFingerprint) {
      lastPostedFingerprint = fp
      orca.panels.post('bridge.stateChanged', view)
      await updateStatusBarAndNotifications(orca, view)
    }
    // Outside the check above: a task the panel does not list can finish without changing the view.
    await notifyFinishedTasks(orca, view.config)
    return view
  }

  activeDisposables.push(
    orca.panels.handle('bridge.getState', async () => {
      return readCurrentView(!cachedTelemetry)
    }),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.refresh', async () => {
      return pushState(true, true)
    }),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.focusGemini', async (input) => {
      const taskId = input?.taskId
      const convTitle = taskId ? (loadTask(taskId)?.convTitle ?? null) : null
      return appDriver.focusWindow(convTitle, taskId)
    }),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.focusCaller', async ({ taskId }) => {
      const s = t(loadConfig().language)
      const task = loadTask(taskId)
      if (!task) {
        return { ok: false, error: s.workerTaskNotFound(taskId) }
      }
      const caller = task.caller
      if (!caller) {
        return { ok: false, error: s.workerNoCaller }
      }

      let targetTerminalId = caller.terminalId
      if (!targetTerminalId && caller.sessionId) {
        try {
          const listRes = await orca.host.call(
            'agents.list',
            caller.workspaceId ? { workspaceId: caller.workspaceId } : undefined,
          )
          const hit = listRes.agents.find((a) => a.sessionId === caller.sessionId && a.terminalId)
          if (hit?.terminalId) targetTerminalId = hit.terminalId
        } catch (err) {
          orca.log(`agents.list skipped: ${err instanceof Error ? err.message : String(err)}`)
        }
      }

      if (targetTerminalId) {
        try {
          const res = await orca.host.call('terminal.focus', { terminalId: targetTerminalId })
          if (res.focused) {
            return { ok: true, mode: 'terminal' as const, message: s.workerJumpedTerminal }
          }
        } catch (err) {
          orca.log(`terminal.focus skipped: ${err instanceof Error ? err.message : String(err)}`)
        }
      }

      if (
        caller.sessionId &&
        caller.repo &&
        process.env.GEMINI_BRIDGE_DISABLE_TIMER !== '1'
      ) {
        const botNames = await getBotNames((m) => orca.log(m))
        if (botNames.has(caller.repo)) {
          const opened = await openBotChat(caller.repo, caller.sessionId)
          if (opened.ok) {
            return {
              ok: true,
              mode: 'bot_chat' as const,
              message: s.workerJumpedBot(caller.repo),
            }
          }
          orca.log(`bot chats open skipped: ${opened.error ?? 'unknown'}`)
        }
      }

      let targetWorkspaceId = caller.workspaceId
      if (!targetWorkspaceId && (caller.cwd || task.projectDir)) {
        const wantedDir = normalizePathNoSlash(caller.cwd || task.projectDir!)
        try {
          const wsRes = await orca.host.call('workspace.list')
          let best: { id: string; len: number } | null = null
          for (const ws of wsRes.workspaces) {
            if (!ws.path) continue
            const normWs = normalizePathNoSlash(ws.path)
            if (wantedDir === normWs || wantedDir.startsWith(`${normWs}/`)) {
              if (!best || normWs.length > best.len) {
                best = { id: ws.id, len: normWs.length }
              }
            }
          }
          if (best) targetWorkspaceId = best.id
        } catch (err) {
          orca.log(`workspace.list skipped: ${err instanceof Error ? err.message : String(err)}`)
        }
      }

      if (targetWorkspaceId) {
        try {
          await orca.host.call('workspace.open', { workspaceId: targetWorkspaceId })
          return {
            ok: true,
            mode: 'workspace' as const,
            message: caller.title
              ? s.workerOpenedWorkspaceWithTitle(caller.title)
              : s.workerOpenedWorkspace,
          }
        } catch (err) {
          return {
            ok: false,
            error: s.workerOpenWorkspaceFailed(err instanceof Error ? err.message : String(err)),
          }
        }
      }

      return { ok: false, error: s.workerCannotJump }
    }),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.openResult', async ({ taskId }) => {
      const s = t(loadConfig().language)
      const task = loadTask(taskId)
      if (!task) {
        return { ok: false, error: s.workerTaskNotFound(taskId) }
      }
      if (!task.resultPath || !existsSync(task.resultPath)) {
        return { ok: false, error: s.workerResultMissingOrPruned }
      }
      const normResult = normalizePathNoSlash(task.resultPath)
      try {
        const wsRes = await orca.host.call('workspace.list')
        let best: { id: string; path: string } | null = null
        for (const ws of wsRes.workspaces) {
          if (!ws.path) continue
          const normWs = normalizePathNoSlash(ws.path)
          if (normResult.startsWith(`${normWs}/`)) {
            if (!best || normWs.length > best.path.length) {
              best = { id: ws.id, path: normWs }
            }
          }
        }
        if (best) {
          const relPath = path.relative(best.path, normResult)
          await orca.host.call('workspace.open', { workspaceId: best.id })
          await orca.host.call('editor.open', { workspaceId: best.id, path: relPath })
          return { ok: true, mode: 'editor' as const, message: s.workerOpenedInEditorAt(relPath) }
        }
      } catch (err) {
        orca.log(`editor.open fallback: ${err instanceof Error ? err.message : String(err)}`)
      }

      const revealed = await revealInFileManager(task.resultPath)
      if (revealed.ok) {
        return { ok: true, mode: 'finder' as const, message: s.workerRevealedInFolder }
      }
      return { ok: false, error: s.workerOpenFailed(revealed.error ?? s.unknownError) }
    }),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.copyPath', async ({ taskId }) => {
      const s = t(loadConfig().language)
      const task = loadTask(taskId)
      if (!task || !task.resultPath) {
        return { ok: false, error: s.workerNoResultPath(taskId) }
      }
      const copied = await copyTextToClipboard(task.resultPath)
      if (!copied) {
        return { ok: false, path: task.resultPath, error: s.workerCopyFailed }
      }
      return { ok: true, path: task.resultPath }
    }),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.copyInstallCommand', async () => ({
      ok: await copyTextToClipboard(INSTALL_COMMAND),
      command: INSTALL_COMMAND,
    })),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.pruneHistory', async (input) => {
      try {
        const result = await pruneHistoryLocked({ dryRun: Boolean(input?.dryRun) })
        const state = await pushState(true, true)
        return { ok: true, result, state }
      } catch (err) {
        return {
          ok: false,
          result: {
            dryRun: Boolean(input?.dryRun),
            prunedTasks: 0,
            prunedWebDirs: 0,
            prunedAppDirs: 0,
            prunedOrphanWebDirs: 0,
            keptTasks: 0,
          },
          state: readCurrentView(false),
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.cancelTask', async ({ taskId }) => {
      try {
        await orchestrator.cancel(taskId)
        const state = await pushState(true, false)
        return { ok: true, state }
      } catch (err) {
        return {
          ok: false,
          state: readCurrentView(false),
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.setPermission', async ({ permission }) => {
      const s = t(loadConfig().language)
      if (!isPermissionLevel(permission)) {
        return { ok: false, state: readCurrentView(false), error: s.workerSettingUpdateFailed('invalid permission') }
      }
      try {
        await orca.settings.set('defaultPermission', permission)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        orca.log(`settings.set(defaultPermission) failed: ${msg}`)
        return { ok: false, state: readCurrentView(false), error: s.workerSettingUpdateFailed(msg) }
      }
      saveConfig({ defaultPermission: permission })
      const state = await pushState(true, false)
      return { ok: true, state }
    }),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.setLanguage', async ({ language }) => {
      const s = t(loadConfig().language)
      if (!isBridgeLanguage(language)) {
        return { ok: false, state: readCurrentView(false), error: s.workerSettingUpdateFailed('invalid language') }
      }
      try {
        await orca.settings.set('language', language)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        orca.log(`settings.set(language) failed: ${msg}`)
        return { ok: false, state: readCurrentView(false), error: s.workerSettingUpdateFailed(msg) }
      }
      saveConfig({ language })
      const state = await pushState(true, false)
      return { ok: true, state }
    }),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.runDoctor', async () => {
      runDoctor()
      return pushState(true, true)
    }),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.releaseSlot', async ({ slotId }) => {
      try {
        await orchestrator.releaseSlot(slotId)
        const state = await pushState(true, false)
        return { ok: true, state }
      } catch (err) {
        return {
          ok: false,
          state: readCurrentView(false),
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }),
  )

  activeDisposables.push(
    orca.panels.handle('bridge.readResult', async (input) => {
      return readTaskResultRobust(input.taskId, input)
    }),
  )

  activeDisposables.push(
    orca.commands.register('gemini-bridge.openPanel', async () => {
      const view = await pushState(true, true)
      const s = t(view.config.language ?? 'zh')
      const opened = await openPluginPanel((m) => orca.log(m))
      if (!opened.ok) {
        return s.workerOpenPanelFailed(opened.error ?? s.unknownError)
      }
      return s.workerOpenPanelSummary(
        view.counts.appBusy,
        view.counts.appTotal,
        view.counts.webBusy,
        view.counts.webTotal,
        view.counts.needsApproval,
      )
    }),
  )

  activeDisposables.push(
    orca.commands.register('gemini-bridge.runDoctor', async () => {
      const report = runDoctor()
      const s = t(loadConfig().language)
      await pushState(true, true)
      return report.ok ? s.workerDoctorOk : s.workerDoctorWarn
    }),
  )

  activeDisposables.push(
    orca.commands.register('gemini-bridge.focusGemini', async () => {
      const s = t(loadConfig().language)
      const res = await appDriver.focusWindow()
      return res.ok ? s.workerFocusOk : s.workerFocusFailed(res.error ?? s.unknownError)
    }),
  )

  activeDisposables.push(
    orca.settings.onDidChange(({ key }) => {
      void syncSettingKeyToDisk(orca, key)
        .then(() => pushState(true, false))
        .catch((err) => {
          orca.log(`onDidChange failed: ${err instanceof Error ? err.message : String(err)}`)
        })
    }),
  )

  void syncSettingsAtStartup(orca)
    .then(() => pushState(true, true))
    .catch((err) => {
      orca.log(`initial sync failed: ${err instanceof Error ? err.message : String(err)}`)
    })

  if (process.env.GEMINI_BRIDGE_DISABLE_TIMER !== '1') {
    const maybePrune = () => {
      const now = Date.now()
      if (now - lastPruneAt < PRUNE_INTERVAL_MS) return
      lastPruneAt = now
      void pruneHistoryLocked().catch((err) => {
        orca.log(`pruneHistoryLocked skipped: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
    maybePrune()
    activeTimer = setInterval(() => {
      if (syncing) return
      syncing = true
      maybePrune()
      void pushState(false, false)
        .catch((err) => {
          orca.log(`timer pushState failed: ${err instanceof Error ? err.message : String(err)}`)
        })
        .finally(() => {
          syncing = false
        })
    }, POLL_INTERVAL_MS)
  }
}

export async function deactivate(): Promise<void> {
  if (activeTimer) {
    clearInterval(activeTimer)
    activeTimer = null
  }
  for (const d of activeDisposables) {
    try {
      d.dispose()
    } catch {
      // ignore dispose errors
    }
  }
  activeDisposables = []
}
