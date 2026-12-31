import { chmodSync, existsSync, mkdirSync } from 'node:fs'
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
    throw new Error(`Invalid ID: ${raw}`)
  }
  return cleaned
}

export function findBinaryInPath(
  binName: string,
  extraCandidates: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const cand of extraCandidates) {
    if (cand && existsSync(cand)) return cand
  }
  const exts =
    process.platform === 'win32'
      ? ['', '.cmd', '.exe', '.bat']
      : ['']
  const pathEnv = env.PATH || ''
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    for (const ext of exts) {
      const candidate = path.join(trimmed, `${binName}${ext}`)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

export function resolveOrcaBin(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) return fromEnv
  const macBundled = '/Applications/Orca.app/Contents/Resources/bin/orca'
  const extra = process.platform === 'darwin' ? [macBundled] : []
  return findBinaryInPath('orca', extra, env) ?? 'orca'
}

export function resolveEgoBrowserBin(env: NodeJS.ProcessEnv = process.env): string {
  const home = os.homedir()
  const extra = [
    path.join(home, '.local', 'bin', 'ego-browser'),
    '/opt/homebrew/bin/ego-browser',
    '/usr/local/bin/ego-browser',
  ]
  return findBinaryInPath('ego-browser', extra, env) ?? 'ego-browser'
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
