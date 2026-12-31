import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { errorAttention, formatNextSteps, type SendStage, type TaskAttention } from '../core/attention.ts'
import { captureCallerContext } from '../core/caller.ts'
import { isPermissionLevel, loadConfig } from '../core/config.ts'
import { t } from '../core/i18n.ts'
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

const THIS_FILE = fileURLToPath(import.meta.url)
const CLI_ENTRY = path.join(path.dirname(THIS_FILE), `gemini-bridge${path.extname(THIS_FILE)}`)

export const PROTOCOL_VERSION = '2024-11-05'
export const SERVER_INFO = { name: 'gemini-bridge', version: '0.2.0' }
export const DEFAULT_WAIT_SECONDS = 45
export const MAX_WAIT_SECONDS = 160

export const MCP_TOOLS = [
  {
    name: 'dispatch',
    description:
      '按三档分诊向后台 Gemini 网页版（对话/云端任务）或 Gemini.app（本地任务模式）派发子任务：1) 跨多文件重构/高 effort 排障/宿主机密钥或联网命令/15 秒小改动留给主力 Agent；2) 贴片段即可完成的评审/调研/报错初筛/算法推导/大纲起草优先传 target="web"（零本地风险、无审批）；未显式指定 mode 时，网页版 work_type="code"|"review" 默认走「任务」模式（web_task）以避免纯对话拒答，显式传 mode="readonly_text" 仍走普通对话；3) 必须读多文件或落盘改代码跑测试且范围明确的小任务传 target="app" 与已关联的 dir（完成后主力须审 git diff 复验）。支持 work_type 复用档位映射（extract=Fast+中，implement=Fast+高，code=Pro+极高，review=Pro+极高；兼容 legacy 别名 helium/carbon/neon；网页版 xhigh 映射最高档高）。默认短等 45s，未完平滑返回 running 与 task_id，待审批立即返回 needs_approval。',
    inputSchema: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: '任务书正文内容' },
        dir: { type: 'string', description: '可选：目标项目绝对路径（读写任务必填；不传则自动路由网页版）' },
        target: {
          type: 'string',
          enum: ['auto', 'app', 'web'],
          description: '可选：自动路由（auto，默认）、Gemini.app（app）或 Gemini 网页版（web）',
          default: 'auto',
        },
        mode: {
          type: 'string',
          enum: ['workspace', 'readonly_text', 'web_task'],
          description: '可选：workspace（读写目录）、readonly_text（网页纯文本对话）或 web_task（网页版云端「任务」模式；网页版未传 mode 且 work_type 为 code/review 时默认自动选 web_task）。target="app" 只接受 workspace 或不传 mode，传另外两种返回 invalid_params',
        },
        work_type: {
          type: 'string',
          enum: ['extract', 'implement', 'code', 'review'],
          description: '可选：按任务类型自动选模型和思考等级（extract=Fast/中, implement=Fast/高, code=Pro/极高, review=Pro/极高；网页版 xhigh 映射高，且未传 mode 时 code/review 默认走 web_task）',
        },
        model: {
          type: 'string',
          enum: ['auto', 'fast', 'thinking', 'pro', 'helium', 'neon', 'carbon'],
          description: '可选：显式指定模型（覆盖 work_type 与默认设置；helium/carbon/neon 作为 legacy 别名兼容）',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: '可选：显式指定思考等级（xhigh 映射到网页版最高档 high）',
        },
        permission_cap: {
          type: 'string',
          enum: ['ask', 'safe_auto', 'full_access'],
          description: '可选：本次任务权限上限，只能低于或等于用户设置，禁止提权',
        },
        allow_web_fallback: {
          type: 'boolean',
          description: '自动路由（target=auto）到 App 的目录任务遇槽位满载时是否溢出到网页版（网页版不接触本地文件）；target="app" 不溢出。只接受布尔值',
          default: false,
        },
        timeout_min: { type: 'number', description: '后台总超时（分钟），默认 45（等待审批不计入）', default: 45 },
        wait_seconds: {
          type: 'number',
          description: '同步短等秒数（默认 45，上限 160；超时平滑转后台 running）',
          default: 45,
        },
        background: { type: 'boolean', description: '设为 true 时立即异步返回 task_id', default: false },
      },
      required: ['brief'],
    },
  },
  {
    name: 'followup',
    description:
      '对已有任务继续追问（网页版自动新开干净会话并携带前序结论，避免 SPA 多轮流式卡死；App 模式在原槽位续跑）。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '原任务 ID' },
        text: { type: 'string', description: '追问内容' },
        work_type: {
          type: 'string',
          enum: ['extract', 'implement', 'code', 'review'],
          description: '可选：复用工作流档位',
        },
        model: {
          type: 'string',
          enum: ['auto', 'fast', 'thinking', 'pro', 'helium', 'neon', 'carbon'],
          description: '可选：显式指定模型',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: '可选：显式指定思考等级',
        },
        permission_cap: {
          type: 'string',
          enum: ['ask', 'safe_auto', 'full_access'],
          description: '可选：权限上限（只允许降权）',
        },
        timeout_min: { type: 'number', description: '后台总超时（分钟），默认 45（等待审批不计入）', default: 45 },
        wait_seconds: { type: 'number', description: '同步短等秒数（默认 45，上限 160）', default: 45 },
        background: { type: 'boolean', description: '设为 true 时立即异步返回', default: false },
      },
      required: ['task_id', 'text'],
    },
  },
  {
    name: 'status',
    description:
      '查询任务状态、槽位占用与最新 result.md；传入 task_id 时返回单任务详情与完整结果。要等一个任务做完，传 task_id 加 wait_seconds，不要反复查询。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '可选：指定任务 ID' },
        all: { type: 'boolean', description: '未传 task_id 时是否包含历史任务', default: false },
        wait_seconds: {
          type: 'number',
          description: `可选，只能和 task_id 一起传：等到任务结束、需要审批或到时间再返回，返回内容与不传时相同；上限 ${MAX_WAIT_SECONDS} 秒，超过按上限算。到时间任务仍在继续，可再次调用。不传立即返回`,
        },
      },
    },
  },
  {
    name: 'cancel',
    description: '中止指定任务并安全释放其槽位租约。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '要中止的任务 ID' },
      },
      required: ['task_id'],
    },
  },
]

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

