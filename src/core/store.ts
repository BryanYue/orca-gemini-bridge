import {
  appendFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import path from 'node:path'
import { atomicWriteJson, loadConfig } from './config.ts'
import { checkResultDone } from './handoff.ts'
import { isPidAlive, withLock } from './lock.ts'
import {
  ensureStateDirs,
  getDoctorCachePath,
  getEventsPath,
  getSlotsPath,
  getStateDir,
  getTaskFilesRoot,
  getTaskPath,
  getTasksDir,
} from './paths.ts'
import { reasonText, type ReasonText } from './reasons.ts'
import type {
  BridgeConfig,
  BridgeCounts,
  BridgeEvent,
  BridgeSnapshot,
  DoctorReport,
  SlotRecord,
  TaskRecord,
} from './types.ts'

export function loadTask(taskId: string, stateDir?: string): TaskRecord | null {
  try {
    const filePath = getTaskPath(taskId, stateDir)
    if (!existsSync(filePath)) return null
    return JSON.parse(readFileSync(filePath, 'utf8')) as TaskRecord
  } catch {
    return null
  }
}

export function saveTask(task: TaskRecord, stateDir?: string): TaskRecord {
  const root = ensureStateDirs(stateDir)
  task.updatedAt = Date.now()
  atomicWriteJson(getTaskPath(task.id, root), task, 0o600)
  return task
}

export const MAX_EVENTS_BYTES = 5 * 1024 * 1024
export const DEFAULT_PRUNE_MAX_AGE_DAYS = 14
export const DEFAULT_PRUNE_MAX_TERMINAL = 200
export const DEFAULT_ORPHAN_GRACE_MS = 3_600_000

export interface LoadTasksOptions {
  includeIds?: Iterable<string>
  preserveActive?: boolean
}

export interface PruneOptions {
  stateDir?: string
  maxAgeDays?: number
  maxTerminalTasks?: number
  now?: number
  dryRun?: boolean
  orphanGraceMs?: number
}

export interface PruneResult {
  dryRun: boolean
  prunedTasks: number
  prunedWebDirs: number
  prunedAppDirs: number
  prunedOrphanWebDirs: number
  keptTasks: number
}

export function isActiveStatus(status: TaskRecord['status']): boolean {
  return status === 'queued' || status === 'running' || status === 'needs_approval'
}

/**
 * A round that ran out of time is recorded as failed and then stopped, which takes seconds. It gives up its slot last:
 * until then nobody knows whether Gemini stopped. Whoever waits for that reads the slots before the task, or a stop
 * that ends in between looks like one that could not be confirmed.
 */
export function isBeingStopped(task: TaskRecord, slots: SlotRecord[]): boolean {
  return task.status === 'failed' && slots.some((slot) => slot.currentTaskId === task.id)
}

export function loadTasks(
  stateDir?: string,
  limit = 100,
  options?: LoadTasksOptions,
): TaskRecord[] {
  const dir = getTasksDir(stateDir)
  if (!existsSync(dir)) return []
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
  const includeSet = new Set<string>()
  if (options?.includeIds) {
    for (const id of options.includeIds) {
      if (id && id.trim()) {
        includeSet.add(`${id.trim()}.json`)
      }
    }
  }
  const scanBudget = limit > 0 ? Math.max(limit * 2, 60) : files.length
  let selectedFiles: string[]
  if (limit > 0 && files.length > scanBudget) {
    const sorted = [...files].sort((a, b) => b.localeCompare(a))
    const picked = new Set(sorted.slice(0, scanBudget))
    for (const file of files) {
      if (includeSet.has(file)) picked.add(file)
    }
    selectedFiles = Array.from(picked)
  } else {
    selectedFiles = files
  }

  const items: TaskRecord[] = []
  for (const file of selectedFiles) {
    try {
      const data = JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as TaskRecord
      if (data && typeof data.id === 'string') {
        items.push(data)
      }
    } catch {
      // skip corrupt record
    }
  }
  items.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
  if (limit <= 0) return items
  if (options?.preserveActive) {
    const active = items.filter((t) => isActiveStatus(t.status))
    const terminal = items.filter((t) => !isActiveStatus(t.status))
    return [...active, ...terminal.slice(0, Math.max(0, limit - active.length))]
  }
  return items.slice(0, limit)
}

export function loadSlots(stateDir?: string): SlotRecord[] {
  const slotsPath = getSlotsPath(stateDir)
  if (!existsSync(slotsPath)) return []
  try {
    const parsed = JSON.parse(readFileSync(slotsPath, 'utf8'))
    if (Array.isArray(parsed)) return parsed as SlotRecord[]
    return []
  } catch {
    return []
  }
}

export function saveSlots(slots: SlotRecord[], stateDir?: string): SlotRecord[] {
  const root = ensureStateDirs(stateDir)
  atomicWriteJson(getSlotsPath(root), slots, 0o600)
  return slots
}

function computeMergedSlots(config: BridgeConfig, existing: SlotRecord[], now = Date.now()): SlotRecord[] {
  const byId = new Map<string, SlotRecord>()
  for (const slot of existing) {
    byId.set(slot.id, slot)
  }

  const next: SlotRecord[] = []

  for (let i = 1; i <= config.maxAppSlots; i++) {
    const id = `app-${i}`
    const prev = byId.get(id)
    next.push(
      prev
        ? prev.status === 'uninitialized'
          ? { ...prev, status: 'idle', updatedAt: now }
          : prev
        : {
            id,
            target: 'app',
            index: i,
            status: 'idle',
            convTitle: null,
            convId: null,
            mountDir: null,
            taskSpaceName: null,
            currentTaskId: null,
            leasePid: null,
            leaseStartedAt: null,
            lastError: null,
            updatedAt: now,
          },
    )
    byId.delete(id)
  }

  if (config.webEnabled) {
    for (let i = 1; i <= config.maxWebSlots; i++) {
      const id = `web-${i}`
      const prev = byId.get(id)
      next.push(
        prev ?? {
          id,
          target: 'web',
          index: i,
          status: 'idle',
          convTitle: null,
          convId: null,
          mountDir: null,
          taskSpaceName: `gemini-bridge-web-${i}`,
          currentTaskId: null,
          leasePid: null,
          leaseStartedAt: null,
          lastError: null,
          updatedAt: now,
        },
      )
      byId.delete(id)
    }
  }

  // Keep extra slots that a task uses, or may still use: lowering maxAppSlots for a while must not free them.
  for (const leftover of byId.values()) {
    if (leftover.status === 'busy' || leftover.status === 'needs_approval' || leftover.status === 'error') {
      next.push(leftover)
    }
  }

  return next
}

export function getSlotsView(config: BridgeConfig, stateDir?: string): SlotRecord[] {
  return computeMergedSlots(config, loadSlots(stateDir))
}

export function ensureSlots(config: BridgeConfig, stateDir?: string): SlotRecord[] {
  const existing = loadSlots(stateDir)
  const next = computeMergedSlots(config, existing)
  const changed =
    existing.length !== next.length ||
    existing.some((slot, idx) => slot.id !== next[idx].id || slot.status !== next[idx].status)
  if (changed) {
    saveSlots(next, stateDir)
  }
  return next
}

export async function ensureSlotsLocked(config: BridgeConfig, stateDir?: string): Promise<SlotRecord[]> {
  return withLock('slots', () => ensureSlots(config, stateDir), {
    stateDir,
    label: 'ensure-slots',
  })
}

export function isPinnedAppSlotTitle(title: string | null): boolean {
  return Boolean(title && /^Bridge Slot \d+$/.test(title.trim()))
}

/**
 * Takes the task off its slot, which is free again unless `heldFor` says why it has to wait for the user. Only a
 * "Bridge Slot N" stays bound when free: in any other the next task opens a conversation of its own.
 */
export function endLease(slot: SlotRecord, now: number, heldFor: string | null = null): void {
  slot.status = heldFor ? 'error' : 'idle'
  slot.lastError = heldFor
  slot.currentTaskId = null
  slot.leasePid = null
  slot.leaseStartedAt = null
  if (!heldFor && slot.target === 'app' && !isPinnedAppSlotTitle(slot.convTitle)) {
    slot.convTitle = null
    slot.convId = null
    slot.mountDir = null
  }
  slot.updatedAt = now
}

/**
 * Ends the lease of a task nobody follows any more. Unless it had finished or was seen to stop, Gemini may still be at
 * work on it. That is no harm to a task with a conversation of its own, but the next one in a "Bridge Slot N" is sent
 * into the same conversation, and the next one in a Web slot loads its page in place of the one still replying.
 */
function endLostLease(slot: SlotRecord, task: TaskRecord | null, now: number, text: ReasonText): void {
  const finished = task?.status === 'done' || (task?.target === 'app' && checkResultDone(task.resultPath).done)
  const stopped = task?.slotHeld === false
  const inTheWay = slot.target === 'web' || isPinnedAppSlotTitle(slot.convTitle)
  endLease(slot, now, inTheWay && !finished && !stopped ? text.stopUnconfirmed[slot.target] : null)
  // On the Web a later round may be in another slot, and it speaks of that one.
  if (task && slot.status === 'error' && slot.id === task.slotId) task.slotHeld = true
}

export function hasDeadLeases(stateDir?: string): boolean {
  const slots = loadSlots(stateDir)
  for (const slot of slots) {
    if (slot.status !== 'busy' && slot.status !== 'needs_approval') continue
    if (slot.leasePid && isPidAlive(slot.leasePid)) continue
    if (!slot.currentTaskId) return true
    const task = loadTask(slot.currentTaskId, stateDir)
    if (!task) return true
    const taskTerminal =
      task.status === 'done' || task.status === 'failed' || task.status === 'cancelled'
    const workerDead = task.workerPid ? !isPidAlive(task.workerPid) : !slot.leasePid
    if (taskTerminal || workerDead) return true
  }
  return false
}

export function reapDeadLeases(stateDir?: string): { slotsChanged: boolean; tasksChanged: number } {
  const slots = loadSlots(stateDir)
  let slotsChanged = false
  let tasksChanged = 0
  const now = Date.now()

  for (const slot of slots) {
    if (slot.status !== 'busy' && slot.status !== 'needs_approval') continue
    if (slot.leasePid && isPidAlive(slot.leasePid)) continue
    const task = slot.currentTaskId ? loadTask(slot.currentTaskId, stateDir) : null
    const active = task !== null && isActiveStatus(task.status)
    if (active && (task.workerPid ? isPidAlive(task.workerPid) : slot.leasePid)) continue

    const text = reasonText(loadConfig(stateDir).language)
    // Nobody is left to find that out, so the record says how it stands now.
    const unknown = task !== null && isBeingStopped(task, slots) && task.slotHeld === undefined
    endLostLease(slot, task, now, text)
    if (unknown) task.error = `${task.error ?? ''}${text.stopNotSeen(Boolean(task.slotHeld))}`
    slotsChanged = true
    if (active) {
      task.status = 'failed'
      task.reason = 'worker_exited'
      task.error = text.pollerExited
      task.finishedAt = now
      tasksChanged += 1
      slot.lastError ??= task.error
    }
    // Also one that had ended, but whose process died before it had stopped Gemini.
    if (active || unknown || task?.slotHeld) saveTask(task!, stateDir)
  }

  if (slotsChanged) {
    saveSlots(slots, stateDir)
  }
  return { slotsChanged, tasksChanged }
}

export async function reapDeadLeasesLocked(
  stateDir?: string,
): Promise<{ slotsChanged: boolean; tasksChanged: number }> {
  return withLock('slots', () => reapDeadLeases(stateDir), {
    stateDir,
    label: 'reap-dead-leases',
  })
}

export async function bindPollerPidLocked(
  taskId: string,
  slotId: string | null,
  pollerPid: number | null,
  stateDir?: string,
): Promise<{ ok: boolean; task: TaskRecord | null }> {
  return withLock(
    'slots',
    () => {
      const task = loadTask(taskId, stateDir)
      if (!task) return { ok: false, task: null }
      if (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled') {
        return { ok: true, task }
      }
      const slots = loadSlots(stateDir)
      const now = Date.now()

      if (!pollerPid || pollerPid <= 0) {
        task.status = 'failed'
        task.reason = 'poller_spawn_failed'
        const text = reasonText(loadConfig(stateDir).language)
        task.error = text.pollerNotStarted(null)
        task.finishedAt = now
        const slot = slots.find((s) => s.id === slotId && s.currentTaskId === taskId)
        if (slot) {
          endLostLease(slot, task, now, text)
          task.error = text.pollerNotStarted(slot.lastError)
          slot.lastError ??= task.error
        }
        saveTask(task, stateDir)
        if (slot) saveSlots(slots, stateDir)
        return { ok: false, task }
      }

      task.workerPid = pollerPid
      saveTask(task, stateDir)
      if (slotId) {
        const slot = slots.find((s) => s.id === slotId && s.currentTaskId === taskId)
        if (slot) {
          slot.leasePid = pollerPid
          slot.updatedAt = now
          saveSlots(slots, stateDir)
        }
      }
      return { ok: true, task }
    },
    { stateDir, label: 'bind-poller' },
  )
}

export function appendEvent(event: BridgeEvent, stateDir?: string): void {
  const root = ensureStateDirs(stateDir)
  const eventsPath = getEventsPath(root)
  try {
    if (existsSync(eventsPath) && statSync(eventsPath).size >= MAX_EVENTS_BYTES) {
      renameSync(eventsPath, `${eventsPath}.1`)
    }
  } catch {
    // non-fatal rotation attempt
  }
  try {
    appendFileSync(eventsPath, `${JSON.stringify(event)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
  } catch {
    // non-fatal observability log
  }
}

export function pruneHistory(options: PruneOptions = {}): PruneResult {
  // A preview only reads, so it must not create the state directory.
  const root = options.dryRun ? getStateDir(options.stateDir) : ensureStateDirs(options.stateDir)
  const maxAgeDays = options.maxAgeDays ?? DEFAULT_PRUNE_MAX_AGE_DAYS
  const maxTerminalTasks = options.maxTerminalTasks ?? DEFAULT_PRUNE_MAX_TERMINAL
  const now = options.now ?? Date.now()
  const dryRun = Boolean(options.dryRun)
  const orphanGraceMs = options.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS

  const slots = loadSlots(root)
  const protectedIds = new Set(
    slots.map((s) => s.currentTaskId).filter((id): id is string => Boolean(id)),
  )

  const allTasks = loadTasks(root, 0)
  const active: TaskRecord[] = []
  const terminal: TaskRecord[] = []
  for (const task of allTasks) {
    if (isActiveStatus(task.status) || protectedIds.has(task.id)) {
      active.push(task)
    } else {
      terminal.push(task)
    }
  }
  terminal.sort(
    (a, b) =>
      (b.finishedAt ?? b.updatedAt ?? b.createdAt ?? 0) -
      (a.finishedAt ?? a.updatedAt ?? a.createdAt ?? 0),
  )

  const cutoffMs = maxAgeDays > 0 ? now - maxAgeDays * 86_400_000 : 0
  const taskFilesRootResolved = path.resolve(getTaskFilesRoot(root))
  const webPrefix = `${taskFilesRootResolved}${path.sep}`

  const keptTasks: TaskRecord[] = [...active]
  const webDirsToDelete = new Set<string>()
  const appDirsToDelete = new Set<string>()
  let prunedTasks = 0

  const classifyResultDir = (taskId: string, resultPath: string | undefined): void => {
    if (!resultPath) return
    const resolvedDir = path.resolve(path.dirname(resultPath))
    if (resolvedDir.startsWith(webPrefix)) {
      webDirsToDelete.add(resolvedDir)
      return
    }
    if (
      path.basename(path.dirname(resolvedDir)) === '.gemini-bridge' &&
      path.basename(resolvedDir).startsWith(taskId)
    ) {
      appDirsToDelete.add(resolvedDir)
    }
  }

  for (let i = 0; i < terminal.length; i++) {
    const task = terminal[i]
    const ts = task.finishedAt ?? task.updatedAt ?? task.createdAt ?? 0
    const overLimit = maxTerminalTasks >= 0 && i >= maxTerminalTasks
    const tooOld = maxAgeDays > 0 && ts < cutoffMs
    if (!overLimit && !tooOld) {
      keptTasks.push(task)
      continue
    }
    prunedTasks += 1
    classifyResultDir(task.id, task.resultPath)
    for (const fu of task.followups ?? []) {
      classifyResultDir(task.id, fu.resultPath)
    }
    if (!dryRun) {
      try {
        const tp = getTaskPath(task.id, root)
        if (existsSync(tp)) unlinkSync(tp)
      } catch {
        // continue best effort
      }
    }
  }

  let prunedWebDirs = 0
  for (const dir of webDirsToDelete) {
    try {
      const st = lstatSync(dir)
      if (st.isSymbolicLink() || !st.isDirectory()) continue
    } catch {
      continue
    }
    prunedWebDirs += 1
    if (!dryRun) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // continue best effort
      }
    }
  }

  let prunedAppDirs = 0
  for (const dir of appDirsToDelete) {
    try {
      const parentSt = lstatSync(path.dirname(dir))
      const st = lstatSync(dir)
      if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) continue
      if (st.isSymbolicLink() || !st.isDirectory()) continue
    } catch {
      continue
    }
    prunedAppDirs += 1
    if (!dryRun) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // continue best effort
      }
    }
  }

  const survivingIds = new Set<string>(protectedIds)
  for (const task of keptTasks) {
    survivingIds.add(task.id)
  }

  let prunedOrphanWebDirs = 0
  if (existsSync(taskFilesRootResolved)) {
    for (const entry of readdirSync(taskFilesRootResolved, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const baseId = entry.name.replace(/-fu-\d+-\d+$/, '')
      if (survivingIds.has(baseId)) continue
      const entryPath = path.join(taskFilesRootResolved, entry.name)
      try {
        const ageMs = now - statSync(entryPath).mtimeMs
        if (ageMs <= orphanGraceMs) continue
      } catch {
        continue
      }
      prunedOrphanWebDirs += 1
      if (!dryRun) {
        try {
          rmSync(entryPath, { recursive: true, force: true })
        } catch {
          // continue best effort
        }
      }
    }
  }

  return {
    dryRun,
    prunedTasks,
    prunedWebDirs,
    prunedAppDirs,
    prunedOrphanWebDirs,
    keptTasks: keptTasks.length,
  }
}

export async function pruneHistoryLocked(options: PruneOptions = {}): Promise<PruneResult> {
  // Taking the lock would create the state directory, and a preview has nothing to protect.
  if (options.dryRun) return pruneHistory(options)
  return withLock('slots', () => pruneHistory(options), {
    stateDir: options.stateDir,
    label: 'prune-history',
  })
}

export function loadDoctorCache(stateDir?: string): DoctorReport | null {
  const filePath = getDoctorCachePath(stateDir)
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as DoctorReport
  } catch {
    return null
  }
}

export function saveDoctorCache(report: DoctorReport, stateDir?: string): DoctorReport {
  const root = ensureStateDirs(stateDir)
  atomicWriteJson(getDoctorCachePath(root), report, 0o600)
  return report
}

export function computeCounts(
  tasks: TaskRecord[],
  slots: SlotRecord[],
  config: BridgeConfig,
): BridgeCounts {
  const appSlots = slots.filter((s) => s.target === 'app')
  const webSlots = slots.filter((s) => s.target === 'web')
  const appBusy = appSlots.filter((s) => s.status === 'busy' || s.status === 'needs_approval').length
  const webBusy = webSlots.filter((s) => s.status === 'busy' || s.status === 'needs_approval').length
  return {
    appBusy,
    appTotal: Math.max(config.maxAppSlots, appSlots.length),
    webBusy,
    webTotal: config.webEnabled ? Math.max(config.maxWebSlots, webSlots.length) : 0,
    needsApproval: tasks.filter((t) => t.status === 'needs_approval').length,
    running: tasks.filter((t) => t.status === 'running').length,
    queued: tasks.filter((t) => t.status === 'queued').length,
    done: tasks.filter((t) => t.status === 'done').length,
    failed: tasks.filter((t) => t.status === 'failed').length,
  }
}

export function buildSnapshot(
  stateDir?: string,
  doctorOverride?: DoctorReport | null,
  options?: { maxTasks?: number },
): BridgeSnapshot {
  const config = loadConfig(stateDir)
  const slots = getSlotsView(config, stateDir)
  const activeIds = slots
    .map((s) => s.currentTaskId)
    .filter((id): id is string => Boolean(id))
  const tasks = loadTasks(stateDir, options?.maxTasks ?? 50, {
    includeIds: activeIds,
    preserveActive: true,
  })
  const doctor = doctorOverride !== undefined ? doctorOverride : loadDoctorCache(stateDir)
  return {
    updatedAt: Date.now(),
    config,
    counts: computeCounts(tasks, slots, config),
    tasks,
    slots,
    doctor,
  }
}
