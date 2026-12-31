import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export interface GitExcludeResult {
  updated: boolean
  excludePath: string | null
  reason: 'added' | 'already_present' | 'not_git_repo' | 'error'
  error?: string
}

export function ensureGitExclude(
  targetDir: string,
  entry = '.gemini-bridge/',
): GitExcludeResult {
  let commonDirRaw = ''
  try {
    commonDirRaw = execFileSync('git', ['-C', targetDir, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim()
  } catch (err) {
    const e = err as { stderr?: string | Buffer; message?: string }
    const stderr = String(e.stderr ?? e.message ?? '')
    if (/not a git repository/i.test(stderr)) {
      return { updated: false, excludePath: null, reason: 'not_git_repo' }
    }
    return {
      updated: false,
      excludePath: null,
      reason: 'error',
      error: stderr.trim() || 'git rev-parse failed',
    }
  }

  if (!commonDirRaw) {
    return { updated: false, excludePath: null, reason: 'not_git_repo' }
  }

  const commonDir = path.isAbsolute(commonDirRaw)
    ? commonDirRaw
    : path.resolve(targetDir, commonDirRaw)
  const infoDir = path.join(commonDir, 'info')
  const excludePath = path.join(infoDir, 'exclude')

  try {
    mkdirSync(infoDir, { recursive: true })
    const normalizedEntry = entry.trim()
    const altEntry = normalizedEntry.endsWith('/')
      ? normalizedEntry.slice(0, -1)
      : `${normalizedEntry}/`

    if (!existsSync(excludePath)) {
      writeFileSync(excludePath, `${normalizedEntry}\n`, { encoding: 'utf8' })
      return { updated: true, excludePath, reason: 'added' }
    }

    const existing = readFileSync(excludePath, 'utf8')
    const lines = existing.split(/\r?\n/).map((line) => line.trim())
    if (lines.includes(normalizedEntry) || lines.includes(altEntry)) {
      return { updated: false, excludePath, reason: 'already_present' }
    }

    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : ''
    appendFileSync(excludePath, `${prefix}${normalizedEntry}\n`, { encoding: 'utf8' })
    return { updated: true, excludePath, reason: 'added' }
  } catch (err) {
    return {
      updated: false,
      excludePath,
      reason: 'error',
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