function requireNonEmptyString(args: Record<string, unknown>, key: string): string {
  const val = args[key]
  if (typeof val !== 'string' || !val.trim()) {
    throw new BridgeError('invalid_params', `缺少必填字符串参数: ${key}`)
  }
  return val
}

function optionalDir(args: Record<string, unknown>): string | null {
  const raw = args.dir
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw new BridgeError('invalid_params', '参数 dir 必须是字符串')
  }
  const trimmed = raw.trim()
  if (trimmed.startsWith('-')) {
    throw new BridgeError('invalid_params', '非法 dir 参数（禁止以 - 开头）')
  }
  if (!isFullyQualifiedPath(trimmed) && !trimmed.startsWith('~/') && trimmed !== '~') {
    throw new BridgeError('invalid_params', '参数 dir 必须是绝对路径或 ~/ 开头路径')
  }
  return trimmed
}

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh'])

function optionalModel(args: Record<string, unknown>): string | null {
  const raw = args.model
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw new BridgeError('invalid_params', '参数 model 必须是字符串')
  }
  const trimmed = raw.trim().toLowerCase()
  if (trimmed.startsWith('-') || !isGeminiModelInput(trimmed)) {
    throw new BridgeError('invalid_params', '参数 model 必须是 auto | fast | thinking | pro（兼容 helium | neon | carbon）')
  }
  return normalizeModel(trimmed)
}

function optionalEffort(args: Record<string, unknown>): string | null {
  const raw = args.effort
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw new BridgeError('invalid_params', '参数 effort 必须是字符串')
  }
  const trimmed = raw.trim().toLowerCase()
  if (trimmed.startsWith('-') || !VALID_EFFORTS.has(trimmed)) {
    throw new BridgeError('invalid_params', '参数 effort 必须是 low | medium | high | xhigh')
  }
  return trimmed
}

function optionalWorkType(args: Record<string, unknown>): WorkType | null {
  const raw = args.work_type
  if (raw === undefined || raw === null || raw === '') return null
  if (isWorkType(raw)) return raw
  throw new BridgeError('invalid_params', '参数 work_type 必须是 extract | implement | code | review')
}

function optionalTarget(args: Record<string, unknown>): TargetRequest {
  const raw = args.target
  if (raw === undefined || raw === null || raw === '') return 'auto'
  if (raw === 'auto' || raw === 'app' || raw === 'web') return raw
  throw new BridgeError('invalid_params', '参数 target 必须是 auto | app | web')
}

