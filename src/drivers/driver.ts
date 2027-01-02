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
  /** Asked before the window is touched, and again right before Send is pressed. */
  isWanted?: () => boolean
  /**
   * Called instead of sending a round that is not wanted any more, while nobody else can get at the window. `textLeft`
   * is for the user: its text could not be taken out of the input box.
   */
  onUnsent?: (textLeft?: string) => Promise<unknown>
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
  /** `isUnsent` is asked once nobody else has the window: whether the dispatch has said that it did not send. */
  stopTask(slot: SlotRecord, isUnsent?: () => boolean): Promise<StopOutcome>
  focusWindow(convTitle?: string | null, taskId?: string | null): Promise<{ ok: boolean; error?: string }>
  prepareSlot?(slotIndex: number, mountDir: string): Promise<AppPrepareSlotOutput>
}

export interface WebDispatchInput {
  taskId: string
  slot: SlotRecord
  prompt: string
  resultPath: string
  webMode?: WebMode
  model?: GeminiModel | null
  thinkingLevel?: ThinkingLevel | null
  modelMenuKeywords?: string | null
  egoServerName: string
  timeoutSec: number
  /** The file of the stored task. If this round of it has ended by the time it would be sent, it is not. */
  recordPath?: string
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
  /** As in AppDispatchInput. */
  textLeft?: string
  error?: string
  /** What the browser said, word for word. Not for the user. */
  detail?: string
  needsLogin?: boolean
}

/**
 * How Gemini has ended a round: its answer is written, someone has stopped it in the browser, or it says itself that it
 * has failed. Only the first is a whole answer. After the others there may be a part of one, or nothing.
 */
export type WebEnding = 'written' | 'stopped' | 'gave_up'

export interface WebPollOutput {
  reachable: boolean
  /** Absent as long as the round goes on, and as long as nobody can tell. */
  ending?: WebEnding
  responseText?: string | null
  convUrl?: string | null
  needsLogin?: boolean
  error?: string | null
}

/** Whether Gemini was seen to stop. `not_sent`: there is no tab, and no sign that the round was sent. */
export type StopOutcome = boolean | 'not_sent'

export interface WebDriver {
  dispatch(input: WebDispatchInput): Promise<WebDispatchOutput>
  poll(slot: SlotRecord, resultPath: string, egoServerName: string): Promise<WebPollOutput>
  /**
   * Stops the round of `resultPath`. `isUnsent` is for a round that may still be on its way: whether the dispatch has
   * said that it did not send, or the slot is no longer that of the round. It is given a moment for that.
   */
  stopTask(
    slot: SlotRecord,
    egoServerName: string,
    resultPath: string,
    isUnsent?: () => boolean,
  ): Promise<StopOutcome>
}
