// Every reply that carries a task, for every mix of task fields, exactly as the command line and the
// MCP server send it. Both run for real; only the orchestrator and the detached poller are faked.
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'
import { runCli } from '../../src/cli/gemini-bridge.ts'
import { createMcpHandler } from '../../src/cli/mcp-server.ts'
import { BridgeOrchestrator } from '../../src/core/orchestrator.ts'
import { TARGET_KINDS, TASK_STATUSES } from '../../src/core/types.ts'
import type { TargetKind, TaskRecord, TaskStatus } from '../../src/core/types.ts'
import './on-macos.ts'

/** followup, result file, approval details, maybe_sent, directory, applied mode label: one bit each. */
const COMBINATIONS = 1 << 6
const ALL_ON = COMBINATIONS - 1

function fixtureTask(status: TaskStatus, target: TargetKind, bits: number): TaskRecord {
  const [followup, resultFile, approval, maybeSent, dir, label] = [0, 1, 2, 3, 4, 5].map((i) => Boolean(bits & (1 << i)))
  const web = target === 'web'
  const id = `t-${status}-${target}-${bits.toString(2).padStart(6, '0')}`
  return {
    id,
    title: `任务 ${id}`,
    target,
    mode: web ? 'readonly_text' : 'workspace',
    webMode: web ? 'chat' : null,
    status,
    projectDir: dir ? '/proj/demo' : null,
    mountDir: dir ? '/proj' : null,
    slotId: `${target}-1`,
    convId: null,
    convTitle: null,
    taskSpaceName: null,
    briefPath: 'brief.md',
    // Relative, so the bytes do not depend on where the temporary directory is.
    resultPath: resultFile ? 'results/done.md' : 'results/missing.md',
    model: 'pro',
    thinkingLevel: 'high',
    workType: dir ? 'code' : null,
    appliedModeLabel: label ? 'Pro · 高' : undefined,
    caller: dir
      ? { agent: 'claude', sessionId: 's1', terminalId: null, paneKey: null, workspaceId: 'w1', title: '标题', repo: 'demo', cwd: '/proj/demo' }
      : undefined,
    permissionRequested: null,
    permissionEffective: 'ask',
    permissionClamped: approval,
    createdAt: 1000,
    updatedAt: 2000,
    startedAt: 1000,
    finishedAt: null,
    approvalRequiredAt: approval ? 1500 : null,
    approvalPrompt: approval ? '允许写入 a.txt？' : null,
    approvalReason: approval ? 'write' : null,
    error: maybeSent ? '不确定是否已发出' : status === 'failed' ? 'boom' : null,
    reason: maybeSent ? 'maybe_sent' : null,
    maybeSent,
    workerPid: null,
    followups: followup ? [{ id: 'f1', text: '再问', briefPath: 'f.md', resultPath: 'f-result.md', createdAt: 1500 }] : [],
    resultPreview: resultFile ? '预览：第一行' : '',
    overflowedFromApp: web && dir,
    routedReason: 'fixture',
  }
}

function writeState(stateDir: string, approvalTimeoutMin: number, language: string, tasks: TaskRecord[]): void {
  mkdirSync(path.join(stateDir, 'tasks'), { recursive: true })
  const config = { language, approvalTimeoutMin, maxAppSlots: 1, maxWebSlots: 1, updatedAt: 1 }
  writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify(config))
  const slots = TARGET_KINDS.map((target) => ({
    id: `${target}-1`, target, index: 1, status: 'idle', convTitle: null, convId: null, mountDir: null,
    taskSpaceName: null, currentTaskId: null, leasePid: null, leaseStartedAt: null, lastError: null, updatedAt: 1,
  }))
  writeFileSync(path.join(stateDir, 'slots.json'), JSON.stringify(slots))
  for (const task of tasks) writeFileSync(path.join(stateDir, 'tasks', `${task.id}.json`), JSON.stringify(task))
}

/** What the command line wrote for `argv`, followed by its exit code. */
async function cli(argv: string[]): Promise<string> {
  let written = ''
  const originals = [process.stdout.write, process.stderr.write]
  for (const stream of [process.stdout, process.stderr]) {
    const passThrough = stream.write.bind(stream) as (chunk: Uint8Array, ...rest: unknown[]) => boolean
    // The test runner reports over stdout in binary frames; only the CLI writes strings.
    stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof chunk !== 'string') return passThrough(chunk, ...rest)
      written += chunk
      return true
    }) as typeof stream.write
  }
  try {
    const code = await runCli(argv)
    return `${written}exit=${code}`
  } finally {
    ;[process.stdout.write, process.stderr.write] = originals
  }
}

export interface Replies {
  /** Raw replies, grouped by "surface language operation status". */
  groups: Record<string, string[]>
  /** The payload text of a few all-fields-on tasks, keyed "surface operation status". */
  samples: Record<string, string>
}

