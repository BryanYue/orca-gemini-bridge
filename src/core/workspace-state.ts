/**
 * What a Git working tree looked like at one moment, as a hash, so that an App task can say afterwards
 * whether it changed. Gemini.app reads and writes files by itself, the bridge can only look.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { promisify } from 'node:util'

export const WORKSPACE_STATE_TIMEOUT_MS = 10_000

export interface WorkspaceState {
  hash: string
  /** A directory is listed (submodule, nested repository), whose files are not compared. */
  opaque: boolean
}

const run = promisify(execFile)

function statIfPresent(file: Buffer) {
  try {
    return lstatSync(file, { bigint: true })
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw err
  }
}

/**
 * HEAD, what `git status` lists, and the size and mtime of every listed file, for the whole working tree
 * `dir` is in. Only reads. null when there is no such tree or it cannot be read in time.
 */
export async function readWorkspaceState(
  dir: string,
  timeoutMs = WORKSPACE_STATE_TIMEOUT_MS,
): Promise<WorkspaceState | null> {
  const deadline = performance.now() + timeoutMs
  // Set inside Git hooks, these would answer for another repository than the one `dir` is in.
  const env = { ...process.env }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  const git = async (cwd: string, encoding: 'utf8' | 'latin1', args: string[]): Promise<string> => {
    // Without --no-optional-locks `git status` rewrites .git/index. With core.fsmonitor set it runs that
    // program or starts a daemon; -c also reaches the git it starts in submodules.
    const readOnly = ['--no-optional-locks', '-c', 'core.fsmonitor=false']
    const { stdout } = await run('git', [...readOnly, '-C', cwd, ...args], {
      env,
      encoding,
      timeout: Math.max(1, Math.ceil(deadline - performance.now())),
      maxBuffer: 64 * 1024 * 1024,
    })
    return stdout
  }

  try {
    const root = (await git(dir, 'utf8', ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '')
    const head = await git(root, 'utf8', ['rev-parse', '--verify', '-q', 'HEAD']).catch((err) => {
      // Exiting 1 without a word is how a repository without a commit answers.
      if (err.code === 1) return ''
      throw err
    })
    // latin1 keeps every byte of a file name, whatever its encoding.
    const listed = (
      await git(root, 'latin1', ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    ).split('\0')

    const hash = createHash('sha256').update(head)
    let opaque = false
    for (let i = 0; i < listed.length; i++) {
      const entry = listed[i]
      if (!entry) continue
      // A rename or copy is followed by the name it came from.
      const from = /[RC]/.test(entry.slice(0, 2)) ? listed[++i] : ''
      const file = entry.slice(3)
      // Written by the bridge itself.
      if (file.split('/').includes('.gemini-bridge')) continue
      if (performance.now() > deadline) return null
      const stat = statIfPresent(Buffer.concat([Buffer.from(`${root}/`), Buffer.from(file, 'latin1')]))
      if (stat?.isDirectory()) opaque = true
      hash.update(`${entry}\0${from}\0${stat ? `${stat.size} ${stat.mtimeNs}` : '-'}\0`)
    }
    return { hash: hash.digest('hex'), opaque }
  } catch {
    return null
  }
}

/** Whether the tree changed since `before` was read. null is unknown, which is not the same as unchanged. */
export function workspaceChanged(before: string | undefined, after: WorkspaceState | null): boolean | null {
  if (!before || !after) return null
  if (before !== after.hash) return true
  return after.opaque ? null : false
}