function optionalMode(args: Record<string, unknown>): TaskMode | undefined {
  const raw = args.mode
  if (raw === undefined || raw === null || raw === '') return undefined
  if (raw === 'workspace' || raw === 'readonly_text' || raw === 'web_task') return raw
  throw new BridgeError('invalid_params', '参数 mode 必须是 workspace | readonly_text | web_task')
}

function optionalPermissionCap(args: Record<string, unknown>): PermissionLevel | null {
  const raw = args.permission_cap
  if (raw === undefined || raw === null || raw === '') return null
  if (isPermissionLevel(raw)) return raw
  throw new BridgeError('invalid_params', '参数 permission_cap 必须是 ask | safe_auto | full_access')
}

function optionalAllowWebFallback(args: Record<string, unknown>): boolean {
  const raw = args.allow_web_fallback
  if (raw === undefined || raw === null) return false
  if (typeof raw === 'boolean') return raw
  throw new BridgeError('invalid_params', '参数 allow_web_fallback 必须是布尔值 true 或 false（不接受字符串或数字）')
}

function resolveWaitSeconds(args: Record<string, unknown>): number {
  const raw = args.wait_seconds
  if (raw === undefined || raw === null || raw === '') return DEFAULT_WAIT_SECONDS
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    throw new BridgeError('invalid_params', '参数 wait_seconds 必须为正数')
  }
  return Math.min(MAX_WAIT_SECONDS, Math.max(0.1, n))
}

function resolveTimeoutMin(args: Record<string, unknown>): number {
  const raw = args.timeout_min
  if (raw === undefined || raw === null || raw === '') return 45
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    throw new BridgeError('invalid_params', '参数 timeout_min 必须为正数')
  }
  return Math.min(240, Math.max(1, n))
}

export function createMcpHandler(options: McpHandlerOptions) {
  const { orchestrator, stateDir } = options
  const spawnPoller = options.spawnPoller ?? defaultSpawnPoller

  async function handleToolCall(name: string, args: Record<string, unknown>, reached: (stage: SendStage) => void) {
    if (name === 'dispatch') {
      const briefText = requireNonEmptyString(args, 'brief')
      const dir = optionalDir(args)
      const target = optionalTarget(args)
      const mode = optionalMode(args)
      const workType = optionalWorkType(args)
      const model = optionalModel(args)
      const effort = optionalEffort(args)
      const permissionCap = optionalPermissionCap(args)
      const allowWebFallback = optionalAllowWebFallback(args)
      const timeoutMin = resolveTimeoutMin(args)
      const waitSeconds = resolveWaitSeconds(args)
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
      const taskId = requireNonEmptyString(args, 'task_id')
      if (taskId.startsWith('-')) {
        throw new BridgeError('invalid_params', '非法 task_id 参数')
      }
      const text = requireNonEmptyString(args, 'text')
      const workType = optionalWorkType(args)
      const model = optionalModel(args)
      const effort = optionalEffort(args)
      const permissionCap = optionalPermissionCap(args)
      const timeoutMin = resolveTimeoutMin(args)
      const waitSeconds = resolveWaitSeconds(args)
      const background = Boolean(args.background ?? false)

      reached('during')
      let started = await orchestrator.startFollowup({
        taskId,
        text,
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
      const waitSeconds = raw === undefined || raw === null || raw === '' ? null : resolveWaitSeconds(args)
      if (waitSeconds !== null && !taskId) {
        throw new BridgeError('invalid_params', t(loadConfig(stateDir).language).statusWaitNeedsTaskId)
      }
      await reapDeadLeasesLocked(stateDir)
      if (taskId) {
        let task = loadTask(taskId, stateDir)
        if (!task) {
          return {
            isError: true,
            content: [{ type: 'text', text: `未找到任务：${taskId}` }],
          }
        }
        if (waitSeconds !== null) {
          try {
            task = await orchestrator.waitForRound(taskId, waitSeconds)
          } catch (err) {
            // Answered here: the general failure reply opens in Chinese whatever the language.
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
      const taskId = requireNonEmptyString(args, 'task_id')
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
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } }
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
        const attention = stage ? errorAttention(code, stage, language) : undefined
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
                  (err instanceof BridgeError
                    ? `执行失败 [${err.code}]: ${err.message}`
                    : `执行失败: ${err instanceof Error ? err.message : String(err)}`) + nextSteps,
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
  const orchestrator = new BridgeOrchestrator({
    appDriver: new GeminiAppDriver(),
    webDriver: new GeminiWebDriver(),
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
