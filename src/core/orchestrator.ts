import { t, type BridgeLanguage, type StepsAbout } from './i18n.ts'
import type { GeminiModel, ThinkingLevel, WebMode, WorkType } from './model-tier.ts'
import type {
  BridgeEvent,
  PermissionLevel,
  SlotRecord,
  TargetKind,
  TargetRequest,
  TaskCallerInfo,
  TaskMode,
  TaskRecord,
} from './types.ts'
import type {
  AppDriver,
  StopOutcome,
  WebDispatchInput,
  WebDispatchOutput,
  WebDriver,
  WebEnding,
} from '../drivers/driver.ts'
import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { atomicWriteFile, loadConfig, resolveEffectivePermission } from './config.ts'
import {
  buildAppFollowupPrompt,
  buildAppInitialPrompt,
  buildWebFollowupPrompt,
  buildWebInitialPrompt,
  checkResultDone,
  extractTaskTitle,
  generateTaskId,
  prepareAppTaskFiles,
  prepareWebTaskFiles,
  readResultPreview,
  readResultText,
} from './handoff.ts'
import { withLock } from './lock.ts'
import { resolveModelAndThinking } from './model-tier.ts'
import { getTaskPath } from './paths.ts'
import { reasonText, type ReasonText } from './reasons.ts'
import { canOverflowToWeb, decideRoute, refuseAppOffMac } from './router.ts'
import { checkDirectoryAllowed } from './security.ts'
import {
  appendEvent,
  endLease,
  ensureSlots,
  isActiveStatus,
  isBeingStopped,
  isPinnedAppSlotTitle,
  loadDoctorCache,
  loadSlots,
  loadTask,
  loadTasks,
  reapDeadLeases,
  reapDeadLeasesLocked,
  saveSlots,
  saveTask,
} from './store.ts'
import { readWorkspaceState, workspaceChanged } from './workspace-state.ts'

/**
 * How often a wait looks for a dead poller. It takes the slots lock, which every running task's own poller
 * takes each 2 s, so 5 s adds little per waiter; and against tasks that run for minutes, 5 s late is nothing.
 */
const REAP_INTERVAL_MS = 5000

export class BridgeError extends Error {
  readonly code: string
  /** `heldSlot`: what the call needs is that slot, which stays in `error` until the user releases it. */
  readonly details: StepsAbout

  constructor(code: string, message: string, details: StepsAbout = {}) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    this.details = details
  }
}

export interface DispatchRequest {
  briefText: string
  projectDir?: string | null
  target?: TargetRequest
  mode?: TaskMode
  workType?: WorkType | null
  effort?: string | null
  permissionCap?: PermissionLevel | null
  model?: string | null
  allowWebFallback?: boolean
  timeoutMin?: number
  caller?: TaskCallerInfo | null
}

export interface FollowupRequest {
  taskId: string
  text: string
  workType?: WorkType | null
  effort?: string | null
  permissionCap?: PermissionLevel | null
  model?: string | null
  timeoutMin?: number
}

export interface OrchestratorDeps {
  stateDir?: string
  appDriver: AppDriver
  webDriver: WebDriver
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const FOLLOWUP_TEXT_MAX_CHARS = 500

/** What becomes of a Web task when its round has ended by itself. */
const WEB_ENDINGS: Record<WebEnding, Pick<TaskRecord, 'status' | 'reason'> & Pick<BridgeEvent, 'kind'>> = {
  written: { status: 'done', reason: null, kind: 'task_done' },
  stopped: { status: 'cancelled', reason: 'stopped_in_browser', kind: 'task_cancelled' },
  gave_up: { status: 'failed', reason: 'no_reply', kind: 'task_failed' },
}

function normalizeDirNoSlash(dir: string): string {
  const trimmed = dir.trim()
  if (trimmed === '/') return trimmed
  return trimmed.replace(/\/+$/, '')
}

function findMatchingConnectedFolder(
  canonicalDir: string,
  stateDir?: string,
): string | null {
  const folders = loadDoctorCache(stateDir)?.connectedFolders ?? []
  const normDir = normalizeDirNoSlash(canonicalDir)
  let best: string | null = null
  for (const raw of folders) {
    if (!raw || typeof raw !== 'string') continue
    let resolved = path.resolve(raw)
    try {
      if (existsSync(resolved)) {
        resolved = realpathSync.native(resolved)
      }
    } catch {
      // Keep lexical path if realpath fails.
    }
    const normCf = normalizeDirNoSlash(resolved)
    if (normDir === normCf || normDir.startsWith(`${normCf}/`)) {
      if (!best || normCf.length > best.length) {
        best = normCf
      }
    }
  }
  return best
}

function truncateFollowupText(text: string): string {
  if (text.length <= FOLLOWUP_TEXT_MAX_CHARS) return text
  return `${text.slice(0, FOLLOWUP_TEXT_MAX_CHARS)}…`
}

/** A send that may have gone out has to say so first: the bare cause reads like a reason to try again. */
function dispatchError(
  res: { maybeSent?: boolean; error?: string },
  fallback: string,
  language: BridgeLanguage,
): string {
  const cause = res.error ?? fallback
  return res.maybeSent ? t(language).maybeSentError(cause) : cause
}

/**
 * Whether a task left the slot in `error` because Gemini may still be at work in its conversation.
 * Only the user can tell, so such a slot waits for releaseSlot(). The other cause of `error` is a
 * failed prepareAppSlots(), which another run may put right. The cause is stored in the language of its time.
 */
function isHeldForUser(slot: SlotRecord): boolean {
  const cause = slot.status === 'error' ? slot.lastError : null
  if (!cause) return false
  return (['zh', 'en'] as const).some(
    (language) =>
      cause.startsWith(reasonText(language).stopUnconfirmed[slot.target]) ||
      cause.startsWith(t(language).maybeSentError('')),
  )
}

export interface PolicyDecision {
  allow: boolean
  reason: string
}

const SAFE_AUTO_TOOL_PATTERNS: readonly RegExp[] = [
  /read[_\s-]?file/i,
  /list[_\s-]?dir/i,
  /search|grep|find/i,
  /view[_\s-]?file/i,
  /write[_\s-]?file/i,
  /edit[_\s-]?file|apply[_\s-]?patch|replace/i,
  /backup/i,
]

const DANGEROUS_TOOL_PATTERNS: readonly RegExp[] = [
  /shell|bash|zsh|terminal|exec|command|run[_\s-]?command|subprocess|process/i,
  /curl|wget|http|fetch|network|ssh|scp|git\s+push|npm\s+install|pip\s+install/i,
  /delete|rm\b|rmdir|unlink|sudo|chmod|chown|kill/i,
]

export function evaluateConfirmationPolicy(
  permission: PermissionLevel,
  kind: 'backup_continue' | 'folder_access' | 'tool_confirmation' | 'unknown',
  toolName: string | null,
  allowedFolderName?: string | readonly string[] | null,
  lang: BridgeLanguage = 'zh',
): PolicyDecision {
  const isEn = lang === 'en'
  if (permission === 'ask') {
    return {
      allow: false,
      reason: isEn
        ? 'Permission is set to Ask; paused for manual approval'
        : '当前权限为「请求批准」，已暂停等待人工确认',
    }
  }

  // Before Full Access: nobody can agree in advance to a question the bridge does not know.
  if (kind === 'unknown') {
    return {
      allow: false,
      reason: isEn
        ? 'Unknown kind of confirmation card; paused for manual approval at every permission level'
        : '不认识的确认弹窗，任何权限下都暂停等待人工确认',
    }
  }

  if (kind === 'backup_continue') {
    return {
      allow: true,
      reason: isEn
        ? `Permission "${permission}" allows skipping the backup-limit warning`
        : `当前权限「${permission}」允许继续跳过备份上限提示`,
    }
  }

  if (permission === 'full_access') {
    return {
      allow: true,
      reason: isEn
        ? 'Permission is set to Full Access (explicitly enabled); allowed standard confirmation card'
        : '当前权限为「完全访问」（已由用户显式开启），放行标准确认卡',
    }
  }

  if (kind === 'folder_access') {
    const requested = (toolName ?? '').trim()
    const rawAllowed = Array.isArray(allowedFolderName)
      ? allowedFolderName
      : allowedFolderName
        ? [allowedFolderName]
        : []
    const allowedSet = new Set(
      rawAllowed
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => entry.length > 0),
    )
    if (requested && allowedSet.has(requested.toLowerCase())) {
      return {
        allow: true,
        reason: isEn
          ? `Folder "${requested}" matches the current task directory; auto-approved under Safe Auto`
          : `目标目录「${requested}」与当前任务目录一致，已按替我批准自动放行`,
      }
    }
    return {
      allow: false,
      reason: isEn
        ? `Requested access to non-task folder "${requested || 'unknown'}"; paused for manual approval`
        : `请求访问非任务目录「${requested || '未知'}」，已暂停等待人工确认`,
    }
  }

  const name = (toolName ?? '').trim()
  if (!name) {
    return {
      allow: false,
      reason: isEn
        ? 'Unable to identify tool name; paused for manual approval under Safe Auto'
        : '无法识别工具名称，替我批准模式暂停等待人工确认',
    }
  }
  if (DANGEROUS_TOOL_PATTERNS.some((re) => re.test(name))) {
    return {
      allow: false,
      reason: isEn
        ? `Tool "${name}" involves command execution, networking, or destructive operations; paused for manual approval`
        : `工具「${name}」涉及命令执行/联网或破坏性操作，已暂停等待人工确认`,
    }
  }
  if (SAFE_AUTO_TOOL_PATTERNS.some((re) => re.test(name))) {
    return {
      allow: true,
      reason: isEn
        ? `Tool "${name}" is in the read/edit tool allowlist`
        : `工具「${name}」属于读写/只读工具白名单`,
    }
  }
  return {
    allow: false,
    reason: isEn
      ? `Tool "${name}" is not in the read/edit tool allowlist; paused for manual approval`
      : `工具「${name}」不在只读/编辑白名单内，已暂停等待人工确认`,
  }
}

