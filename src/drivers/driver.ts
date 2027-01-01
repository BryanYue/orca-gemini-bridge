import type { GeminiModel, ThinkingLevel, WebMode } from '../core/model-tier.ts'
import type { PermissionLevel, SlotRecord, WebTab } from '../core/types.ts'

export interface AppDispatchInput {
  taskId: string
  slot: SlotRecord
  prompt: string
  mountDir: string | null
  model: string | null
  isFollowup: boolean
  permission: PermissionLevel
}

export interface AppDispatchOutput {
  ok: boolean
  convId?: string | null
  convTitle?: string | null
  maybeSent?: boolean
  error?: string
}

export interface AppPollOutput {
  reachable: boolean
  busy: boolean
  needsApproval: boolean
  convTitle?: string | null
  approvalPrompt?: string | null
  approvalReason?: string | null
  autoAllowedAction?: string | null
  error?: string | null
}

export interface AppPrepareSlotOutput {
  ok: boolean
  convTitle?: string | null
  convId?: string | null
  error?: string
}

export interface AppDriver {
  dispatch(input: AppDispatchInput): Promise<AppDispatchOutput>
  /** `lookInside` opens the conversation even if the sidebar would do, for when a guess is not good enough. */
  poll(
    slot: SlotRecord,
    permission: PermissionLevel,
    projectDir?: string | null,
    lookInside?: boolean,
  ): Promise<AppPollOutput>
  stopTask(slot: SlotRecord): Promise<boolean>
  focusWindow(convTitle?: string | null, taskId?: string | null): Promise<{ ok: boolean; error?: string }>
  prepareSlot?(slotIndex: number, mountDir: string): Promise<AppPrepareSlotOutput>
}

export interface WebDispatchInput {
  taskId: string
  slot: SlotRecord
  prompt: string
  resultPath: string
  isFollowup: boolean
  webMode?: WebMode
  model?: GeminiModel | null
  thinkingLevel?: ThinkingLevel | null
  modelMenuKeywords?: string | null
  egoServerName: string
  timeoutSec: number
}

/** With the tab that was used, as soon as there was one. */
export interface WebDispatchOutput extends WebTab {
  ok: boolean
  taskSpaceName?: string
  convUrl?: string | null
  appliedModeLabel?: string | null
  responseText?: string | null
  done?: boolean
  maybeSent?: boolean
  /** It is certain that nothing was pressed. A failure with neither this nor `maybeSent` is one nobody can tell. */
  notSent?: boolean
  error?: string
  needsLogin?: boolean
}

export interface WebPollOutput {
  reachable: boolean
  busy: boolean
  done: boolean
  responseText?: string | null
  convUrl?: string | null
  needsLogin?: boolean
  error?: string | null
}

/** Whether Gemini was seen to stop. `not_sent`: it is not at work, and there is no sign that the round was sent. */
export type StopOutcome = boolean | 'not_sent'

export interface WebDriver {
  dispatch(input: WebDispatchInput): Promise<WebDispatchOutput>
  poll(slot: SlotRecord, resultPath: string, egoServerName: string): Promise<WebPollOutput>
  /** Stops the round of `resultPath`. */
  stopTask(slot: SlotRecord, egoServerName: string, resultPath: string): Promise<StopOutcome>
}
