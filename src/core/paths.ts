import { chmodSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function getStateDir(override?: string): string {
  const raw = override?.trim() || process.env.GEMINI_BRIDGE_STATE_DIR?.trim()
  if (raw) {
    return path.resolve(expandHomePath(raw))
  }
  return path.join(os.homedir(), '.local', 'state', 'gemini-bridge')
}

export function expandHomePath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

export function getConfigPath(stateDir?: string): string {
  return path.join(getStateDir(stateDir), 'config.json')
}

export function getSlotsPath(stateDir?: string): string {
  return path.join(getStateDir(stateDir), 'slots.json')
}

export function getTasksDir(stateDir?: string): string {
  return path.join(getStateDir(stateDir), 'tasks')
}

export function getTaskPath(taskId: string, stateDir?: string): string {
  const safeId = sanitizeId(taskId)
  return path.join(getTasksDir(stateDir), `${safeId}.json`)
}

export function getTaskFilesRoot(stateDir?: string): string {
  return path.join(getStateDir(stateDir), 'task-files')
}

export function getLocksDir(stateDir?: string): string {
  return path.join(getStateDir(stateDir), 'locks')
}

export function getLogsDir(stateDir?: string): string {
  return path.join(getStateDir(stateDir), 'logs')
}

export function getEventsPath(stateDir?: string): string {
  return path.join(getStateDir(stateDir), 'events.jsonl')
}

export function getDoctorCachePath(stateDir?: string): string {
  return path.join(getStateDir(stateDir), 'doctor.json')
}

export function sanitizeId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '_')
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('..')) {
    throw new Error(`非法 ID: ${raw}`)
  }
  return cleaned
}

export function ensureStateDirs(stateDir?: string): string {
  const root = getStateDir(stateDir)
  const dirs = [
    root,
    getTasksDir(root),
    getTaskFilesRoot(root),
    getLocksDir(root),
    getLogsDir(root),
  ]
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
      chmodSync(dir, 0o700)
    } catch {
      // Best-effort on filesystems that restrict chmod
    }
  }
  return root
}
