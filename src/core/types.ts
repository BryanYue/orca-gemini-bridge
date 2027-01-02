import type { CommandInfo } from './command-check.ts'
import type { BridgeLanguage } from './i18n.ts'
import type { GeminiModel, ThinkingLevel, WebMode, WorkType } from './model-tier.ts'

export type { BridgeLanguage }

export const PERMISSION_LEVELS = ['ask', 'safe_auto', 'full_access'] as const
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number]

export const TARGET_KINDS = ['app', 'web'] as const
export type TargetKind = (typeof TARGET_KINDS)[number]

export const TARGET_REQUESTS = ['auto', 'app', 'web'] as const
export type TargetRequest = (typeof TARGET_REQUESTS)[number]

export const TASK_MODES = ['workspace', 'readonly_text', 'web_task'] as const
export type TaskMode = (typeof TASK_MODES)[number]

export const TASK_STATUSES = [
  'queued',
  'running',
  'needs_approval',
  'done',
  'failed',
  'cancelled',
] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

export const SLOT_STATUSES = [
  'uninitialized',
  'idle',
  'busy',
  'needs_approval',
  'error',
] as const
export type SlotStatus = (typeof SLOT_STATUSES)[number]

export const DOCTOR_ITEM_STATUSES = ['ok', 'warn', 'fail'] as const
export type DoctorItemStatus = (typeof DOCTOR_ITEM_STATUSES)[number]

export interface BridgeConfig {
  language: BridgeLanguage
  defaultPermission: PermissionLevel
  defaultModel: GeminiModel
  defaultThinkingLevel: ThinkingLevel
  modelMenuKeywords: string
  maxAppSlots: number
  maxWebSlots: number
  approvalTimeoutMin: number
  queueTimeoutSec: number
  pollIntervalMs: number
  webEnabled: boolean
  webAllowOverflow: boolean
  egoServerName: string
  systemNotifications: boolean
  updatedAt: number
}

export interface TaskFollowupRecord {
  id: string
  text: string
  briefPath: string
  resultPath: string
  createdAt: number
  /** How this round ended. Noted once there is a later one, and absent in the records of earlier versions. */
  status?: TaskStatus
  reason?: string | null
}

export interface TaskCallerInfo {
  agent: string | null
  sessionId: string | null
  terminalId: string | null
  paneKey: string | null
  workspaceId: string | null
  title: string | null
  repo: string | null
  cwd: string | null
}

export interface TaskRecord {
  id: string
  title: string
  target: TargetKind
  mode: TaskMode
  webMode: WebMode | null
  status: TaskStatus
  projectDir: string | null
  mountDir: string | null
  slotId: string | null
  convId: string | null
  convTitle: string | null
  taskSpaceName: string | null
  briefPath: string
  resultPath: string
  model: GeminiModel | null
  thinkingLevel: ThinkingLevel | null
  workType: WorkType | null
  appliedModeLabel?: string | null
  caller?: TaskCallerInfo | null
  permissionRequested: PermissionLevel | null
  /** Followups only: what the previous round ended with. Kept here because every poll recomputes the level. */
  permissionPreviousRound?: PermissionLevel | null
  permissionEffective: PermissionLevel
  permissionClamped: boolean
  createdAt: number
  updatedAt: number
  startedAt: number | null
  finishedAt: number | null
  approvalRequiredAt: number | null
  approvalPrompt: string | null
  approvalReason: string | null
  error: string | null
  reason: string | null
  maybeSent: boolean
  /**
   * The current round was cancelled, or is one of a Web task and failed, and it is certain that nothing was pressed.
   * Absent when that is not certain, and in the records of earlier versions, which could not tell. A cancelled round
   * then only has an `error` if its text could not be taken out of the input box.
   */
  notSent?: true
  /**
   * The current round ran out of time or was no longer followed, and its slot stays in `error` until the user
   * releases it. Absent in the records of earlier versions, and where the rest of the record says as much.
   * false: the round was cancelled or ran out of time, and Gemini was seen to stop or got nothing, so nothing has to be
   * held for it.
   */
  slotHeld?: boolean
  workerPid: number | null
  followups: TaskFollowupRecord[]
  resultPreview: string
  overflowedFromApp: boolean
  routedReason: string
  /**
   * App tasks: the working tree as it was before the current round was sent, as a hash, and whether it
   * differed when the round ended. `changed` stays null when that is not known. Set once the message has
   * gone out, so a send that failed or is still in flight has nothing to compare with.
   */
  workspace?: { before: string; changed: boolean | null }
}

