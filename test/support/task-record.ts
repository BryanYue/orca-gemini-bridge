import path from 'node:path'
import type { TargetKind, TaskRecord, TaskStatus } from '../../src/core/types.ts'

/** A stored task with nothing but what `over` says about it. */
export function storedTask(
  stateDir: string,
  target: TargetKind,
  status: TaskStatus,
  over: Partial<TaskRecord> = {},
): TaskRecord {
  const id = over.id ?? `t-${target}-${status}`
  return {
    id, title: id, target, mode: target === 'app' ? 'workspace' : 'readonly_text',
    webMode: target === 'app' ? null : 'chat', status, projectDir: null, mountDir: null,
    slotId: `${target}-1`, convId: null, convTitle: null, taskSpaceName: null,
    briefPath: path.join(stateDir, 'brief.md'), resultPath: path.join(stateDir, `${id}.md`),
    model: null, thinkingLevel: null, workType: null, caller: null,
    permissionRequested: null, permissionEffective: 'ask', permissionClamped: false,
    createdAt: 1, updatedAt: 1, startedAt: 1, finishedAt: null,
    approvalRequiredAt: null, approvalPrompt: null, approvalReason: null,
    error: null, reason: null, maybeSent: false, workerPid: process.pid,
    followups: [], resultPreview: '', overflowedFromApp: false, routedReason: 'test',
    ...over,
  }
}
