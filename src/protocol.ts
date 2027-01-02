// Shared panel <-> worker contract (zero Node imports so panel.tsx runs safely in Orca UI runtime).
import type { TaskAttention } from './core/attention.ts'
import type { BridgeLanguage } from './core/i18n.ts'
export type { BridgeLanguage }
export type BridgePermission = 'ask' | 'safe_auto' | 'full_access'
export type BridgeModel = 'auto' | 'fast' | 'thinking' | 'pro'
export type BridgeThinkingLevel = 'low' | 'medium' | 'high' | 'xhigh'
export type BridgeWorkType = 'extract' | 'implement' | 'code' | 'review'
export type BridgeWebMode = 'chat' | 'task'
export type BridgeTarget = 'app' | 'web'
export type BridgeTaskStatus =
  | 'queued'
  | 'running'
  | 'needs_approval'
  | 'done'
  | 'failed'
  | 'cancelled'
export type BridgeSlotStatus = 'uninitialized' | 'idle' | 'busy' | 'needs_approval' | 'error'
export type BridgeDoctorStatus = 'ok' | 'warn' | 'fail'

export interface BridgeConfigView {
  language?: BridgeLanguage
  defaultPermission: BridgePermission
  defaultModel: BridgeModel
  defaultThinkingLevel: BridgeThinkingLevel
  modelMenuKeywords: string
  maxAppSlots: number
  maxWebSlots: number
  approvalTimeoutMin: number
  webEnabled: boolean
  webAllowOverflow: boolean
  egoServerName: string
  systemNotifications: boolean
}

export interface BridgeTaskCallerView {
  agent: string | null
  sessionId: string | null
  terminalId: string | null
  paneKey: string | null
  workspaceId: string | null
  title: string | null
  repo: string | null
  cwd: string | null
  jumpKind?: 'terminal' | 'bot_chat' | 'workspace' | null
}

export interface BridgeTaskView {
  id: string
  title: string
  target: BridgeTarget
  webMode: BridgeWebMode | null
  status: BridgeTaskStatus
  projectName: string | null
  projectDir: string | null
  slotId: string | null
  model: BridgeModel | null
  thinkingLevel: BridgeThinkingLevel | null
  workType: BridgeWorkType | null
  appliedModeLabel: string | null
  caller: BridgeTaskCallerView | null
  resultPath: string
  resultBytes: number
  resultPreview: string
  createdAt: number
  updatedAt: number
  startedAt: number | null
  finishedAt: number | null
  approvalRequiredAt: number | null
  approvalPrompt: string | null
  approvalReason: string | null
  error: string | null
  reason: string | null
  /** Only there when the task needs the user. */
  attention?: TaskAttention
  /** What the user should know about it, although there is nothing to do. */
  note?: string
  overflowedFromApp: boolean
  routedReason: string
  /** null: not an App task, not ended, or not known. */
  workspaceChanged: boolean | null
}

export interface BridgeSlotView {
  id: string
  target: BridgeTarget
  index: number
  status: BridgeSlotStatus
  convTitle: string | null
  mountDir: string | null
  taskSpaceName: string | null
  currentTaskId: string | null
  lastError: string | null
}

export interface BridgeDoctorItemView {
  id: string
  label: string
  status: BridgeDoctorStatus
  detail: string
  steps: string[]
}

export interface BridgeDoctorView {
  checkedAt: number
  ok: boolean
  items: BridgeDoctorItemView[]
  connectedFolders: string[]
}

export interface BridgeTelemetryView {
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

export interface BridgePruneOutput {
  dryRun: boolean
  prunedTasks: number
  prunedWebDirs: number
  prunedAppDirs: number
  prunedOrphanWebDirs: number
  keptTasks: number
}

export interface BridgeCountsView {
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

export interface BridgeStateView {
  updatedAt: number
  config: BridgeConfigView
  counts: BridgeCountsView
  tasks: BridgeTaskView[]
  slots: BridgeSlotView[]
  doctor: BridgeDoctorView | null
  telemetry: BridgeTelemetryView | null
}

export interface BridgeReadResultOutput {
  ok: boolean
  exists: boolean
  content: string
  totalChars: number
  totalBytes: number
  offset: number
  nextOffset: number
  hasMore: boolean
  path: string | null
  message?: string
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'bridge.getState': { output: BridgeStateView }
    'bridge.refresh': { output: BridgeStateView }
    'bridge.focusGemini': { input: { taskId?: string } | undefined; output: { ok: boolean; error?: string } }
    'bridge.focusCaller': {
      input: { taskId: string }
      output: {
        ok: boolean
        mode?: 'terminal' | 'bot_chat' | 'workspace'
        message?: string
        error?: string
      }
    }
    'bridge.openResult': {
      input: { taskId: string }
      output: { ok: boolean; mode?: 'editor' | 'finder'; message?: string; error?: string }
    }
    'bridge.copyPath': {
      input: { taskId: string }
      output: { ok: boolean; path?: string; error?: string }
    }
    'bridge.copyInstallCommand': { output: { ok: boolean; command: string } }
    'bridge.pruneHistory': {
      input: { dryRun?: boolean }
      output: { ok: boolean; result: BridgePruneOutput; state: BridgeStateView; error?: string }
    }
    'bridge.cancelTask': { input: { taskId: string }; output: { ok: boolean; state: BridgeStateView; error?: string } }
    'bridge.setPermission': { input: { permission: BridgePermission }; output: { ok: boolean; state: BridgeStateView; error?: string } }
    'bridge.setLanguage': { input: { language: BridgeLanguage }; output: { ok: boolean; state: BridgeStateView; error?: string } }
    'bridge.runDoctor': { output: BridgeStateView }
    'bridge.releaseSlot': { input: { slotId: string }; output: { ok: boolean; state: BridgeStateView; error?: string } }
    'bridge.readResult': {
      input: { taskId: string; offset?: number; maxBytes?: number; full?: boolean; currentTurnOnly?: boolean }
      output: BridgeReadResultOutput
    }
  }
  interface PluginPanelEvents {
    'bridge.stateChanged': BridgeStateView
  }
}