/**
 * A tab of the bridge in ego lite: its label, and the Space the label counts in. In a Space that was closed and made
 * anew, labels start from p1 again, and the same one may be a tab of the user. Earlier versions always used p1 and kept
 * neither.
 */
export interface WebTab {
  pageLabel?: string
  spaceId?: number
}

/** Of a Web slot it also says which tab was used last. That is for the bridge itself: see `publicSlot`. */
export interface SlotRecord extends WebTab {
  id: string
  target: TargetKind
  index: number
  status: SlotStatus
  convTitle: string | null
  convId: string | null
  mountDir: string | null
  taskSpaceName: string | null
  currentTaskId: string | null
  leasePid: number | null
  leaseStartedAt: number | null
  lastError: string | null
  updatedAt: number
}

export interface DoctorCheckItem {
  id: string
  label: string
  status: DoctorItemStatus
  detail: string
  steps: string[]
}

export type CarrierReasonCode =
  | 'linux_unsupported'
  | 'web_disabled'
  | 'no_ego_browser'
  | 'not_macos'
  | 'not_installed'
  | 'orca_computer_unavailable'
  | 'no_connected_folder'
  | 'all_slots_error'

export interface DoctorCarrier {
  /** Its prerequisites are present. Web sign-in cannot be checked, see `note`. */
  usable: boolean
  readySlots: number
  maxSlots: number
  reasonCode: CarrierReasonCode | null
  reason: string | null
  note: string | null
}

export interface DoctorReport {
  /** Null: not checked (`--target`). Absent in a doctor.json written before 0.2.0. */
  carriers?: { web: DoctorCarrier | null; app: DoctorCarrier | null }
  /** Set on a one-sided check, which is never cached. */
  target?: TargetKind
  commands?: CommandInfo[]
  /** The language its sentences are in. Only in doctor.json, for the panel. */
  language?: BridgeLanguage
  checkedAt: number
  ok: boolean
  items: DoctorCheckItem[]
  connectedFolders: string[]
  activeUserAlias: string | null
  geminiInstalled: boolean
  geminiRunning: boolean
  geminiVersion: string | null
  orcaComputerAvailable: boolean
  orcaComputerBackground: boolean
  egoBrowserPath: string | null
}

export interface BridgeEvent {
  ts: number
  taskId: string | null
  kind:
    | 'task_created'
    | 'task_started'
    | 'task_needs_approval'
    | 'task_approval_auto_allowed'
    | 'task_resumed'
    | 'task_done'
    | 'task_failed'
    | 'task_cancelled'
    | 'slot_updated'
    | 'config_updated'
  message: string
  /** What the browser said, word for word, if the message does not. Only here, for whoever looks for the cause. */
  detail?: string
}

export interface BridgeCounts {
  appBusy: number
  appTotal: number
  webBusy: number
  webTotal: number
  needsApproval: number
  running: number
  queued: number
  done: number
  failed: number
}

export interface BridgeSnapshot {
  updatedAt: number
  config: BridgeConfig
  counts: BridgeCounts
  tasks: TaskRecord[]
  slots: SlotRecord[]
  doctor: DoctorReport | null
}

export interface ResourceTelemetry {
  sampledAt: number
  memory: {
    available: boolean
    geminiAppMb: number
    geminiAppProcs: number
    egoBrowserMb: number
    egoBrowserProcs: number
    mcpServersMb: number
    mcpServerCount: number
    pollersMb: number
    pollerCount: number
    totalRssMb: number
    systemTotalMb: number
    systemPct: number
  }
  storage: {
    stateDirBytes: number
    tasksCount: number
    tasksBytes: number
    taskFilesDirs: number
    taskFilesBytes: number
    eventsBytes: number
    eventsLimitBytes: number
    projectHandoffDirs: number
    projectHandoffBytes: number
    totalBytes: number
  }
}

export interface SecurityCheckResult {
  allowed: boolean
  code: 'ok' | 'invalid_dir' | 'dir_not_found' | 'blocked_dir'
  canonicalDir: string | null
  reason: string | null
}
