/**
 * What a task that needs the user says about itself: what happened, whether it may be sent again, what to do.
 * Worked out from the stored record each time and never stored, so it follows the language setting and also
 * covers the records of earlier versions. The wording is in i18n.ts.
 */
import { t, type BridgeLanguage, type StepsAbout } from './i18n.ts'
import { isBeingStopped } from './store.ts'
import type { SlotRecord, TaskRecord } from './types.ts'

export type AttentionCode =
  | 'approval_needed'
  | 'no_ego_browser'
  | 'needs_login'
  | 'not_sent'
  | 'maybe_sent'
  | 'timed_out'
  | 'tracking_lost'
  | 'stop_unconfirmed'
  | 'no_reply'
  | 'busy'
  | 'rejected'

/** `before_send`: it is certain that Gemini got nothing. `sending`: it is not known. `after_send`: Gemini has it. */
export type AttentionPhase = 'before_send' | 'sending' | 'after_send'

export interface TaskAttention {
  code: AttentionCode
  phase: AttentionPhase
  /** Sending again cannot put the message into Gemini twice. It does not say that sending again will work. */
  retry_safe: boolean
  /** For people, in their language. The wording may change, so nothing may parse it. */
  next_steps: string[]
}

function attention(
  code: AttentionCode,
  phase: AttentionPhase,
  language: BridgeLanguage,
  about: StepsAbout = {},
): TaskAttention {
  const s = t(language)
  const unsent = phase === 'before_send'
  const steps = s.nextSteps[code]({ unsent, ...about })
  return { code, phase, retry_safe: unsent, next_steps: unsent ? [s.nothingSent, ...steps] : steps }
}

/** Undefined for a task that needs nothing: queued, running, done, or cancelled and seen to stop or not even sent. */
export function taskAttention(
  task: TaskRecord,
  language: BridgeLanguage,
  slots: SlotRecord[],
): TaskAttention | undefined {
  if (task.status === 'needs_approval') return attention('approval_needed', 'after_send', language)
  const its = { target: task.target, space: task.taskSpaceName, heldSlot: task.slotId }
  if (task.status === 'cancelled') {
    // Without an error, the process that cancelled it died before it had stopped Gemini.
    const unconfirmed = !task.notSent && (task.error || task.slotHeld)
    return unconfirmed ? attention('stop_unconfirmed', 'after_send', language, its) : undefined
  }
  if (task.status !== 'failed') return undefined

  const heldSlot = task.slotHeld ? task.slotId : null
  // A follow-up keeps the startedAt of the first round, so there it does not tell how far this round got.
  const firstRound = task.followups.length === 0
  const started: AttentionPhase = firstRound && task.startedAt !== null ? 'after_send' : 'sending'
  // `maybeSent` is not looked at: a follow-up does not reset it.
  switch (task.reason) {
    case 'dispatch_failed':
      // The App driver fails like this only before it presses Send. A web task also does when nobody can tell, and
      // did in earlier versions when a dialog opened after the click, so there the record has to say it.
      if (isEgoBrowserMissing(task.error)) return attention('no_ego_browser', 'before_send', language)
      if (task.target === 'app' || task.notSent) {
        return attention('not_sent', 'before_send', language, its)
      }
      break
    case 'needs_login':
      // A record of an earlier version has no `notSent`, but a first round that never started tells as much.
      return attention(
        'needs_login',
        task.notSent || (firstRound && task.startedAt === null) ? 'before_send' : started,
        language,
      )
    case 'timeout':
    case 'approval_timeout': {
      const stopped = isBeingStopped(task, slots) ? null : task.slotHeld === false
      return attention('timed_out', 'after_send', language, { ...its, heldSlot, stopped })
    }
    case 'worker_exited':
      return attention('tracking_lost', started, language, { ...its, heldSlot })
    case 'poller_spawn_failed':
    case 'web_unreachable':
    case 'slot_missing':
      return attention('tracking_lost', 'after_send', language, { ...its, heldSlot })
    case 'no_reply':
      return attention('no_reply', 'after_send', language)
    case 'maybe_sent':
      return attention('maybe_sent', 'sending', language, its)
  }
  // Also for dispatch_exception and for a reason this version does not know.
  return attention('maybe_sent', 'sending', language, { ...its, heldSlot: null })
}

/** The error is stored in the language of its time. */
function isEgoBrowserMissing(error: string | null): boolean {
  return Boolean(error) && [t('zh'), t('en')].some((s) => error!.startsWith(s.egoBrowserNotFound))
}

/** How far a dispatch or follow-up had got when it threw: not called yet, being sent, or sent and waited for. */
export type SendStage = 'before' | 'during' | 'after'

/** What startTask and startFollowup throw before they reach a driver. Any other error may come from later. */
const REFUSALS = new Set([
  'invalid_params',
  'missing_dir',
  'invalid_dir',
  'dir_not_found',
  'blocked_dir',
  'web_disabled',
  'app_unsupported',
  'task_not_found',
  'invalid_state',
  'busy',
  'task_busy',
])

/** For an error of dispatch or follow-up, which comes without a task. `about`: see BridgeError. */
export function errorAttention(
  code: string,
  stage: SendStage,
  language: BridgeLanguage,
  about?: StepsAbout,
): TaskAttention {
  if (stage === 'after' || (stage === 'during' && !REFUSALS.has(code))) {
    return attention('maybe_sent', 'sending', language)
  }
  if (code !== 'busy' && code !== 'task_busy') return attention('rejected', 'before_send', language)
  return attention('busy', 'before_send', language, about)
}

export function formatNextSteps({ next_steps }: TaskAttention, language: BridgeLanguage): string {
  return [t(language).nextStepsLabel, ...next_steps.map((step) => `  - ${step}`)].join('\n')
}