export async function collectReplies(): Promise<Replies> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-payload-'))
  const cwd = process.cwd()
  const keys = ['GEMINI_BRIDGE_STATE_DIR', 'GEMINI_BRIDGE_SKIP_CALLER_LOOKUP', 'ORCA_CLI_COMMAND']
  const previous = keys.map((key) => [key, process.env[key]] as const)
  process.env.GEMINI_BRIDGE_SKIP_CALLER_LOOKUP = '1'
  process.env.ORCA_CLI_COMMAND = path.join(tmp, 'no-orca')

  let current: TaskRecord
  for (const method of ['startTask', 'startFollowup', 'waitForTask', 'cancel'] as const) {
    mock.method(BridgeOrchestrator.prototype, method, async () => structuredClone(current))
  }
  mock.method(childProcess, 'spawn', () => ({ pid: process.pid, unref() {} }))
  syncBuiltinESMExports()

  const groups: Record<string, string[]> = {}
  const samples: Record<string, string> = {}
  const add = (key: string, reply: string) => void (groups[key] ??= []).push(reply)

  try {
    process.chdir(tmp)
    mkdirSync('results')
    writeFileSync('results/done.md', '结果第一行\nsecond "line"\n')
    const variants = TASK_STATUSES.flatMap((status) =>
      TARGET_KINDS.flatMap((target) =>
        Array.from({ length: COMBINATIONS }, (_, bits) => ({ bits, task: fixtureTask(status, target, bits) })),
      ),
    )
    // One task per status and target for the list, half of them with every field on.
    const listed = variants
      .filter(({ bits, task }) => bits === (task.target === 'app' ? ALL_ON : 0))
      .map(({ task }, i) => ({ ...task, updatedAt: 5000 - i }))

    for (const language of ['zh', 'en']) {
      // The two surfaces get different timeouts, so reading the other one's config would show.
      const dirs = { cli: path.join(tmp, language, 'cli'), mcp: path.join(tmp, language, 'mcp') }
      const listDirs = { cli: `${dirs.cli}-list`, mcp: `${dirs.mcp}-list` }
      const tasks = variants.map((v) => v.task)
      writeState(dirs.cli, 9, language, tasks)
      writeState(dirs.mcp, 7, language, tasks)
      writeState(listDirs.cli, 9, language, listed)
      writeState(listDirs.mcp, 7, language, listed)

      const server = (stateDir: string) => {
        const orchestrator = new BridgeOrchestrator({ stateDir, appDriver: {} as never, webDriver: {} as never })
        const handle = createMcpHandler({ orchestrator, stateDir, spawnPoller: () => process.pid })
        return async (name: string, args: Record<string, unknown>) =>
          JSON.stringify(await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))
      }

      process.env.GEMINI_BRIDGE_STATE_DIR = dirs.cli
      const mcp = server(dirs.mcp)
      for (const { bits, task } of variants) {
        current = task
        const operations = [
          ['dispatch', ['--brief-text', 'x'], { brief: 'x' }],
          ['followup', ['--task-id', task.id, '--text', 'x'], { task_id: task.id, text: 'x' }],
          ['status', ['--task-id', task.id], { task_id: task.id }],
          ['cancel', ['--task-id', task.id], { task_id: task.id }],
        ] as const
        for (const [operation, argv, args] of operations) {
          const fromCli = await cli([operation, ...argv, '--json'])
          const fromMcp = await mcp(operation, args)
          add(`cli ${language} ${operation} ${task.status}`, fromCli)
          add(`mcp ${language} ${operation} ${task.status}`, fromMcp)
          if (language === 'zh' && bits === ALL_ON && task.target === 'app') {
            samples[`cli ${operation} ${task.status}`] = fromCli.slice(0, fromCli.lastIndexOf('\nexit='))
            samples[`mcp ${operation} ${task.status}`] = JSON.parse(fromMcp).result.content[0].text
          }
        }
      }

      add(`cli ${language} status missing`, await cli(['status', '--task-id', 'nope', '--json']))
      add(`mcp ${language} status missing`, await mcp('status', { task_id: 'nope' }))
      process.env.GEMINI_BRIDGE_STATE_DIR = listDirs.cli
      const mcpList = server(listDirs.mcp)
      add(`cli ${language} list active`, await cli(['status', '--json']))
      add(`cli ${language} list all`, await cli(['status', '--all', '--json']))
      add(`mcp ${language} list active`, await mcpList('status', {}))
      add(`mcp ${language} list all`, await mcpList('status', { all: true }))
    }
    return { groups, samples }
  } finally {
    mock.restoreAll()
    syncBuiltinESMExports()
    process.chdir(cwd)
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** Applies `change` to the payload inside a reply of `groups`: MCP wraps it in a JSON-RPC message. */
export function mapPayloadText(key: string, reply: string, change: (text: string) => string): string {
  if (key.startsWith('cli ')) return change(reply)
  const message = JSON.parse(reply)
  const [content] = message.result.content
  content.text = change(content.text)
  return JSON.stringify(message)
}

export function digestGroups(groups: Replies['groups']): Record<string, string> {
  return Object.fromEntries(
    Object.entries(groups).map(([key, replies]) => [
      key,
      createHash('sha256').update(JSON.stringify(replies)).digest('hex').slice(0, 16),
    ]),
  )
}
