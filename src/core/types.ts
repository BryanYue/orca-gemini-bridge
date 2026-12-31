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
  workerPid: number | null
  followups: TaskFollowupRecord[]
  resultPreview: string
  overflowedFromApp: boolean
  routedReason: string
}

export interface SlotRecord {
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

export interface DoctorReport {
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
