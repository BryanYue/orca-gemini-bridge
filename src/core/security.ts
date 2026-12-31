import { existsSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BridgeLanguage } from './i18n.ts'
import { expandHomePath } from './paths.ts'
import { reasonText } from './reasons.ts'
import type { SecurityCheckResult } from './types.ts'

function normalizePathNoTrailingSlash(p: string): string {
  if (p === '/') return p
  return p.replace(/\/+$/, '')
}

/** Node's win32 rules also call `\p` absolute, although its drive depends on the current directory. */
export function isFullyQualifiedPath(p: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return path.posix.isAbsolute(p)
  return path.win32.isAbsolute(p) && path.win32.parse(p).root.length > 1
}

export function isSameOrInside(
  dir: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return dir === root || dir.startsWith(`${root}/`)
  // relative() ignores case and resolves `..`; another drive or share comes back absolute.
  const rel = path.win32.relative(root, dir)
  return rel !== '..' && !rel.startsWith('..\\') && !path.win32.isAbsolute(rel)
}

function normalizeBlockedRoot(root: string): string {
  const expanded = path.resolve(expandHomePath(root))
  try {
    if (existsSync(expanded)) {
      return normalizePathNoTrailingSlash(realpathSync.native(expanded))
    }
  } catch {
    // Fall back to lexical resolution when the root cannot be realpath'd.
  }
  return normalizePathNoTrailingSlash(expanded)
}

export function checkDirectoryAllowed(
  rawDir: string,
  options?: { blockedRoots?: readonly string[]; language?: BridgeLanguage },
): SecurityCheckResult {
  const text = reasonText(options?.language ?? 'zh')
  const trimmed = rawDir.trim()
  if (!trimmed) {
    return {
      allowed: false,
      code: 'invalid_dir',
      canonicalDir: null,
      reason: text.dirEmpty,
    }
  }
  if (trimmed.startsWith('-')) {
    return {
      allowed: false,
      code: 'invalid_dir',
      canonicalDir: null,
      reason: text.dirStartsWithDash,
    }
  }

  const expanded = expandHomePath(trimmed)
  if (!isFullyQualifiedPath(expanded)) {
    return {
      allowed: false,
      code: 'invalid_dir',
      canonicalDir: null,
      reason: text.dirNotAbsolute(rawDir),
    }
  }

  if (!existsSync(expanded)) {
    return {
      allowed: false,
      code: 'dir_not_found',
      canonicalDir: null,
      reason: text.dirNotFound(expanded),
    }
  }

  try {
    const stat = statSync(expanded)
    if (!stat.isDirectory()) {
      return {
        allowed: false,
        code: 'invalid_dir',
        canonicalDir: null,
        reason: text.dirNotAFolder(expanded),
      }
    }
    const canonicalDir = normalizePathNoTrailingSlash(realpathSync.native(expanded))
    const blockedRoots = options?.blockedRoots ?? [path.join(os.homedir(), '.orca', 'bots')]
    for (const root of blockedRoots) {
      const blocked = normalizeBlockedRoot(root)
      if (isSameOrInside(canonicalDir, blocked)) {
        return {
          allowed: false,
          code: 'blocked_dir',
          canonicalDir: null,
          reason: text.dirBlocked,
        }
      }
    }
    return {
      allowed: true,
      code: 'ok',
      canonicalDir,
      reason: null,
    }
  } catch (err) {
    return {
      allowed: false,
      code: 'dir_not_found',
      canonicalDir: null,
      reason: text.dirUnresolved(err instanceof Error ? err.message : String(err)),
    }
  }
}
