import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { errorAttention, formatNextSteps, type SendStage, type TaskAttention } from '../core/attention.ts'
import { captureCallerContext } from '../core/caller.ts'
import { isPermissionLevel, loadConfig } from '../core/config.ts'
import { t, type BridgeLanguage } from '../core/i18n.ts'
import { isGeminiModelInput, isWorkType, normalizeModel, type WorkType } from '../core/model-tier.ts'
import { BridgeError, BridgeOrchestrator } from '../core/orchestrator.ts'
import { ensureStateDirs } from '../core/paths.ts'
import { decideRoute } from '../core/router.ts'
import { isFullyQualifiedPath } from '../core/security.ts'
import { bindPollerPidLocked, loadTask, reapDeadLeasesLocked } from '../core/store.ts'
import { buildTaskListPayload, buildTaskPayload } from '../core/task-payload.ts'
import type { PermissionLevel, TargetRequest, TaskMode } from '../core/types.ts'
import { GeminiAppDriver } from '../drivers/gemini-app-driver.ts'
import { GeminiWebDriver } from '../drivers/gemini-web-driver.ts'
import { mcpText, type McpText } from './text.ts'

const THIS_FILE = fileURLToPath(import.meta.url)
const CLI_ENTRY = path.join(path.dirname(THIS_FILE), `gemini-bridge${path.extname(THIS_FILE)}`)

export const PROTOCOL_VERSION = '2024-11-05'
export const SERVER_INFO = { name: 'gemini-bridge', version: '0.2.0' }
export const DEFAULT_WAIT_SECONDS = 45
export const MAX_WAIT_SECONDS = 160

/** One schema for both languages: only the descriptions come from the text. */
export function mcpTools(language: BridgeLanguage) {
  const { dispatch, followup, status, cancel } = mcpText(language)
  return [
    {
      name: 'dispatch',
      description: dispatch.description,
      inputSchema: {
        type: 'object',
        properties: {
          brief: { type: 'string', description: dispatch.brief },
          dir: { type: 'string', description: dispatch.dir },
          target: {
            type: 'string',
            enum: ['auto', 'app', 'web'],
            description: dispatch.target,
            default: 'auto',
          },
          mode: {
            type: 'string',
            enum: ['workspace', 'readonly_text', 'web_task'],
            description: dispatch.mode,
          },
          work_type: {
            type: 'string',
            enum: ['extract', 'implement', 'code', 'review'],
            description: dispatch.work_type,
          },
          model: {
            type: 'string',
            enum: ['auto', 'fast', 'thinking', 'pro', 'helium', 'neon', 'carbon'],
            description: dispatch.model,
          },
          effort: {
            type: 'string',
            enum: ['low', 'medium', 'high', 'xhigh'],
            description: dispatch.effort,
          },
          permission_cap: {
            type: 'string',
            enum: ['ask', 'safe_auto', 'full_access'],
            description: dispatch.permission_cap,
          },
          allow_web_fallback: {
            type: 'boolean',
            description: dispatch.allow_web_fallback,
            default: false,
          },
          timeout_min: { type: 'number', description: dispatch.timeout_min, default: 45 },
          wait_seconds: {
            type: 'number',
            description: dispatch.wait_seconds,
            default: 45,
          },
          background: { type: 'boolean', description: dispatch.background, default: false },
        },
        required: ['brief'],
      },
    },
    {
      name: 'followup',
      description: followup.description,
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: followup.task_id },
          text: { type: 'string', description: followup.text },
          work_type: {
            type: 'string',
            enum: ['extract', 'implement', 'code', 'review'],
            description: followup.work_type,
          },
          model: {
            type: 'string',
            enum: ['auto', 'fast', 'thinking', 'pro', 'helium', 'neon', 'carbon'],
            description: followup.model,
          },
          effort: {
            type: 'string',
            enum: ['low', 'medium', 'high', 'xhigh'],
            description: followup.effort,
          },
          permission_cap: {
            type: 'string',
            enum: ['ask', 'safe_auto', 'full_access'],
            description: followup.permission_cap,
          },
          timeout_min: { type: 'number', description: followup.timeout_min, default: 45 },
          wait_seconds: { type: 'number', description: followup.wait_seconds, default: 45 },
          background: { type: 'boolean', description: followup.background, default: false },
        },
        required: ['task_id', 'text'],
      },
    },
    {
      name: 'status',
      description: status.description,
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: status.task_id },
          all: { type: 'boolean', description: status.all, default: false },
          wait_seconds: {
            type: 'number',
            description: status.wait_seconds(MAX_WAIT_SECONDS),
          },
        },
      },
    },
    {
      name: 'cancel',
      description: cancel.description,
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: cancel.task_id },
        },
        required: ['task_id'],
      },
    },
  ]
}

export interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: { attention: TaskAttention } }
}

export interface McpHandlerOptions {
  orchestrator: BridgeOrchestrator
  stateDir?: string
  spawnPoller?: (taskId: string, timeoutMin: number) => number | null
}

function defaultSpawnPoller(taskId: string, timeoutMin: number): number | null {
  const child = spawn(
    process.execPath,
    [CLI_ENTRY, '_poll', '--task-id', taskId, '--timeout-min', String(timeoutMin)],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: process.env,
    },
  )
  child.unref()
  return child.pid ?? null
}

function requireNonEmptyString(args: Record<string, unknown>, key: string, text: McpText): string {
  const val = args[key]
  if (typeof val !== 'string' || !val.trim()) {
    throw new BridgeError('invalid_params', text.missingString(key))
  }
  return val
}

function optionalDir(args: Record<string, unknown>, text: McpText): string | null {
  const raw = args.dir
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw new BridgeError('invalid_params', text.dirNotString)
  }
  const trimmed = raw.trim()
  if (trimmed.startsWith('-')) {
    throw new BridgeError('invalid_params', text.dashDir)
  }
  if (!isFullyQualifiedPath(trimmed) && !trimmed.startsWith('~/') && trimmed !== '~') {
    throw new BridgeError('invalid_params', text.dirNotAbsolute)
  }
  return trimmed
}

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh'])

function optionalModel(args: Record<string, unknown>, text: McpText): string | null {
  const raw = args.model
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw new BridgeError('invalid_params', text.modelNotString)
  }
  const trimmed = raw.trim().toLowerCase()
  if (trimmed.startsWith('-') || !isGeminiModelInput(trimmed)) {
    throw new BridgeError('invalid_params', text.badModel)
  }
  return normalizeModel(trimmed)
}

function optionalEffort(args: Record<string, unknown>, text: McpText): string | null {
  const raw = args.effort
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw new BridgeError('invalid_params', text.effortNotString)
  }
  const trimmed = raw.trim().toLowerCase()
  if (trimmed.startsWith('-') || !VALID_EFFORTS.has(trimmed)) {
    throw new BridgeError('invalid_params', text.badEffort)
  }
  return trimmed
}

function optionalWorkType(args: Record<string, unknown>, text: McpText): WorkType | null {
  const raw = args.work_type
  if (raw === undefined || raw === null || raw === '') return null
  if (isWorkType(raw)) return raw
  throw new BridgeError('invalid_params', text.badWorkType)
}

function optionalTarget(args: Record<string, unknown>, text: McpText): TargetRequest {
  const raw = args.target
  if (raw === undefined || raw === null || raw === '') return 'auto'
  if (raw === 'auto' || raw === 'app' || raw === 'web') return raw
  throw new BridgeError('invalid_params', text.badTarget)
}

function optionalMode(args: Record<string, unknown>, text: McpText): TaskMode | undefined {
  const raw = args.mode
  if (raw === undefined || raw === null || raw === '') return undefined
  if (raw === 'workspace' || raw === 'readonly_text' || raw === 'web_task') return raw
  throw new BridgeError('invalid_params', text.badMode)
}

function optionalPermissionCap(args: Record<string, unknown>, text: McpText): PermissionLevel | null {
  const raw = args.permission_cap
  if (raw === undefined || raw === null || raw === '') return null
  if (isPermissionLevel(raw)) return raw
  throw new BridgeError('invalid_params', text.badPermissionCap)
}

function optionalAllowWebFallback(args: Record<string, unknown>, text: McpText): boolean {
  const raw = args.allow_web_fallback
  if (raw === undefined || raw === null) return false
  if (typeof raw === 'boolean') return raw
  throw new BridgeError('invalid_params', text.badAllowWebFallback)
}

function resolveWaitSeconds(args: Record<string, unknown>, text: McpText): number {
  const raw = args.wait_seconds
  if (raw === undefined || raw === null || raw === '') return DEFAULT_WAIT_SECONDS
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    throw new BridgeError('invalid_params', text.badWaitSeconds)
  }
  return Math.min(MAX_WAIT_SECONDS, Math.max(0.1, n))
}