export class BridgeOrchestrator {
  readonly stateDir: string | undefined
  readonly appDriver: AppDriver
  readonly webDriver: WebDriver
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>

  constructor(deps: OrchestratorDeps) {
    this.stateDir = deps.stateDir
    this.appDriver = deps.appDriver
    this.webDriver = deps.webDriver
    this.now = deps.now ?? (() => Date.now())
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  /** Read whenever something is written: a task may run for longer than the setting stays the same. */
  private get language(): BridgeLanguage {
    return loadConfig(this.stateDir).language
  }

  private get text(): ReasonText {
    return reasonText(this.language)
  }

  private readPreview(resultPath: string): string {
    return readResultPreview(resultPath, undefined, this.language)
  }

  private taskNotFound(taskId: string): BridgeError {
    return new BridgeError('task_not_found', t(this.language).workerTaskNotFound(taskId))
  }

  private async acquireSlot(
    target: TargetKind,
    preferredSlotId?: string | null,
    preferredMountDir?: string | null,
    requirePreferredSlot = false,
    bindTaskId?: string | null,
  ): Promise<SlotRecord | null> {
    return withLock(
      'slots',
      () => {
        reapDeadLeases(this.stateDir)
        const config = loadConfig(this.stateDir)
        const slots = ensureSlots(config, this.stateDir)

        const isUsable = (slot: SlotRecord): boolean => {
          if (slot.target !== target) return false
          if (slot.status === 'busy' || slot.status === 'needs_approval' || slot.status === 'error') {
            return false
          }
          return slot.status === 'idle' || (target === 'app' && slot.status === 'uninitialized')
        }

        let picked: SlotRecord | undefined
        if (preferredSlotId) {
          const exact = slots.find((s) => s.id === preferredSlotId && isUsable(s))
          if (exact) picked = exact
          if (!picked && requirePreferredSlot) return null
        }
        if (!picked && target === 'app' && preferredMountDir) {
          picked = slots.find(
            (s) =>
              isUsable(s) &&
              s.mountDir &&
              (preferredMountDir === s.mountDir ||
                preferredMountDir.startsWith(`${s.mountDir}/`)),
          )
        }
        const isCompatibleFallback = (s: SlotRecord): boolean =>
          target !== 'app' || !s.mountDir || !isPinnedAppSlotTitle(s.convTitle)
        if (!picked) {
          picked = slots.find((s) => isUsable(s) && isCompatibleFallback(s) && s.status === 'idle')
        }
        if (!picked) {
          picked = slots.find((s) => isUsable(s) && isCompatibleFallback(s))
        }
        if (!picked) return null

        // Earlier versions left a slot bound to the conversation of a task whose poller had exited.
        endLease(picked, this.now())
        picked.status = 'busy'
        picked.currentTaskId = bindTaskId ?? null
        picked.leasePid = process.pid
        picked.leaseStartedAt = this.now()
        saveSlots(slots, this.stateDir)
        return { ...picked }
      },
      { stateDir: this.stateDir, label: `acquire-${target}` },
    )
  }

  /**
   * Applies `patch` only if no task is using the slot or may still be, and returns the slot as
   * stored afterwards. The status counts as well as the owner: cancel() ends the task first and
   * keeps the slot busy until stopTask has returned.
   */
  private async updateFreeSlot(
    slotId: string,
    patch: Partial<SlotRecord> | null,
  ): Promise<{ free: boolean; slot: SlotRecord | null }> {
    return withLock(
      'slots',
      () => {
        const slots = loadSlots(this.stateDir)
        const slot = slots.find((s) => s.id === slotId)
        if (!slot) return { free: false, slot: null }
        const owner = slot.currentTaskId ? loadTask(slot.currentTaskId, this.stateDir) : null
        const free =
          slot.status !== 'busy' &&
          slot.status !== 'needs_approval' &&
          !isHeldForUser(slot) &&
          !(owner && isActiveStatus(owner.status))
        if (free && patch) {
          Object.assign(slot, patch, { updatedAt: this.now() })
          saveSlots(slots, this.stateDir)
        }
        return { free, slot }
      },
      { stateDir: this.stateDir, label: `update-${slotId}` },
    )
  }

  /**
   * Dispatches on the Web, and keeps in the slot which tab that took, however it went. A task that has been given the
   * slot since knows its own.
   */
  private async dispatchWeb(input: WebDispatchInput): Promise<WebDispatchOutput> {
    const res = await this.webDriver.dispatch({ ...input, recordPath: getTaskPath(input.taskId, this.stateDir) })
    const { pageLabel, spaceId } = res
    if (!pageLabel || (pageLabel === input.slot.pageLabel && spaceId === input.slot.spaceId)) return res
    await withLock(
      'slots',
      () => {
        const slots = loadSlots(this.stateDir)
        const slot = slots.find((s) => s.id === input.slot.id)
        if (!slot || (slot.currentTaskId ?? input.taskId) !== input.taskId) return
        Object.assign(slot, { pageLabel, spaceId })
        saveSlots(slots, this.stateDir)
      },
      { stateDir: this.stateDir, label: `tab-${input.taskId}` },
    )
    return res
  }

  /**
   * `ended` is a task the bridge has just ended and asked the carrier to stop. Its working tree is judged
   * here, and only if the stop was confirmed, which is when there is nothing to hold the slot for. Stopping takes
   * seconds, in which the user may have released the slot and followed up: what they did then stands.
   */
  private async releaseSlotInternal(
    slotId: string,
    expectedTaskId: string,
    heldFor: string | null = null,
    ended?: TaskRecord,
  ): Promise<void> {
    // Read outside the lock, it can take seconds.
    const after =
      heldFor === null && ended?.workspace ? await readWorkspaceState(ended.projectDir!) : null
    await withLock(
      'slots',
      () => {
        const fresh = ended ? loadTask(expectedTaskId, this.stateDir) : null
        // Every round has a result file of its own, which a follow-up gets a moment after it has set out.
        const laterRound =
          fresh !== null && (fresh.resultPath !== ended!.resultPath || isActiveStatus(fresh.status))
        if (after && fresh?.workspace && !laterRound) {
          fresh.workspace.changed = workspaceChanged(fresh.workspace.before, after)
          saveTask(fresh, this.stateDir)
          ended!.workspace = fresh.workspace
        }
        const slots = loadSlots(this.stateDir)
        const slot = slots.find((s) => s.id === slotId)
        if (slot?.currentTaskId !== expectedTaskId || (laterRound && fresh?.slotId === slotId)) return
        // The send may have added to the record of a cancel since. If it was not sent, there is nothing to stop.
        const isSettled = fresh?.status === 'cancelled' && !laterRound
        endLease(slot, this.now(), !isSettled ? heldFor : fresh.notSent ? null : fresh.error)
        saveSlots(slots, this.stateDir)
      },
      { stateDir: this.stateDir, label: `release-${slotId}` },
    )
  }

  /**
   * Asks the carrier to stop a round that ran out of time, then completes its record with how that went. The
   * record was written before, because stopping takes seconds and nothing else may go on with the task meanwhile.
   */
  private async stopTimedOut(
    task: TaskRecord,
    slot: SlotRecord,
    egoServerName: string,
    describe: (stopped: boolean) => string,
  ): Promise<TaskRecord> {
    let seen: StopOutcome = false
    try {
      seen =
        task.target === 'app'
          ? await this.appDriver.stopTask(slot)
          : await this.webDriver.stopTask(slot, egoServerName, task.resultPath)
    } catch {
      seen = false
    }
    const stopped = seen !== false
    const error = describe(stopped)
    // What had not been sent yet may still go out.
    const outcome: Partial<TaskRecord> = { error, ...(seen === 'not_sent' ? {} : { slotHeld: !seen }) }
    const ended = await withLock(
      'slots',
      () => {
        appendEvent({ ts: task.finishedAt!, taskId: task.id, kind: 'task_failed', message: error }, this.stateDir)
        const fresh = loadTask(task.id, this.stateDir)
        // On the Web a follow-up may have begun in another slot meanwhile.
        if (fresh?.status !== 'failed' || fresh.resultPath !== task.resultPath) return { ...task, ...outcome }
        return saveTask({ ...fresh, ...outcome }, this.stateDir)
      },
      { stateDir: this.stateDir, label: `timed-out-${task.id}` },
    )
    const heldFor = stopped ? null : this.text.stopUnconfirmed[task.target]
    await this.releaseSlotInternal(slot.id, task.id, heldFor, ended)
    return ended
  }

  /**
   * Adds to an ended round how stopping it went. Returns null if there is a later one. A cancel and a send it came too
   * late for both do this, in either order, so that Gemini was seen to stop outlasts that it was not.
   */
  private noteStop(round: TaskRecord, outcome: StopOutcome): TaskRecord | null {
    const fresh = loadTask(round.id, this.stateDir)
    if (!fresh || fresh.resultPath !== round.resultPath || isActiveStatus(fresh.status)) return null
    if (outcome === true && fresh.status === 'cancelled') Object.assign(fresh, { error: null, slotHeld: false })
    if (outcome === false && fresh.slotHeld !== false) fresh.error ??= this.text.stopUnconfirmed[fresh.target]
    return saveTask(fresh, this.stateDir)
  }

  /**
   * Whether the task is in this round and may still go on with it. If not, the round must not be sent any more, and what
   * became of sending it must not be written into the record, which may be that of a later round.
   */
  private isUnderWay(round: TaskRecord): boolean {
    const fresh = loadTask(round.id, this.stateDir)
    if (fresh?.slotId !== round.slotId || fresh.resultPath !== round.resultPath) return false
    return isActiveStatus(fresh.status)
  }

  /**
   * What to answer for a round that ended on its way. The record may be that of a follow-up by now, which only a cancel
   * can have made way for. Whoever sent this round would look after the follow-up as well if it got that one's record.
   */
  private recordOf(round: TaskRecord): TaskRecord {
    const fresh = loadTask(round.id, this.stateDir) ?? round
    const isLater = fresh.slotId !== round.slotId || fresh.resultPath !== round.resultPath
    return isLater ? { ...round, status: 'cancelled', reason: 'user_cancelled', finishedAt: this.now() } : fresh
  }

  /** Stops a Web round that went out although it had been cancelled by then. */
  private async stopLateRound(round: TaskRecord, slot: SlotRecord, egoServerName: string): Promise<TaskRecord> {
    let stopped = false
    try {
      stopped = (await this.webDriver.stopTask(slot, egoServerName, round.resultPath)) === true
    } catch {
      stopped = false
    }
    return this.settleLateRound(round, slot, stopped)
  }

  /**
   * Notes what became of a round that had been cancelled while it was on its way. `not_sent`: it will not be sent. The
   * cancel may have come before there was anything to stop: it then gave the slot back, or held it because it could not
   * tell. Whoever was to send the round can. Once a follow-up in another slot has the record, the slot has to tell the
   * cancel, so it is given back here.
   */
  private async settleLateRound(
    round: TaskRecord,
    slot: SlotRecord,
    outcome: StopOutcome,
    textLeft: string | null = null,
  ): Promise<TaskRecord> {
    return withLock(
      'slots',
      () => {
        const task = this.noteStop(round, outcome)
        const ended = task ?? this.recordOf(round)
        if (outcome === 'not_sent' && ended.status === 'cancelled') {
          Object.assign(ended, { notSent: true, slotHeld: false, error: textLeft })
          if (task) saveTask(task, this.stateDir)
        }
        const slots = loadSlots(this.stateDir)
        const now = slots.find((s) => s.id === slot.id)
        // A round that has used the slot since may have left it to the user, and one that has it now keeps it.
        const usedSince = (t: TaskRecord) =>
          t.slotId === slot.id && !(task && t.id === task.id) && (t.finishedAt ?? Infinity) > slot.leaseStartedAt!
        if (outcome !== false || task?.slotHeld === false) {
          const isGivenUp = now?.status === 'error' || (!task && now?.currentTaskId === round.id)
          if (isGivenUp && ended.status === 'cancelled' && !loadTasks(this.stateDir, 0).some(usedSince)) {
            endLease(now!, this.now())
          }
        } else if (now?.status === 'idle') {
          endLease(now, this.now(), this.text.stopUnconfirmed.web)
          if (task) saveTask(Object.assign(task, { slotHeld: true }), this.stateDir)
        }
        saveSlots(slots, this.stateDir)
        return ended
      },
      { stateDir: this.stateDir, label: `late-round-${round.id}` },
    )
  }

  async releaseSlot(slotId: string): Promise<SlotRecord> {
    return withLock(
      'slots',
      () => {
        const slots = loadSlots(this.stateDir)
        const slot = slots.find((s) => s.id === slotId)
        if (!slot) {
          throw new BridgeError('slot_not_found', this.text.slotNotFound(slotId))
        }
        if (slot.currentTaskId) {
          const owner = loadTask(slot.currentTaskId, this.stateDir)
          if (
            owner &&
            (owner.status === 'queued' ||
              owner.status === 'running' ||
              owner.status === 'needs_approval')
          ) {
            throw new BridgeError('slot_busy', this.text.slotInUse(slotId, owner.id))
          }
        }
        endLease(slot, this.now())
        saveSlots(slots, this.stateDir)
        appendEvent(
          { ts: this.now(), taskId: null, kind: 'slot_updated', message: this.text.eventSlotReleased(slotId) },
          this.stateDir,
        )
        return { ...slot }
      },
      { stateDir: this.stateDir, label: `manual-release-${slotId}` },
    )
  }

  /**
   * Slots in use, or in `error` until the user releases them, are skipped and returned as they are,
   * so one of them does not block the rest. A slot this fails to prepare throws instead.
   */
  async prepareAppSlots(options: { count?: number; mountDir: string }): Promise<SlotRecord[]> {
    const config = loadConfig(this.stateDir)
    const refused = refuseAppOffMac(config)
    if (refused) throw new BridgeError(refused.code, refused.reason)
    const sec = checkDirectoryAllowed(options.mountDir, { language: config.language })
    if (!sec.allowed || !sec.canonicalDir) {
      throw new BridgeError(sec.code, sec.reason ?? this.text.dirRefused)
    }

    const count = Math.min(config.maxAppSlots, Math.max(1, options.count ?? config.maxAppSlots))
    const result: SlotRecord[] = []

    await withLock(
      'slots',
      () => {
        reapDeadLeases(this.stateDir)
        ensureSlots(config, this.stateDir)
      },
      { stateDir: this.stateDir },
    )

    for (let i = 1; i <= count; i++) {
      const slotId = `app-${i}`
      let current = await this.updateFreeSlot(slotId, null)
      if (current.free) {
        const res = await this.appDriver.prepareSlot?.(i, sec.canonicalDir)
        if (res && !res.ok) {
          await this.updateFreeSlot(slotId, {
            status: 'error',
            lastError: res.error ?? this.text.slotSetupFailed(),
          })
          throw new BridgeError('prepare_slot_failed', res.error ?? this.text.slotSetupFailed(slotId))
        }
        current = await this.updateFreeSlot(slotId, {
          status: 'idle',
          mountDir: sec.canonicalDir,
          convTitle: res?.convTitle ?? `Bridge Slot ${i}`,
          ...(res ? { convId: res.convId ?? null } : {}),
          lastError: null,
        })
      }
      if (current.slot) result.push(current.slot)
    }

    return result
  }

  async startTask(req: DispatchRequest): Promise<TaskRecord> {
    const briefText = (req.briefText ?? '').trim()
    if (!briefText) {
      throw new BridgeError('invalid_params', this.text.briefEmpty)
    }

    const config = loadConfig(this.stateDir)
    const route = decideRoute(
      {
        target: req.target,
        projectDir: req.projectDir,
        mode: req.mode,
        workType: req.workType ?? null,
        allowWebFallback: req.allowWebFallback,
      },
      config,
    )
    if (!route.ok) {
      throw new BridgeError(route.code, route.reason)
    }

    let canonicalDir: string | null = null
    if (route.target === 'app') {
      const sec = checkDirectoryAllowed(req.projectDir ?? '', { language: config.language })
      if (!sec.allowed || !sec.canonicalDir) {
        throw new BridgeError(sec.code, sec.reason ?? this.text.dirRefused)
      }
      canonicalDir = sec.canonicalDir
    }

    const perm = resolveEffectivePermission(config.defaultPermission, req.permissionCap, null, config.language)
    const resolvedTier = resolveModelAndThinking({
      workType: req.workType ?? null,
      model: req.model ?? null,
      effort: req.effort ?? null,
      defaultModel: config.defaultModel,
      defaultThinkingLevel: config.defaultThinkingLevel,
    })

    const taskId = generateTaskId(new Date(this.now()))
    let chosenTarget: TargetKind = route.target
    let overflowedFromApp = false
    let slot: SlotRecord | null = null

    const deadline = this.now() + config.queueTimeoutSec * 1000
    while (!slot) {
      slot = await this.acquireSlot(chosenTarget, null, canonicalDir, false, taskId)
      if (slot) break

      if (chosenTarget === 'app' && canOverflowToWeb(route, config)) {
        const webSlot = await this.acquireSlot('web', null, null, false, taskId)
        if (webSlot) {
          slot = webSlot
          chosenTarget = 'web'
          overflowedFromApp = true
          break
        }
      }

      if (this.now() >= deadline) {
        throw new BridgeError('busy', this.text.slotsFull(config.queueTimeoutSec), { target: chosenTarget })
      }
      await this.sleep(Math.min(500, Math.max(50, deadline - this.now())))
    }

    let savedTask: TaskRecord | null = null
    try {
      const title = extractTaskTitle(briefText) || this.text.untitledTask
      const files =
        chosenTarget === 'app' && canonicalDir && !overflowedFromApp
          ? prepareAppTaskFiles(canonicalDir, taskId, briefText, this.language)
          : prepareWebTaskFiles(taskId, briefText, this.stateDir)

      const prefersOverflowWebTask =
        overflowedFromApp &&
        (resolvedTier.workType === 'code' || resolvedTier.workType === 'review')
      const resolvedWebMode: WebMode | null =
        chosenTarget === 'web'
          ? route.mode === 'web_task' || prefersOverflowWebTask
            ? 'task'
            : 'chat'
          : null

      const matchedConnectedFolder =
        chosenTarget === 'app' && canonicalDir && !slot.mountDir
          ? findMatchingConnectedFolder(canonicalDir, this.stateDir)
          : null

      // Can take seconds in a large repository. Once the record below is saved the task can be cancelled, and from
      // there on nothing may come between that and the sending.
      const before = chosenTarget === 'app' ? await readWorkspaceState(canonicalDir!) : null

      const now = this.now()
      const task: TaskRecord = {
        id: taskId,
        title,
        target: chosenTarget,
        mode:
          chosenTarget === 'web'
            ? resolvedWebMode === 'task'
              ? 'web_task'
              : 'readonly_text'
            : route.mode,
        webMode: resolvedWebMode,
        status: 'queued',
        projectDir: chosenTarget === 'app' ? canonicalDir : null,
        mountDir:
          chosenTarget === 'app' ? (slot.mountDir ?? matchedConnectedFolder ?? canonicalDir) : null,
        slotId: slot.id,
        convId: slot.convId,
        convTitle: slot.convTitle,
        taskSpaceName: slot.taskSpaceName,
        briefPath: files.briefPath,
        resultPath: files.resultPath,
        model: resolvedTier.model,
        thinkingLevel: resolvedTier.thinkingLevel,
        workType: resolvedTier.workType,
        appliedModeLabel: null,
        caller: req.caller ?? null,
        permissionRequested: req.permissionCap ?? null,
        permissionEffective: perm.effective,
        permissionClamped: perm.clamped,
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        finishedAt: null,
        approvalRequiredAt: null,
        approvalPrompt: null,
        approvalReason: perm.reason,
        error: null,
        reason: null,
        maybeSent: false,
        workerPid: process.pid,
        followups: [],
        resultPreview: '',
        overflowedFromApp,
        routedReason: overflowedFromApp
          ? config.language === 'en'
            ? 'App slots busy; overflowed to Gemini Web'
            : 'App 槽位满载，已溢出至 Gemini 网页版'
          : route.reason,
      }

      saveTask(task, this.stateDir)
      savedTask = task
      appendEvent(
        {
          ts: now,
          taskId,
          kind: 'task_created',
          message: this.text.eventTaskCreated(
            title,
            `${chosenTarget}/${slot.id} (${resolvedTier.model}/${resolvedTier.thinkingLevel})`,
          ),
        },
        this.stateDir,
      )

      if (chosenTarget === 'app') {
        const prompt = buildAppInitialPrompt(
          task.projectDir ?? canonicalDir!,
          task.mountDir,
          taskId,
        )
        const res = await this.appDriver.dispatch({
          taskId,
          slot,
          prompt,
          mountDir: task.mountDir,
          model: task.model,
          isFollowup: false,
          permission: task.permissionEffective,
          isWanted: () => this.isUnderWay(task),
          onUnsent: (textLeft) => this.settleLateRound(task, slot, 'not_sent', textLeft),
        })

        const commit = await withLock(
          'slots',
          () => {
            const freshTask = loadTask(task.id, this.stateDir)
            const freshSlots = loadSlots(this.stateDir)
            const freshSlot = freshSlots.find((s) => s.id === slot.id)
            if (!freshTask || !this.isUnderWay(task) || !freshSlot || freshSlot.currentTaskId !== task.id) {
              return {
                task: this.recordOf(task),
                aborted: true,
                // A later round is in the same conversation, and Stop would be its own.
                stopSlot: res.ok && freshTask?.resultPath === task.resultPath
                  ? {
                      ...slot,
                      convId: res.convId ?? task.convId,
                      convTitle: res.convTitle ?? task.convTitle,
                      mountDir: task.mountDir,
                    }
                  : null,
              }
            }
            const nowDone = this.now()
            if (!res.ok) {
              freshTask.status = 'failed'
              freshTask.error = dispatchError(res, this.text.sendFailed.app, this.language)
              freshTask.reason = res.maybeSent ? 'maybe_sent' : 'dispatch_failed'
              freshTask.maybeSent = Boolean(res.maybeSent)
              freshTask.finishedAt = nowDone
              saveTask(freshTask, this.stateDir)
              endLease(freshSlot, nowDone, res.maybeSent ? freshTask.error : null)
              saveSlots(freshSlots, this.stateDir)
              appendEvent(
                { ts: nowDone, taskId: freshTask.id, kind: 'task_failed', message: freshTask.error },
                this.stateDir,
              )
              return { task: freshTask, aborted: false, stopSlot: null as SlotRecord | null }
            }

            freshTask.status = 'running'
            freshTask.startedAt = nowDone
            freshTask.convId = res.convId ?? freshTask.convId
            freshTask.convTitle = res.convTitle ?? freshTask.convTitle
            if (before) freshTask.workspace = { before: before.hash, changed: null }
            saveTask(freshTask, this.stateDir)
            freshSlot.status = 'busy'
            freshSlot.convId = freshTask.convId
            freshSlot.convTitle = freshTask.convTitle
            freshSlot.mountDir = freshTask.mountDir
            freshSlot.currentTaskId = freshTask.id
            freshSlot.updatedAt = nowDone
            saveSlots(freshSlots, this.stateDir)
            appendEvent(
              { ts: nowDone, taskId: freshTask.id, kind: 'task_started', message: this.text.eventTaskSent(slot.id) },
              this.stateDir,
            )
            return { task: freshTask, aborted: false, stopSlot: null as SlotRecord | null }
          },
          { stateDir: this.stateDir, label: `dispatch-commit-${task.id}` },
        )
        if (commit.aborted && commit.stopSlot) {
          try {
            await this.appDriver.stopTask(commit.stopSlot)
          } catch {
            // best-effort stop after concurrent cancel
          }
        }
        return commit.task
      }

      // Web carrier (chat or task mode)
      const webPrompt = buildWebInitialPrompt(briefText)
      const timeoutSec = Math.max(60, Math.round((req.timeoutMin ?? 45) * 60))
      const res = await this.dispatchWeb({
        taskId,
        slot,
        prompt: webPrompt,
        resultPath: task.resultPath,
        webMode: resolvedWebMode ?? 'chat',
        model: resolvedTier.model,
        thinkingLevel: resolvedTier.thinkingLevel,
        modelMenuKeywords: config.modelMenuKeywords,
        egoServerName: config.egoServerName,
        timeoutSec,
      })

      const webCommit = await withLock(
        'slots',
        () => {
          const freshTask = loadTask(task.id, this.stateDir)
          const freshSlots = loadSlots(this.stateDir)
          const freshSlot = freshSlots.find((s) => s.id === slot.id)
          if (!freshTask || !this.isUnderWay(task) || !freshSlot || freshSlot.currentTaskId !== task.id) {
            return {
              task: this.recordOf(task),
              aborted: true,
              stopSlot: (res.ok && !res.done) || res.maybeSent
                ? { ...slot, taskSpaceName: res.taskSpaceName ?? slot.taskSpaceName }
                : null,
            }
          }
          const nowDone = this.now()
          if (!res.ok) {
            freshTask.status = 'failed'
            freshTask.reason = res.maybeSent ? 'maybe_sent' : res.needsLogin ? 'needs_login' : 'dispatch_failed'
            freshTask.maybeSent = Boolean(res.maybeSent)
            if (res.notSent) freshTask.notSent = true
            freshTask.error = dispatchError(res, this.text.sendFailed.web, this.language)
            freshTask.finishedAt = nowDone
            saveTask(freshTask, this.stateDir)
            endLease(freshSlot, nowDone, res.maybeSent ? freshTask.error : null)
            saveSlots(freshSlots, this.stateDir)
            appendEvent(
              { ts: nowDone, taskId: freshTask.id, kind: 'task_failed', message: freshTask.error, detail: res.detail },
              this.stateDir,
            )
            return { task: freshTask, aborted: false, stopSlot: null as SlotRecord | null }
          }

          if (res.taskSpaceName) freshTask.taskSpaceName = res.taskSpaceName
          if (res.convUrl) freshTask.convId = res.convUrl
          if (res.appliedModeLabel) freshTask.appliedModeLabel = res.appliedModeLabel

          if (res.done && typeof res.responseText === 'string') {
            atomicWriteFile(freshTask.resultPath, `${res.responseText.trim()}\n`, 0o600)
            freshTask.resultPreview = this.readPreview(freshTask.resultPath)
            freshTask.status = 'done'
            freshTask.startedAt = now
            freshTask.finishedAt = nowDone
            saveTask(freshTask, this.stateDir)
            endLease(freshSlot, nowDone)
            saveSlots(freshSlots, this.stateDir)
            appendEvent(
              { ts: nowDone, taskId: freshTask.id, kind: 'task_done', message: this.text.eventTaskDone(freshTask.title, 'web') },
              this.stateDir,
            )
            return { task: freshTask, aborted: false, stopSlot: null as SlotRecord | null }
          }

          freshTask.status = 'running'
          freshTask.startedAt = nowDone
          saveTask(freshTask, this.stateDir)
          freshSlot.status = 'busy'
          freshSlot.taskSpaceName = freshTask.taskSpaceName
          freshSlot.convId = freshTask.convId
          freshSlot.currentTaskId = freshTask.id
          freshSlot.updatedAt = nowDone
          saveSlots(freshSlots, this.stateDir)
          return { task: freshTask, aborted: false, stopSlot: null as SlotRecord | null }
        },
        { stateDir: this.stateDir, label: `dispatch-commit-${task.id}` },
      )
      if (webCommit.aborted && res.notSent) {
        return await this.settleLateRound(task, slot, 'not_sent', res.textLeft)
      }
      return webCommit.aborted && webCommit.stopSlot
        ? await this.stopLateRound(task, webCommit.stopSlot, config.egoServerName)
        : webCommit.task
    } catch (err) {
      if (savedTask && this.isUnderWay(savedTask)) {
        savedTask.status = 'failed'
        savedTask.reason = 'dispatch_exception'
        savedTask.error = err instanceof Error ? err.message : String(err)
        savedTask.finishedAt = this.now()
        saveTask(savedTask, this.stateDir)
      }
      await this.releaseSlotInternal(slot.id, taskId, null, savedTask ?? undefined)
      throw err
    }
  }

  async startFollowup(req: FollowupRequest): Promise<TaskRecord> {
    const existing = loadTask(req.taskId, this.stateDir)
    if (!existing) {
      throw this.taskNotFound(req.taskId)
    }
    if (
      existing.status === 'running' ||
      existing.status === 'needs_approval' ||
      existing.status === 'queued'
    ) {
      throw new BridgeError('task_busy', this.text.followupTooEarly(req.taskId))
    }

    const text = (req.text ?? '').trim()
    if (!text) {
      throw new BridgeError('invalid_params', this.text.followupEmpty)
    }

    const config = loadConfig(this.stateDir)
    if (existing.target === 'app') {
      const refused = refuseAppOffMac(config)
      if (refused) throw new BridgeError(refused.code, refused.reason)
      if (!existing.projectDir) {
        throw new BridgeError('invalid_state', this.text.followupNoDir)
      }
      const sec = checkDirectoryAllowed(existing.projectDir, { language: config.language })
      if (!sec.allowed) {
        throw new BridgeError(sec.code, sec.reason ?? this.text.dirRefused)
      }
    }

    const reserved = await withLock(
      'slots',
      () => {
        reapDeadLeases(this.stateDir)
        const latestConfig = loadConfig(this.stateDir)
        const slots = ensureSlots(latestConfig, this.stateDir)
        const fresh = loadTask(req.taskId, this.stateDir)
        if (!fresh) {
          throw this.taskNotFound(req.taskId)
        }
        if (
          fresh.status === 'running' ||
          fresh.status === 'needs_approval' ||
          fresh.status === 'queued'
        ) {
          throw new BridgeError('task_busy', this.text.followupTooEarly(req.taskId))
        }

        const isUsable = (s: SlotRecord): boolean => {
          if (s.target !== fresh.target) return false
          if (s.status === 'busy' || s.status === 'needs_approval' || s.status === 'error') {
            return false
          }
          return s.status === 'idle' || (fresh.target === 'app' && s.status === 'uninitialized')
        }

        // A slot in `error` never frees itself, so that it is busy would be the wrong thing to say.
        const refusal = (): BridgeError => {
          const held = slots.find((s) => s.id === fresh.slotId && s.status === 'error')
          if (!held) return new BridgeError('busy', this.text.followupSlotBusy(fresh.slotId ?? ''))
          const about = { heldSlot: held.id, target: held.target, space: held.taskSpaceName }
          return new BridgeError('busy', this.text.followupSlotHeld(held.id), about)
        }

        let picked: SlotRecord | undefined
        if (fresh.target === 'app' && fresh.slotId) {
          picked = slots.find((s) => s.id === fresh.slotId && isUsable(s))
          if (!picked) throw refusal()
        } else {
          if (fresh.slotId) {
            picked = slots.find((s) => s.id === fresh.slotId && isUsable(s))
          }
          if (!picked) {
            picked = slots.find((s) => isUsable(s) && s.status === 'idle')
          }
          if (!picked) {
            picked = slots.find((s) => isUsable(s))
          }
          if (!picked) throw refusal()
        }

        const prevTaskState: TaskRecord = {
          ...fresh,
          followups: fresh.followups.map((item) => ({ ...item })),
        }
        // The latest round that has brought something. What Gemini had written when it gave up may be no more than an
        // opening, and then an answer before it is the better one to go on from.
        const latest = { text: readResultText(fresh.resultPath).trim() || fresh.resultPreview, status: fresh.status, reason: fresh.reason }
        const earlier = fresh.followups
          .filter((round) => round.resultPath !== fresh.resultPath)
          .map(({ resultPath, status, reason }) => ({ text: readResultText(resultPath), status, reason }))
        const answers = [...earlier, latest].filter(({ text }) => text.trim()).reverse()
        const quoted = answers.find(({ reason }) => reason !== 'no_reply') ?? answers[0]
        const prevResultPath = fresh.resultPath
        const prevBriefPath = fresh.briefPath

        const previousRound = fresh.permissionEffective
        const requested = req.permissionCap ?? fresh.permissionRequested ?? null
        const perm = resolveEffectivePermission(latestConfig.defaultPermission, requested, previousRound)
        const resolvedTier = req.workType
          ? resolveModelAndThinking({
              workType: req.workType,
              model: req.model ?? null,
              effort: req.effort ?? null,
              defaultModel: latestConfig.defaultModel,
              defaultThinkingLevel: latestConfig.defaultThinkingLevel,
            })
          : {
              ...resolveModelAndThinking({
                workType: null,
                model: req.model ?? null,
                effort: req.effort ?? null,
                defaultModel: (fresh.model as GeminiModel | null) ?? latestConfig.defaultModel,
                defaultThinkingLevel:
                  (fresh.thinkingLevel as ThinkingLevel | null) ?? latestConfig.defaultThinkingLevel,
              }),
              workType: fresh.workType ?? null,
            }

        const now = this.now()
        picked.status = 'busy'
        picked.currentTaskId = fresh.id
        picked.leasePid = process.pid
        picked.leaseStartedAt = now
        picked.lastError = null
        if (fresh.target === 'app') {
          picked.convTitle = fresh.convTitle ?? picked.convTitle
          picked.convId = fresh.convId ?? picked.convId
          picked.mountDir = fresh.mountDir ?? picked.mountDir
        }
        picked.updatedAt = now
        saveSlots(slots, this.stateDir)

        // Stored together with `running`: from here on a poller may recompute the level from this record.
        fresh.permissionRequested = requested
        fresh.permissionPreviousRound = previousRound
        fresh.permissionEffective = perm.effective
        fresh.permissionClamped = perm.clamped
        fresh.status = 'running'
        fresh.slotId = picked.id
        fresh.workerPid = process.pid
        saveTask(fresh, this.stateDir)

        return {
          config: latestConfig,
          slot: { ...picked },
          task: fresh,
          prevTaskState,
          quoted,
          prevResultPath,
          prevBriefPath,
          resolvedTier,
        }
      },
      { stateDir: this.stateDir, label: `followup-reserve-${req.taskId}` },
    )

    const { slot, task: activeTask, prevTaskState, quoted, prevResultPath, prevBriefPath, resolvedTier } = reserved

    try {
      const followupId = `fu-${activeTask.followups.length + 1}-${this.now()}`
      const files =
        activeTask.target === 'app' && activeTask.projectDir
          ? prepareAppTaskFiles(activeTask.projectDir, `${activeTask.id}-${followupId}`, text, this.language)
          : prepareWebTaskFiles(`${activeTask.id}-${followupId}`, text, this.stateDir)

      if (activeTask.followups.length === 0 && prevResultPath) {
        activeTask.followups.push({
          id: 'turn-1',
          text: activeTask.title,
          briefPath: prevBriefPath,
          resultPath: prevResultPath,
          createdAt: activeTask.createdAt,
        })
      }
      // The record goes on to the next round, so how this one ended is kept with it.
      const ended = activeTask.followups.at(-1)
      if (ended) Object.assign(ended, { status: prevTaskState.status, reason: prevTaskState.reason })
      activeTask.followups.push({
        id: followupId,
        text: truncateFollowupText(text),
        briefPath: files.briefPath,
        resultPath: files.resultPath,
        createdAt: this.now(),
      })
      activeTask.briefPath = files.briefPath
      activeTask.resultPath = files.resultPath
      activeTask.resultPreview = ''
      activeTask.slotId = slot.id
      activeTask.taskSpaceName = slot.taskSpaceName
      activeTask.model = resolvedTier.model
      activeTask.thinkingLevel = resolvedTier.thinkingLevel
      activeTask.workType = resolvedTier.workType
      if (
        activeTask.target === 'web' &&
        (req.workType === 'code' || req.workType === 'review')
      ) {
        activeTask.webMode = 'task'
        activeTask.mode = 'web_task'
      }
      activeTask.status = 'running'
      activeTask.error = null
      activeTask.reason = null
      activeTask.finishedAt = null
      activeTask.approvalRequiredAt = null
      activeTask.approvalPrompt = null
      delete activeTask.workspace
      delete activeTask.notSent
      delete activeTask.slotHeld
      activeTask.workerPid = process.pid
      saveTask(activeTask, this.stateDir)

      if (activeTask.target === 'app') {
        const prompt = buildAppFollowupPrompt(
          activeTask.projectDir!,
          activeTask.mountDir,
          activeTask.id,
          files.briefPath,
          files.resultPath,
        )
        const before = await readWorkspaceState(activeTask.projectDir!)
        // That can take seconds, and a round that was cancelled meanwhile is not sent.
        if (!this.isUnderWay(activeTask)) return await this.settleLateRound(activeTask, slot, 'not_sent')
        const res = await this.appDriver.dispatch({
          taskId: activeTask.id,
          slot,
          prompt,
          mountDir: activeTask.mountDir,
          model: activeTask.model,
          isFollowup: true,
          permission: activeTask.permissionEffective,
          isWanted: () => this.isUnderWay(activeTask),
          onUnsent: (textLeft) => this.settleLateRound(activeTask, slot, 'not_sent', textLeft),
        })
        const fuCommit = await withLock(
          'slots',
          () => {
            const freshTask = loadTask(activeTask.id, this.stateDir)
            const freshSlots = loadSlots(this.stateDir)
            const freshSlot = freshSlots.find((s) => s.id === slot.id)
            if (!freshTask || !this.isUnderWay(activeTask) || !freshSlot || freshSlot.currentTaskId !== activeTask.id) {
              return {
                task: this.recordOf(activeTask),
                aborted: true,
                // As in a first round.
                stopSlot: res.ok && freshTask?.resultPath === activeTask.resultPath
                  ? { ...slot, convId: res.convId ?? slot.convId, convTitle: res.convTitle ?? slot.convTitle }
                  : null,
              }
            }
            if (!res.ok) {
              const nowFail = this.now()
              freshTask.status = 'failed'
              freshTask.error = dispatchError(res, this.text.followupFailed.app, this.language)
              freshTask.reason = res.maybeSent ? 'maybe_sent' : 'dispatch_failed'
              freshTask.maybeSent = Boolean(res.maybeSent)
              freshTask.finishedAt = nowFail
              saveTask(freshTask, this.stateDir)
              endLease(freshSlot, nowFail, res.maybeSent ? freshTask.error : null)
              saveSlots(freshSlots, this.stateDir)
              return { task: freshTask, aborted: false, stopSlot: null as SlotRecord | null }
            }
            if (before) {
              freshTask.workspace = { before: before.hash, changed: null }
              saveTask(freshTask, this.stateDir)
            }
            return { task: freshTask, aborted: false, stopSlot: null as SlotRecord | null }
          },
          { stateDir: this.stateDir, label: `followup-commit-${activeTask.id}` },
        )
        if (fuCommit.aborted && fuCommit.stopSlot) {
          try {
            await this.appDriver.stopTask(fuCommit.stopSlot)
          } catch {
            // best-effort stop after concurrent cancel
          }
        }
        return fuCommit.task
      }

      // Web followup ALWAYS opens a fresh clean session with prior context to avoid Gemini Web multi-turn SPA stalls.
      const webPrompt = buildWebFollowupPrompt(activeTask.title, quoted?.text ?? '', text, quoted?.status === 'done')
      const res = await this.dispatchWeb({
        taskId: activeTask.id,
        slot,
        prompt: webPrompt,
        resultPath: activeTask.resultPath,
        webMode: activeTask.webMode ?? 'chat',
        model: resolvedTier.model,
        thinkingLevel: resolvedTier.thinkingLevel,
        modelMenuKeywords: reserved.config.modelMenuKeywords,
        egoServerName: reserved.config.egoServerName,
        timeoutSec: Math.max(60, Math.round((req.timeoutMin ?? 45) * 60)),
      })
      const webFuCommit = await withLock(
        'slots',
        () => {
          const freshTask = loadTask(activeTask.id, this.stateDir)
          const freshSlots = loadSlots(this.stateDir)
          const freshSlot = freshSlots.find((s) => s.id === slot.id)
          if (!freshTask || !this.isUnderWay(activeTask) || !freshSlot || freshSlot.currentTaskId !== activeTask.id) {
            return {
              task: this.recordOf(activeTask),
              aborted: true,
              stopSlot: (res.ok && !res.done) || res.maybeSent
                ? { ...slot, taskSpaceName: res.taskSpaceName ?? slot.taskSpaceName }
                : null,
            }
          }
          const nowFu = this.now()
          if (!res.ok) {
            freshTask.status = 'failed'
            freshTask.reason = res.maybeSent ? 'maybe_sent' : res.needsLogin ? 'needs_login' : 'dispatch_failed'
            freshTask.maybeSent = Boolean(res.maybeSent)
            if (res.notSent) freshTask.notSent = true
            freshTask.error = dispatchError(res, this.text.followupFailed.web, this.language)
            freshTask.finishedAt = nowFu
            saveTask(freshTask, this.stateDir)
            endLease(freshSlot, nowFu, res.maybeSent ? freshTask.error : null)
            saveSlots(freshSlots, this.stateDir)
            appendEvent(
              { ts: nowFu, taskId: freshTask.id, kind: 'task_failed', message: freshTask.error, detail: res.detail },
              this.stateDir,
            )
            return { task: freshTask, aborted: false, stopSlot: null as SlotRecord | null }
          }
          if (res.taskSpaceName) freshTask.taskSpaceName = res.taskSpaceName
          if (res.convUrl) freshTask.convId = res.convUrl
          if (res.appliedModeLabel) freshTask.appliedModeLabel = res.appliedModeLabel

          if (res.done && typeof res.responseText === 'string') {
            atomicWriteFile(freshTask.resultPath, `${res.responseText.trim()}\n`, 0o600)
            freshTask.resultPreview = this.readPreview(freshTask.resultPath)
            freshTask.status = 'done'
            freshTask.finishedAt = nowFu
            saveTask(freshTask, this.stateDir)
            endLease(freshSlot, nowFu)
            saveSlots(freshSlots, this.stateDir)
          } else {
            saveTask(freshTask, this.stateDir)
          }
          return { task: freshTask, aborted: false, stopSlot: null as SlotRecord | null }
        },
        { stateDir: this.stateDir, label: `followup-commit-${activeTask.id}` },
      )
      if (webFuCommit.aborted && res.notSent) {
        return await this.settleLateRound(activeTask, slot, 'not_sent', res.textLeft)
      }
      return webFuCommit.aborted && webFuCommit.stopSlot
        ? await this.stopLateRound(activeTask, webFuCommit.stopSlot, reserved.config.egoServerName)
        : webFuCommit.task
    } catch (err) {
      await withLock(
        'slots',
        () => {
          const currentTask = loadTask(prevTaskState.id, this.stateDir)
          // It may have thrown before the record got the result file of this round.
          const isLater =
            currentTask && ![prevTaskState.resultPath, activeTask.resultPath].includes(currentTask.resultPath)
          if (!isLater && currentTask?.status !== 'cancelled') {
            // It speaks of the round before, and this one may have gone out before it threw.
            delete prevTaskState.notSent
            // On the Web this round may have used another slot, and then the one before may still wait for the user.
            if (slot.id === prevTaskState.slotId || !prevTaskState.slotHeld) delete prevTaskState.slotHeld
            saveTask(prevTaskState, this.stateDir)
          }
          const slots = loadSlots(this.stateDir)
          const curSlot = slots.find((s) => s.id === slot.id)
          if (curSlot?.currentTaskId === prevTaskState.id && !(isLater && currentTask.slotId === slot.id)) {
            endLease(curSlot, this.now())
            saveSlots(slots, this.stateDir)
          }
        },
        { stateDir: this.stateDir, label: `followup-rollback-${req.taskId}` },
      )
      throw err
    }
  }

  async pollOnce(taskId: string): Promise<TaskRecord | null> {
    const task = loadTask(taskId, this.stateDir)
    if (!task) return null
    if (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled') {
      return task
    }

    const config = loadConfig(this.stateDir)
    const slots = loadSlots(this.stateDir)
    const slot = slots.find((s) => s.id === task.slotId)
    const expectedSlotId = task.slotId
    const expectedResultPath = task.resultPath

    if (task.target === 'app') {
      const doneCheck = checkResultDone(expectedResultPath)
      if (doneCheck.done) {
        const after = task.workspace ? await readWorkspaceState(task.projectDir!) : null
        return withLock(
          'slots',
          () => {
            const freshTask = loadTask(taskId, this.stateDir)
            if (!freshTask) return null
            if (
              freshTask.status === 'done' ||
              freshTask.status === 'failed' ||
              freshTask.status === 'cancelled'
            ) {
              return freshTask
            }
            if (freshTask.slotId !== expectedSlotId || freshTask.resultPath !== expectedResultPath) {
              return freshTask
            }
            const freshSlots = loadSlots(this.stateDir)
            const freshSlot = freshSlots.find((s) => s.id === expectedSlotId)
            if (!freshSlot || freshSlot.currentTaskId !== taskId) {
              return freshTask
            }
            const now = this.now()
            if (existsSync(freshTask.resultPath)) {
              freshTask.resultPreview = this.readPreview(freshTask.resultPath)
            }
            freshTask.status = 'done'
            freshTask.finishedAt = now
            freshTask.approvalRequiredAt = null
            freshTask.approvalPrompt = null
            freshTask.reason = null
            if (freshTask.workspace) {
              freshTask.workspace.changed = workspaceChanged(freshTask.workspace.before, after)
            }
            saveTask(freshTask, this.stateDir)
            endLease(freshSlot, now)
            saveSlots(freshSlots, this.stateDir)
            appendEvent(
              { ts: now, taskId, kind: 'task_done', message: this.text.eventTaskDone(freshTask.title, 'app') },
              this.stateDir,
            )
            return freshTask
          },
          { stateDir: this.stateDir, label: `poll-commit-${taskId}` },
        )
      }

      if (!slot) {
        return withLock(
          'slots',
          () => {
            const freshTask = loadTask(taskId, this.stateDir)
            if (!freshTask) return null
            if (
              freshTask.status === 'done' ||
              freshTask.status === 'failed' ||
              freshTask.status === 'cancelled'
            ) {
              return freshTask
            }
            freshTask.status = 'failed'
            freshTask.reason = 'slot_missing'
            freshTask.error = this.text.slotMissing.app
            freshTask.finishedAt = this.now()
            saveTask(freshTask, this.stateDir)
            return freshTask
          },
          { stateDir: this.stateDir, label: `poll-commit-${taskId}` },
        )
      }

      const pollSlot: SlotRecord = {
        ...slot,
        mountDir: slot.mountDir ?? task.mountDir,
      }
      const livePerm = resolveEffectivePermission(
        config.defaultPermission,
        task.permissionRequested,
        task.permissionPreviousRound,
      )
      const approvalLimitMs = config.approvalTimeoutMin * 60 * 1000
      const isOverdue = ({ status, approvalRequiredAt }: TaskRecord, now: number): boolean =>
        approvalLimitMs > 0 &&
        status === 'needs_approval' &&
        approvalRequiredAt !== null &&
        now - approvalRequiredAt >= approvalLimitMs
      let pollRes = await this.appDriver.poll(pollSlot, livePerm.effective, task.projectDir)
      // Without a sign of the task its approval would never time out, or do so although it was given long ago.
      const lookedInside = !pollRes.reachable && isOverdue(task, this.now())
      if (lookedInside) pollRes = await this.appDriver.poll(pollSlot, livePerm.effective, task.projectDir, true)
      const outcome = await withLock(
        'slots',
        () => {
          const freshTask = loadTask(taskId, this.stateDir)
          if (!freshTask) return { task: null as TaskRecord | null, stopSlot: null as SlotRecord | null }
          if (
            freshTask.status === 'done' ||
            freshTask.status === 'failed' ||
            freshTask.status === 'cancelled'
          ) {
            return { task: freshTask, stopSlot: null as SlotRecord | null }
          }
          if (freshTask.slotId !== expectedSlotId || freshTask.resultPath !== expectedResultPath) {
            return { task: freshTask, stopSlot: null as SlotRecord | null }
          }
          const freshSlots = loadSlots(this.stateDir)
          const freshSlot = freshSlots.find((s) => s.id === expectedSlotId)
          if (!freshSlot || freshSlot.currentTaskId !== taskId) {
            return { task: freshTask, stopSlot: null as SlotRecord | null }
          }

          const now = this.now()
          let taskDirty = false
          let slotsDirty = false
          if (
            freshTask.permissionEffective !== livePerm.effective ||
            freshTask.permissionClamped !== livePerm.clamped
          ) {
            freshTask.permissionEffective = livePerm.effective
            freshTask.permissionClamped = livePerm.clamped
            taskDirty = true
          }
          if (pollRes.convTitle && pollRes.convTitle !== freshTask.convTitle) {
            freshTask.convTitle = pollRes.convTitle
            freshSlot.convTitle = pollRes.convTitle
            freshSlot.updatedAt = now
            taskDirty = true
            slotsDirty = true
          }
          if (existsSync(freshTask.resultPath)) {
            const nextPreview = this.readPreview(freshTask.resultPath)
            if (nextPreview !== freshTask.resultPreview) {
              freshTask.resultPreview = nextPreview
              taskDirty = true
            }
          }
          if (pollRes.autoAllowedAction) {
            appendEvent(
              {
                ts: now,
                taskId,
                kind: 'task_approval_auto_allowed',
                message: this.text.eventAutoAllowed(freshTask.permissionEffective, pollRes.autoAllowedAction),
              },
              this.stateDir,
            )
          }

          if (pollRes.needsApproval) {
            const firstApproval = freshTask.status !== 'needs_approval'
            const nextPrompt =
              pollRes.approvalPrompt ??
              (config.language === 'en'
                ? 'Gemini.app is waiting for action confirmation'
                : 'Gemini.app 正在等待操作确认')
            const nextReason =
              pollRes.approvalReason ??
              (config.language === 'en' ? 'Manual approval required' : '需要人工审批')
            // The card says more than its row did, which does not make it a new one.
            const promptChanged =
              !firstApproval &&
              !lookedInside &&
              freshTask.approvalPrompt !== null &&
              freshTask.approvalPrompt !== nextPrompt
            if (
              firstApproval ||
              freshTask.approvalRequiredAt === null ||
              promptChanged ||
              freshTask.approvalReason !== nextReason
            ) {
              freshTask.status = 'needs_approval'
              freshTask.approvalRequiredAt =
                firstApproval || promptChanged || freshTask.approvalRequiredAt === null
                  ? now
                  : freshTask.approvalRequiredAt
              freshTask.approvalPrompt = nextPrompt
              freshTask.approvalReason = nextReason
              taskDirty = true
            }
            if (freshSlot.status !== 'needs_approval' || freshSlot.currentTaskId !== freshTask.id) {
              freshSlot.status = 'needs_approval'
              freshSlot.currentTaskId = freshTask.id
              freshSlot.updatedAt = now
              slotsDirty = true
            }

            if (firstApproval) {
              appendEvent(
                {
                  ts: now,
                  taskId,
                  kind: 'task_needs_approval',
                  message: this.text.eventNeedsApproval(freshTask.title, nextPrompt),
                },
                this.stateDir,
              )
            }
          }

          if ((pollRes.needsApproval || (lookedInside && !pollRes.reachable)) && isOverdue(freshTask, now)) {
            freshTask.status = 'failed'
            freshTask.reason = 'approval_timeout'
            freshTask.error = this.text.approvalTimedOut(config.approvalTimeoutMin, null)
            freshTask.resultPreview = this.readPreview(freshTask.resultPath)
            freshTask.finishedAt = now
            saveTask(freshTask, this.stateDir)
            if (slotsDirty) saveSlots(freshSlots, this.stateDir)
            return { task: freshTask, stopSlot: { ...freshSlot } }
          }

          if (freshTask.status === 'needs_approval' && pollRes.reachable && !pollRes.needsApproval) {
            freshTask.status = 'running'
            freshTask.approvalRequiredAt = null
            freshTask.approvalPrompt = null
            freshSlot.status = 'busy'
            freshSlot.currentTaskId = freshTask.id
            freshSlot.updatedAt = now
            saveTask(freshTask, this.stateDir)
            saveSlots(freshSlots, this.stateDir)
            appendEvent(
              { ts: now, taskId, kind: 'task_resumed', message: this.text.eventApprovalHandled },
              this.stateDir,
            )
          } else {
            if (taskDirty) saveTask(freshTask, this.stateDir)
            if (slotsDirty) saveSlots(freshSlots, this.stateDir)
          }
          return { task: freshTask, stopSlot: null as SlotRecord | null }
        },
        { stateDir: this.stateDir, label: `poll-commit-${taskId}` },
      )

      if (outcome.task && outcome.stopSlot) {
        return this.stopTimedOut(outcome.task, outcome.stopSlot, config.egoServerName, (stopped) =>
          this.text.approvalTimedOut(config.approvalTimeoutMin, stopped),
        )
      }
      return outcome.task
    }

    // Web polling
    if (!slot) {
      return withLock(
        'slots',
        () => {
          const freshTask = loadTask(taskId, this.stateDir)
          if (!freshTask) return null
          if (
            freshTask.status === 'done' ||
            freshTask.status === 'failed' ||
            freshTask.status === 'cancelled'
          ) {
            return freshTask
          }
          freshTask.status = 'failed'
          freshTask.reason = 'slot_missing'
          freshTask.error = this.text.slotMissing.web
          freshTask.finishedAt = this.now()
          saveTask(freshTask, this.stateDir)
          return freshTask
        },
        { stateDir: this.stateDir, label: `poll-commit-${taskId}` },
      )
    }

    const webRes = await this.webDriver.poll(slot, expectedResultPath, config.egoServerName)
    return withLock(
      'slots',
      () => {
        const freshTask = loadTask(taskId, this.stateDir)
        if (!freshTask) return null
        if (
          freshTask.status === 'done' ||
          freshTask.status === 'failed' ||
          freshTask.status === 'cancelled'
        ) {
          return freshTask
        }
        if (freshTask.slotId !== expectedSlotId || freshTask.resultPath !== expectedResultPath) {
          return freshTask
        }
        const freshSlots = loadSlots(this.stateDir)
        const freshSlot = freshSlots.find((s) => s.id === expectedSlotId)
        if (!freshSlot || freshSlot.currentTaskId !== taskId) {
          return freshTask
        }

        const now = this.now()
        let taskDirty = false
        if (webRes.convUrl && webRes.convUrl.includes('/app/') && webRes.convUrl !== freshTask.convId) {
          freshTask.convId = webRes.convUrl
          taskDirty = true
        }
        if (webRes.needsLogin) {
          freshTask.status = 'failed'
          freshTask.reason = 'needs_login'
          freshTask.error = webRes.error ?? this.text.webSignedOut
          freshTask.finishedAt = now
          saveTask(freshTask, this.stateDir)
          endLease(freshSlot, now)
          saveSlots(freshSlots, this.stateDir)
          return freshTask
        }
        if (webRes.ending) {
          const { status, reason, kind } = WEB_ENDINGS[webRes.ending]
          const message = {
            written: this.text.eventTaskDone(freshTask.title, 'web'),
            stopped: this.text.eventTaskCancelled(freshTask.title),
            gave_up: this.text.webNoReply,
          }[webRes.ending]
          // Also if it is empty: before there is a reply, something else on the page may have been taken for one.
          const answer = webRes.responseText?.trim()
          atomicWriteFile(freshTask.resultPath, answer ? `${answer}\n` : '', 0o600)
          freshTask.resultPreview = this.readPreview(freshTask.resultPath)
          Object.assign(freshTask, { status, reason, error: status === 'failed' ? message : null, finishedAt: now })
          saveTask(freshTask, this.stateDir)
          endLease(freshSlot, now)
          saveSlots(freshSlots, this.stateDir)
          appendEvent({ ts: now, taskId, kind, message }, this.stateDir)
          return freshTask
        }
        if (webRes.error && !webRes.reachable) {
          freshTask.status = 'failed'
          freshTask.reason = 'web_unreachable'
          freshTask.error = webRes.error
          freshTask.finishedAt = now
          saveTask(freshTask, this.stateDir)
          endLease(freshSlot, now)
          saveSlots(freshSlots, this.stateDir)
          return freshTask
        }
        if (
          webRes.reachable &&
          typeof webRes.responseText === 'string' &&
          webRes.responseText.trim().length > 0
        ) {
          const partial = `${webRes.responseText.trim()}\n`
          const currentPartial = readResultText(freshTask.resultPath)
          if (partial !== currentPartial) {
            atomicWriteFile(freshTask.resultPath, partial, 0o600)
            const nextPreview = this.readPreview(freshTask.resultPath)
            if (nextPreview !== freshTask.resultPreview) {
              freshTask.resultPreview = nextPreview
            }
            taskDirty = true
          }
        }
        if (taskDirty) saveTask(freshTask, this.stateDir)
        return freshTask
      },
      { stateDir: this.stateDir, label: `poll-commit-${taskId}` },
    )
  }

  async pollUntilSettled(taskId: string, timeoutMin = 45): Promise<TaskRecord> {
    const config = loadConfig(this.stateDir)
    const initialResultPath = loadTask(taskId, this.stateDir)?.resultPath ?? null
    let lastTick = this.now()
    let deadline = lastTick + Math.max(1, timeoutMin) * 60 * 1000
    while (true) {
      let task: TaskRecord | null = null
      try {
        task = await this.pollOnce(taskId)
      } catch (err) {
        if (err instanceof BridgeError && err.code === 'task_not_found') {
          throw err
        }
        const tickNow = this.now()
        if (tickNow >= deadline) {
          throw err
        }
        await this.sleep(config.pollIntervalMs)
        continue
      }
      if (!task) {
        throw this.taskNotFound(taskId)
      }
      if (initialResultPath && task.resultPath !== initialResultPath) {
        return task
      }
      if (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled') {
        return task
      }
      const tickNow = this.now()
      const elapsed = Math.max(0, tickNow - lastTick)
      lastTick = tickNow
      if (task.status === 'needs_approval') {
        deadline += elapsed
      }
      if (tickNow >= deadline) {
        const timedOut = await withLock(
          'slots',
          () => {
            const freshTask = loadTask(taskId, this.stateDir)
            if (!freshTask) {
              throw this.taskNotFound(taskId)
            }
            if (
              freshTask.status === 'done' ||
              freshTask.status === 'failed' ||
              freshTask.status === 'cancelled'
            ) {
              return { task: freshTask, ownedSlot: null as SlotRecord | null }
            }
            const freshSlots = loadSlots(this.stateDir)
            const ownedSlot =
              freshSlots.find((s) => s.id === freshTask.slotId && s.currentTaskId === taskId) ?? null
            freshTask.status = 'failed'
            freshTask.reason = 'timeout'
            freshTask.error = this.text.taskTimedOut(timeoutMin, null)
            freshTask.resultPreview = this.readPreview(freshTask.resultPath)
            freshTask.finishedAt = this.now()
            saveTask(freshTask, this.stateDir)
            if (!ownedSlot) {
              appendEvent(
                { ts: freshTask.finishedAt, taskId, kind: 'task_failed', message: freshTask.error },
                this.stateDir,
              )
            }
            return { task: freshTask, ownedSlot: ownedSlot ? { ...ownedSlot } : null }
          },
          { stateDir: this.stateDir, label: `poll-timeout-${taskId}` },
        )
        if (timedOut.ownedSlot) {
          return this.stopTimedOut(timedOut.task, timedOut.ownedSlot, config.egoServerName, (stopped) =>
            this.text.taskTimedOut(timeoutMin, stopped),
          )
        }
        return timedOut.task
      }
      await this.sleep(config.pollIntervalMs)
    }
  }

  async waitForTask(taskId: string, waitSeconds = 120): Promise<TaskRecord> {
    const deadline = this.now() + Math.max(0.1, waitSeconds) * 1000
    while (true) {
      const task = loadTask(taskId, this.stateDir)
      if (!task) {
        throw this.taskNotFound(taskId)
      }
      if (
        task.status === 'done' ||
        task.status === 'failed' ||
        task.status === 'cancelled' ||
        task.status === 'needs_approval'
      ) {
        return task
      }
      if (this.now() >= deadline) {
        return task
      }
      await this.sleep(Math.min(250, Math.max(25, deadline - this.now())))
    }
  }

  /**
   * Waits until the current round of a task ends or asks for approval. Without `waitSeconds` there is no
   * limit of its own: every task has a timeout. Unlike waitForTask, it notices a poller that died (which is
   * the only thing it changes, as `status` does) and refuses to report a later round in place of this one.
   */
  async waitForRound(taskId: string, waitSeconds = Infinity): Promise<TaskRecord> {
    const load = (): TaskRecord => {
      const task = loadTask(taskId, this.stateDir)
      if (!task) {
        throw this.taskNotFound(taskId)
      }
      return task
    }
    // Every round has a result file of its own.
    const { resultPath } = load()
    const deadline = this.now() + waitSeconds * 1000
    let nextReap = this.now()
    while (true) {
      // Also before giving up, so that what is returned then is as fresh as `status`.
      if (this.now() >= nextReap || this.now() >= deadline) {
        await reapDeadLeasesLocked(this.stateDir)
        nextReap = this.now() + REAP_INTERVAL_MS
      }
      const slots = loadSlots(this.stateDir)
      const task = load()
      if (task.resultPath !== resultPath) {
        throw new BridgeError('new_round', t(loadConfig(this.stateDir).language).waitNewRound(resultPath))
      }
      const goesOn = task.status === 'queued' || task.status === 'running' || isBeingStopped(task, slots)
      if (!goesOn || this.now() >= deadline) {
        return task
      }
      await this.sleep(Math.min(250, deadline - this.now()))
    }
  }

  async cancel(taskId: string): Promise<TaskRecord> {
    const config = loadConfig(this.stateDir)
    const result = await withLock(
      'slots',
      () => {
        const freshTask = loadTask(taskId, this.stateDir)
        if (!freshTask) {
          throw this.taskNotFound(taskId)
        }
        if (
          freshTask.status === 'done' ||
          freshTask.status === 'failed' ||
          freshTask.status === 'cancelled'
        ) {
          return { task: freshTask, ownedSlot: null as SlotRecord | null }
        }
        const freshSlots = loadSlots(this.stateDir)
        const now = this.now()
        const ownedSlot =
          freshSlots.find((s) => s.id === freshTask.slotId && s.currentTaskId === taskId) ?? null
        if (ownedSlot) {
          ownedSlot.leasePid = process.pid
          ownedSlot.leaseStartedAt = now
          ownedSlot.updatedAt = now
          saveSlots(freshSlots, this.stateDir)
        }
        freshTask.status = 'cancelled'
        freshTask.reason = 'user_cancelled'
        freshTask.finishedAt = now
        freshTask.resultPreview = this.readPreview(freshTask.resultPath)
        saveTask(freshTask, this.stateDir)
        appendEvent(
          { ts: now, taskId, kind: 'task_cancelled', message: this.text.eventTaskCancelled(freshTask.title) },
          this.stateDir,
        )
        return { task: freshTask, ownedSlot: ownedSlot ? { ...ownedSlot } : null }
      },
      { stateDir: this.stateDir, label: `cancel-${taskId}` },
    )

    if (result.ownedSlot) {
      let outcome: StopOutcome = false
      const { target, resultPath } = result.task
      const { id: slotId } = result.ownedSlot
      const isUnsent = () => {
        const fresh = loadTask(taskId, this.stateDir)
        const isLater = fresh?.resultPath !== resultPath
        if (!isLater && fresh?.notSent) return true
        // On the Web the slot tells as well. The dispatch gives it back once a follow-up in another slot has the record.
        // And whoever has the slot by now has its tab too, so the rest of this round is left to the dispatch.
        const holder = loadSlots(this.stateDir).find((slot) => slot.id === slotId)?.currentTaskId
        return target === 'web' && (holder !== taskId || (isLater && fresh?.slotId === slotId))
      }
      try {
        if (target === 'app') {
          outcome = await this.appDriver.stopTask(result.ownedSlot, isUnsent)
        } else {
          outcome = await this.webDriver.stopTask(result.ownedSlot, config.egoServerName, resultPath, isUnsent)
        }
      } catch {
        outcome = false
      }
      await withLock(
        'slots',
        () => {
          // The user may have released the slot and followed up meanwhile.
          result.task = this.noteStop(result.task, outcome) ?? result.task
        },
        { stateDir: this.stateDir, label: `cancel-stop-${taskId}` },
      )
      const heldFor = outcome === false ? this.text.stopUnconfirmed[result.task.target] : null
      await this.releaseSlotInternal(result.ownedSlot.id, taskId, heldFor, result.task)
    }
    return result.task
  }

  getTaskWithFullResult(taskId: string): { task: TaskRecord; result: string } | null {
    const task = loadTask(taskId, this.stateDir)
    if (!task) return null
    return { task, result: readResultText(task.resultPath) }
  }

  listTasks(limit = 50): TaskRecord[] {
    return loadTasks(this.stateDir, limit)
  }
}

export function formatTaskSummary(task: TaskRecord, language: BridgeLanguage): string {
  const rel = path.basename(task.projectDir ?? '') || (task.target === 'web' ? t(language).targetWebChat() : '')
  const tier = [task.model, task.thinkingLevel].filter(Boolean).join('/')
  return `${task.title} [${task.target}/${task.slotId ?? '-'}${tier ? ` · ${tier}` : ''}]${rel ? ` · ${rel}` : ''} -> ${task.status}`
}
