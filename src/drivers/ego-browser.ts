import { spawn } from 'node:child_process'
import { t, type BridgeLanguage } from '../core/i18n.ts'
import { resolveEgoBrowserBin } from '../core/paths.ts'
import { reasonText } from '../core/reasons.ts'

export interface EgoCommandResult {
  ok: boolean
  stdout: string
  stderr: string
  /** false: ego-browser could not be started, so no part of the script ran. */
  started?: boolean
}

export interface EgoCommandRunner {
  runScript(script: string, serverName: string, timeoutMs: number): Promise<EgoCommandResult>
}

export class DefaultEgoRunner implements EgoCommandRunner {
  private readonly language: () => BridgeLanguage

  constructor(language: () => BridgeLanguage = () => 'zh') {
    this.language = language
  }

  runScript(script: string, serverName: string, timeoutMs: number): Promise<EgoCommandResult> {
    return new Promise((resolve) => {
      const args: string[] = []
      if (serverName.trim()) {
        args.push(`--ego-server-name=${serverName.trim()}`)
      }
      args.push('nodejs')

      const child = spawn(resolveEgoBrowserBin(), args, {
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdin.on('error', () => {
        // ignore EPIPE if ego-browser exits before stdin finishes draining
      })

      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill('SIGTERM')
        resolve({ ok: false, stdout, stderr: `${stderr}\n${reasonText(this.language()).webTimedOut}` })
      }, timeoutMs)

      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('error', (err: NodeJS.ErrnoException) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        // ENOENT: there is no ego-browser to start, so no script ran and the user needs ego lite.
        const stderr = err.code === 'ENOENT' ? t(this.language()).egoBrowserMissing : err.message
        resolve({ ok: false, stdout, stderr, started: child.pid !== undefined })
      })
      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok: code === 0, stdout, stderr })
      })

      child.stdin.write(script)
      child.stdin.end()
    })
  }
}

export const RESULT_MARKER = '__GEMINI_BRIDGE_JSON__:'

export function parseEgoJsonResult<T>(output: string): T | null {
  const lines = output.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    const idx = line.indexOf(RESULT_MARKER)
    if (idx !== -1) {
      const payload = line.slice(idx + RESULT_MARKER.length).trim()
      try {
        return JSON.parse(payload) as T
      } catch {
        return null
      }
    }
  }
  return null
}

export function parseEgoFromStreams<T>(stdout: string, stderr: string): T | null {
  // ego-browser nodejs emits console.log lines on stderr in some builds.
  return parseEgoJsonResult<T>(stdout) ?? parseEgoJsonResult<T>(stderr)
}

export function buildTaskSpaceAcquireJs(createIfMissing: boolean): string {
  const missingBranch = createIfMissing ? 'await createTaskSpace(NAME)' : 'null'
  return `(!entry
    ? ${missingBranch}
    : entry.ownership === "user"
      ? await claimTaskSpace(NAME)
      : entry.ownership === "agentDelegatedToUser"
        ? await takeOverTaskSpace(NAME)
        : await useTaskSpace(NAME))`
}