function resolveTimeoutMin(args: Record<string, unknown>, text: McpText): number {
  const raw = args.timeout_min
  if (raw === undefined || raw === null || raw === '') return 45
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    throw new BridgeError('invalid_params', text.badTimeoutMin)
  }
  return Math.min(240, Math.max(1, n))
}

export function createMcpHandler(options: McpHandlerOptions) {
  const { orchestrator, stateDir } = options
  const spawnPoller = options.spawnPoller ?? defaultSpawnPoller

  async function handleToolCall(name: string, args: Record<string, unknown>, reached: (stage: SendStage) => void) {
    const text = mcpText(loadConfig(stateDir).language)
    if (name === 'dispatch') {
      const briefText = requireNonEmptyString(args, 'brief', text)
      const dir = optionalDir(args, text)
      const target = optionalTarget(args, text)
      const mode = optionalMode(args, text)
      const workType = optionalWorkType(args, text)
      const model = optionalModel(args, text)
      const effort = optionalEffort(args, text)
      const permissionCap = optionalPermissionCap(args, text)
      const allowWebFallback = optionalAllowWebFallback(args, text)
      const timeoutMin = resolveTimeoutMin(args, text)
      const waitSeconds = resolveWaitSeconds(args, text)
      const background = Boolean(args.background ?? false)

      // Refused here as well as in startTask: capturing the caller below runs `orca agent show`.
      const route = decideRoute(
        { target, projectDir: dir, mode, workType, allowWebFallback },
        loadConfig(stateDir),
      )
      if (!route.ok && route.code === 'app_unsupported') throw new BridgeError(route.code, route.reason)

      reached('during')
      let started = await orchestrator.startTask({
        briefText,
        projectDir: dir,
        target,
        mode,
        workType,
        model,
        effort,
        permissionCap,
        allowWebFallback,
        timeoutMin,
        caller: captureCallerContext(),
      })
      reached('after')

      if (started.status === 'running') {
        let pollerPid: number | null = null
        try {
          pollerPid = spawnPoller(started.id, timeoutMin)
        } catch {
          pollerPid = null
        }
        const bound = await bindPollerPidLocked(started.id, started.slotId, pollerPid, stateDir)
        if (bound.task) started = bound.task
      }

      const settled =
        background || started.status !== 'running'
          ? started
          : await orchestrator.waitForTask(started.id, waitSeconds)

      const payload = buildTaskPayload(settled, { surface: 'mcp', includeResult: settled.status === 'done', stateDir })
      return {
        isError: settled.status === 'failed',
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      }
    }

    if (name === 'followup') {
      const taskId = requireNonEmptyString(args, 'task_id', text)
      if (taskId.startsWith('-')) {
        throw new BridgeError('invalid_params', text.badTaskId)
      }
      const question = requireNonEmptyString(args, 'text', text)
      const workType = optionalWorkType(args, text)
      const model = optionalModel(args, text)
      const effort = optionalEffort(args, text)
      const permissionCap = optionalPermissionCap(args, text)
      const timeoutMin = resolveTimeoutMin(args, text)
      const waitSeconds = resolveWaitSeconds(args, text)
      const background = Boolean(args.background ?? false)

      reached('during')
      let started = await orchestrator.startFollowup({
        taskId,
        text: question,
        workType,
        model,
        effort,
        permissionCap,
        timeoutMin,
      })
      reached('after')

      if (started.status === 'running') {
        let pollerPid: number | null = null
        try {
          pollerPid = spawnPoller(started.id, timeoutMin)
        } catch {
          pollerPid = null
        }
        const bound = await bindPollerPidLocked(started.id, started.slotId, pollerPid, stateDir)
        if (bound.task) started = bound.task
      }

      const settled =
        background || started.status !== 'running'
          ? started
          : await orchestrator.waitForTask(started.id, waitSeconds)

      const payload = buildTaskPayload(settled, { surface: 'mcp', includeResult: settled.status === 'done', stateDir })
      return {
        isError: settled.status === 'failed',
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      }
    }

    if (name === 'status') {
      const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : ''
      // Unlike dispatch and followup, status waits only when asked to.
      const raw = args.wait_seconds
      const waitSeconds = raw === undefined || raw === null || raw === '' ? null : resolveWaitSeconds(args, text)
      if (waitSeconds !== null && !taskId) {
        throw new BridgeError('invalid_params', t(loadConfig(stateDir).language).statusWaitNeedsTaskId)
      }
      await reapDeadLeasesLocked(stateDir)
      if (taskId) {
        let task = loadTask(taskId, stateDir)
        if (!task) {
          return {
            isError: true,
            content: [{ type: 'text', text: t(loadConfig(stateDir).language).workerTaskNotFound(taskId) }],
          }
        }
        if (waitSeconds !== null) {
          try {
            task = await orchestrator.waitForRound(taskId, waitSeconds)
          } catch (err) {
            // Answered here, without the general failure prefix: clients match on this `[new_round]`.
            if (!(err instanceof BridgeError && err.code === 'new_round')) throw err
            return { isError: true, content: [{ type: 'text', text: `[${err.code}] ${err.message}` }] }
          }
        }
        const payload = buildTaskPayload(task, { surface: 'mcp', includeResult: true, stateDir })
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }
      }
      const list = buildTaskListPayload(Boolean(args.all ?? false), stateDir)
      return { content: [{ type: 'text', text: JSON.stringify(list, null, 2) }] }
    }

    if (name === 'cancel') {
      const taskId = requireNonEmptyString(args, 'task_id', text)
      const task = await orchestrator.cancel(taskId)
      // Unlike the command line, MCP sends the whole result when the task had already finished.
      const payload = buildTaskPayload(task, { surface: 'mcp', includeResult: task.status === 'done', stateDir })
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }
    }

    throw new BridgeError('unknown_tool', `Unknown tool: ${name}`)
  }

  return async function handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const method = req.method
    const id = req.id === undefined ? null : req.id

    if (method === 'notifications/initialized' || req.id === undefined || req.id === null) {
      return null
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      }
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: mcpTools(loadConfig(stateDir).language) } }
    }

    if (method === 'tools/call') {
      const params = req.params ?? {}
      const toolName = typeof params.name === 'string' ? params.name : ''
      const rawArgs = params.arguments
      if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: arguments must be an object' },
        }
      }
      // Only these two send. How far they got decides what their errors may say about it.
      let stage: SendStage | null = toolName === 'dispatch' || toolName === 'followup' ? 'before' : null
      try {
        const result = await handleToolCall(toolName, (rawArgs as Record<string, unknown>) ?? {}, (at) => (stage = at))
        return { jsonrpc: '2.0', id, result }
      } catch (err) {
        if (err instanceof BridgeError && err.code === 'unknown_tool') {
          return { jsonrpc: '2.0', id, error: { code: -32601, message: err.message } }
        }
        const { language } = loadConfig(stateDir)
        const code = err instanceof BridgeError ? err.code : 'internal_error'
        const heldSlot = err instanceof BridgeError ? err.details.heldSlot : undefined
        const attention = stage ? errorAttention(code, stage, language, heldSlot) : undefined
        if (code === 'invalid_params') {
          const message = (err as BridgeError).message
          return { jsonrpc: '2.0', id, error: { code: -32602, message, ...(attention ? { data: { attention } } : {}) } }
        }
        const nextSteps = attention ? `\n${formatNextSteps(attention, language)}` : ''
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  mcpText(language).failed(
                    err instanceof BridgeError ? err.code : null,
                    err instanceof Error ? err.message : String(err),
                  ) + nextSteps,
              },
            ],
          },
        }
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    }
  }
}

export function startStdioServer(): void {
  ensureStateDirs()
  const language = () => loadConfig().language
  const orchestrator = new BridgeOrchestrator({
    appDriver: new GeminiAppDriver({ language }),
    webDriver: new GeminiWebDriver({ language }),
  })
  const handle = createMcpHandler({ orchestrator })

  const emit = (payload: JsonRpcResponse) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let req: JsonRpcRequest
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest
    } catch (err) {
      emit({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${err instanceof Error ? err.message : String(err)}` },
      })
      return
    }
    void handle(req)
      .then((resp) => {
        if (resp) emit(resp)
      })
      .catch((err) => {
        if (req.id !== undefined && req.id !== null) {
          emit({
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32603, message: `Internal error: ${err instanceof Error ? err.message : String(err)}` },
          })
        }
      })
  })
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(THIS_FILE)
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(THIS_FILE)
  }
}

if (isDirectExecution()) {
  startStdioServer()
}
