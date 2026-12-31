/**
 * The task replies of `--json` on the command line and of the MCP tools. Scripts and agents read them,
 * so names, order and conditions are public.
 */
import { taskAttention, type TaskAttention } from './attention.ts'
import { loadConfig } from './config.ts'
import { readResultText } from './handoff.ts'
import { buildSnapshot, isActiveStatus } from './store.ts'
import type { TaskRecord } from './types.ts'

export interface TaskPayloadOptions {
  /** The two replies differ: only MCP has a `message`, only the command line has `approval_required_at`. */
  surface: 'cli' | 'mcp'
  /** Send the whole result, not the preview. */
  includeResult: boolean
  stateDir?: string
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
    payload.message = '任务正在后台执行，请勿重派；稍后调用 status(task_id=...) 获取结果。'
  }
  if (task.status === 'needs_approval') {
    payload.approval_prompt = task.approvalPrompt
    payload.approval_reason = task.approvalReason
    payload.approval_timeout_min = config.approvalTimeoutMin
    if (surface === 'cli') payload.approval_required_at = task.approvalRequiredAt
    else payload.message = '任务在 Gemini.app 中等待人工审批，请在 Orca 侧边栏点击「切去 Gemini 审批」处理。'
  }
  if (task.error) payload.error = task.error
  if (task.reason) payload.reason = task.reason
  const attention = taskAttention(task, config.language)
  if (attention) payload.attention = attention
  if (includeResult) {
    payload.result = readResultText(task.resultPath)
  } else if (task.resultPreview) {
    payload.result_preview = task.resultPreview
  }
  return payload
}

/**
 * `status` without a task ID. The tasks are the stored records, only the active ones unless `showAll`, or
 * copies where there is an `attention` to add: what is stored never has one.
 */
export function buildTaskListPayload(showAll: boolean, stateDir?: string) {
  const snap = buildSnapshot(stateDir)
  const listed = showAll ? snap.tasks : snap.tasks.filter((task) => isActiveStatus(task.status))
  const tasks = listed.map((task): TaskRecord & { attention?: TaskAttention } => {
    const attention = taskAttention(task, snap.config.language)
    return attention ? { ...task, attention } : task
  })
  return { counts: snap.counts, tasks, slots: snap.slots }
}
