import { existsSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expandHomePath } from './paths.ts'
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
  options?: { blockedRoots?: readonly string[] },
): SecurityCheckResult {
  const trimmed = rawDir.trim()
  if (!trimmed) {
    return {
      allowed: false,
      code: 'invalid_dir',
      canonicalDir: null,
      reason: '目标目录不能为空',
    }
  }
  if (trimmed.startsWith('-')) {
    return {
      allowed: false,
      code: 'invalid_dir',
      canonicalDir: null,
      reason: '非法目录参数（禁止以 - 开头）',
    }
  }

  const expanded = expandHomePath(trimmed)
  if (!isFullyQualifiedPath(expanded)) {
    return {
      allowed: false,
      code: 'invalid_dir',
      canonicalDir: null,
      reason: `目标目录必须是绝对路径：${rawDir}`,
    }
  }

  if (!existsSync(expanded)) {
    return {
      allowed: false,
      code: 'dir_not_found',
      canonicalDir: null,
      reason: `目标目录不存在：${expanded}`,
    }
  }

  try {
    const stat = statSync(expanded)
    if (!stat.isDirectory()) {
      return {
        allowed: false,
        code: 'invalid_dir',
        canonicalDir: null,
        reason: `目标路径不是目录：${expanded}`,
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
          reason:
            '禁止将 ~/.orca/bots/ 作为 Gemini.app 工作目录（避免在 Bot 目录写入 .gemini-bridge 产物）；请改传具体代码仓/worktree 目录或改用网页版',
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
      reason: `无法解析目标目录：${err instanceof Error ? err.message : String(err)}`,
    }
  }
}
