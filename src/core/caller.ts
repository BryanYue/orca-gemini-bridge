import { execFileSync } from 'node:child_process'
import { resolveOrcaBin } from './paths.ts'
import type { TaskCallerInfo } from './types.ts'

export interface CaptureCallerOptions {
  env?: NodeJS.ProcessEnv
  cwd?: string
  lookupSession?: (sessionId: string) => Partial<TaskCallerInfo> | null
}

function inferAgentFromEnv(env: NodeJS.ProcessEnv): string {
  const direct = env.ORCA_ACP_DIRECT_MCP_AGENT?.trim()
  if (direct) return direct
  if (env.CLAUDECODE?.trim() || env.CLAUDE_CODE_ENTRYPOINT?.trim()) return 'claude'
  if (env.CODEX_THREAD_ID?.trim() || env.CODEX_SANDBOX?.trim()) return 'codex'
  if (env.ANTIGRAVITY_AGENT?.trim() || env.GEMINI_CLI?.trim()) return 'antigravity'
  return 'cli'
}

function defaultLookupSession(sessionId: string, env: NodeJS.ProcessEnv): Partial<TaskCallerInfo> | null {
  const orcaBin = resolveOrcaBin(env)
  try {
    const out = execFileSync(orcaBin, ['agent', 'show', sessionId, '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    })
    const parsed = JSON.parse(out) as {
      ok?: boolean
      result?: {
        places?: Array<{
          agent?: string | null
          title?: string | null
          worktreeId?: string | null
          repo?: string | null
          workspace?: string | null
          paneKey?: string | null
          terminalHandle?: string | null
          terminalId?: string | null
        }>
      }
    }
    if (!parsed?.ok) return null
    const place = parsed.result?.places?.[0]
    if (!place) return null
    return {
      agent: place.agent ?? null,
      title: place.title ?? null,
      workspaceId: place.worktreeId ?? null,
      repo: place.repo || place.workspace || null,
      paneKey: place.paneKey ?? null,
      terminalId: place.terminalHandle || place.terminalId || null,
    }
  } catch {
    return null
  }
}

function nonEmpty(value: string | undefined | null): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed.length > 0 ? trimmed : null
}

export function captureCallerContext(options?: CaptureCallerOptions): TaskCallerInfo {
  const env = options?.env ?? process.env
  const sessionId = nonEmpty(env.ORCA_AGENT_SESSION_ID)
  const base: TaskCallerInfo = {
    agent: inferAgentFromEnv(env),
    sessionId,
    terminalId: nonEmpty(env.ORCA_TERMINAL_HANDLE),
    paneKey: nonEmpty(env.ORCA_PANE_KEY),
    workspaceId: nonEmpty(env.ORCA_WORKTREE_ID),
    title: null,
    repo: null,
    cwd: nonEmpty(options?.cwd ?? process.cwd()),
  }

  if (sessionId && env.GEMINI_BRIDGE_SKIP_CALLER_LOOKUP !== '1') {
    const lookup = options?.lookupSession ?? ((id: string) => defaultLookupSession(id, env))
    const enriched = lookup(sessionId)
    if (enriched) {
      return {
        agent: nonEmpty(enriched.agent) ?? base.agent,
        sessionId: base.sessionId,
        terminalId: nonEmpty(enriched.terminalId) ?? base.terminalId,
        paneKey: nonEmpty(enriched.paneKey) ?? base.paneKey,
        workspaceId: nonEmpty(enriched.workspaceId) ?? base.workspaceId,
        title: nonEmpty(enriched.title) ?? base.title,
        repo: nonEmpty(enriched.repo) ?? base.repo,
        cwd: base.cwd,
      }
    }
  }

  return base
}
