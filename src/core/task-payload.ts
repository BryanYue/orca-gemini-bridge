/**
 * The task replies of `--json` on the command line and of the MCP tools. Scripts and agents read them,
 * so names, order and conditions are public.
 */
import { taskAttention, type TaskAttention } from './attention.ts'
import { loadConfig } from './config.ts'
import { readResultText } from './handoff.ts'
import { t, type BridgeLanguage } from './i18n.ts'
import { buildSnapshot, isActiveStatus, loadSlots } from './store.ts'
import type { SlotRecord, TaskRecord } from './types.ts'

export interface TaskPayloadOptions {
  /**
   * The two replies differ: only MCP has a `message` while a task goes on, only the command line has
   * `approval_required_at`.
   */
  surface: 'cli' | 'mcp'
  /** Send the whole result, not the preview. */
  includeResult: boolean
  stateDir?: string
}

/**
 * What every reply says about the working tree: an App task that has ended has the field, others do not.
 * Gemini.app writes files by itself. null is "not known".
 */
function workspaceReport(task: TaskRecord): { workspace_changed?: boolean | null } {
  if (task.target !== 'app' || isActiveStatus(task.status)) return {}
  return { workspace_changed: task.workspace?.changed ?? null }
}

/**
 * What to say about a round that was stopped in the browser. It has stopped and its slot is free, so nobody has to do
 * anything: this is neither an error nor an `attention`.
 */
export function stoppedNote(task: TaskRecord, language: BridgeLanguage): string | undefined {
  return task.reason === 'stopped_in_browser' ? t(language).stoppedInBrowser(Boolean(task.resultPreview)) : undefined
}

export function buildTaskPayload(
  task: TaskRecord,
  { surface, includeResult, stateDir }: TaskPayloadOptions,
): Record<string, unknown> {
  const config = loadConfig(stateDir)
  const payload: Record<string, unknown> = {
    status: task.status,
    task_id: task.id,
    title: task.title,
    target: task.target,
    mode: task.mode,
    web_mode: task.webMode,
    slot_id: task.slotId,
    project_dir: task.projectDir,
    result_path: task.resultPath,
    model: task.model,
    thinking_level: task.thinkingLevel,
    work_type: task.workType,
    applied_mode_label: task.appliedModeLabel ?? null,
    caller: task.caller ?? null,
    permission_effective: task.permissionEffective,
    permission_clamped: task.permissionClamped,
    overflowed_from_app: task.overflowedFromApp,
    routed_reason: task.routedReason,
  }
  if (task.status === 'running' && surface === 'mcp') {
    payload.message = t(config.language).mcpTaskRunning
  }
  if (task.status === 'cancelled') {
    const message = task.notSent ? t(config.language).nothingSent : stoppedNote(task, config.language)
    if (message) payload.message = message
  }
  if (task.status === 'needs_approval') {
    payload.approval_prompt = task.approvalPrompt
    payload.approval_reason = task.approvalReason
    payload.approval_timeout_min = config.approvalTimeoutMin
    if (surface === 'cli') payload.approval_required_at = task.approvalRequiredAt
    else payload.message = t(config.language).mcpTaskNeedsApproval
  }
  if (task.error) payload.error = task.error
  if (task.reason) payload.reason = task.reason
  const attention = taskAttention(task, config.language, loadSlots(stateDir))
  if (attention) payload.attention = attention
  Object.assign(payload, workspaceReport(task))
  if (includeResult) {
    payload.result = readResultText(task.resultPath)
  } else if (task.resultPreview) {
    payload.result_preview = task.resultPreview
  }
  return payload
}

/**
 * `status` without a task ID. The tasks are the stored records, only the active ones unless `showAll`, with
 * what a single reply works out from them: `attention`, which is never stored and says what `notSent` and `slotHeld`
 * are kept for, and `workspace_changed` in place of the stored `workspace`, whose hash is the bridge's own business.
 */
export function buildTaskListPayload(showAll: boolean, stateDir?: string) {
  const snap = buildSnapshot(stateDir)
  const listed = showAll ? snap.tasks : snap.tasks.filter((task) => isActiveStatus(task.status))
  const tasks = listed.map((task) => {
    const { workspace, notSent, slotHeld, ...record } = task
    const attention: TaskAttention | undefined = taskAttention(task, snap.config.language, snap.slots)
    return { ...record, ...(attention ? { attention } : {}), ...workspaceReport(task) }
  })
  return { counts: snap.counts, tasks, slots: snap.slots.map(publicSlot) }
}

/** A slot as it is stored, without the tab, which is the bridge's own business. */
export function publicSlot({ pageLabel, spaceId, ...slot }: SlotRecord) {
  return slot
}
