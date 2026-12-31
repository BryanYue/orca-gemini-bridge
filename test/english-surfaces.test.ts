// Every command and every tool with what can go wrong before Gemini is reached, set to English: no Chinese shows.
// `orca` and `ego-browser` are stand-ins that only fail. What can go wrong later is in reason-language.test.ts.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { createMcpHandler } from '../src/cli/mcp-server.ts'
import { loadConfig, saveConfig } from '../src/core/config.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { reasonText } from '../src/core/reasons.ts'
import { ensureSlots, saveSlots, saveTask } from '../src/core/store.ts'
import type { SlotRecord, TaskRecord } from '../src/core/types.ts'
import { GeminiAppDriver } from '../src/drivers/gemini-app-driver.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { askServer, CHINESE, runQuietly } from './support/surfaces.ts'

const ID = '20270101-000000-abcdef'
const GONE = '20270101-000000-ffffff'
/** What 0.2.0 stored. It is shown as it is. */
const OLD_ERROR = '任务执行超过 45 分钟，已停止并返回当前进度'

const root = mkdtempSync(path.join(os.tmpdir(), 'gb-surfaces-'))
const at = (...parts: string[]) => path.join(root, ...parts)
const [project, stateDir, bin, noEgo] = [at('project'), at('state'), at('.local', 'bin'), at('no-ego')]
const botDir = at('.orca', 'bots', 'x')
for (const dir of [project, bin, noEgo, botDir]) mkdirSync(dir, { recursive: true })
for (const name of ['orca', 'ego-browser']) {
  writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 1\n')
  chmodSync(path.join(bin, name), 0o755)
}
writeFileSync(at('brief.md'), 'plain text task\n')
const ENV: Record<string, string> = {
  HOME: root,
  USERPROFILE: root,
  CODEX_HOME: at('.codex'),
  CLAUDE_CONFIG_DIR: at('.claude'),
  PATH: `${bin}:/usr/bin:/bin`,
  ORCA_CLI_COMMAND: path.join(bin, 'orca'),
  GEMINI_BRIDGE_STATE_DIR: stateDir,
  GEMINI_BRIDGE_DISABLE_TIMER: '1',
  GEMINI_BRIDGE_SKIP_CALLER_LOOKUP: '1',
}

interface Setup {
  task?: Partial<TaskRecord>
  slots?: Record<string, Partial<SlotRecord>>
  env?: Record<string, string>
  /** Chinese that is meant to be there. */
  keeps?: string
}

const now = Date.now()
const record = (over: Partial<TaskRecord>): TaskRecord => ({
  id: ID, title: 'plain text task', target: 'web', mode: 'readonly_text', webMode: 'chat', status: 'running',
  projectDir: null, mountDir: null, slotId: 'web-1', convId: null, convTitle: null, taskSpaceName: 's',
  briefPath: at('brief.md'), resultPath: at('none.md'), model: 'auto', thinkingLevel: 'medium', workType: null,
  permissionRequested: null, permissionEffective: 'ask', permissionClamped: false,
  createdAt: now, updatedAt: now, startedAt: now, finishedAt: null,
  approvalRequiredAt: null, approvalPrompt: null, approvalReason: null, error: null, reason: null, maybeSent: false,
  workerPid: process.pid, followups: [], resultPreview: '', overflowedFromApp: false, routedReason: '',
  ...over,
})
const lease = { currentTaskId: ID, leasePid: process.pid, leaseStartedAt: now }
const running: Setup = { task: {}, slots: { 'web-1': { status: 'busy', ...lease } } }
const waiting: Setup = {
  task: {
    target: 'app', mode: 'workspace', webMode: null, slotId: 'app-1', projectDir: project, status: 'needs_approval',
    approvalRequiredAt: now, approvalPrompt: 'Terminal: npm test', approvalReason: 'x',
  },
  slots: { 'app-1': { status: 'needs_approval', ...lease } },
}
const { stopUnconfirmed } = reasonText('en')
const held: Setup = {
  slots: {
    'web-1': { status: 'error', lastError: stopUnconfirmed.web },
    'app-1': { status: 'error', lastError: stopUnconfirmed.app },
    'app-2': { status: 'error', lastError: stopUnconfirmed.app },
  },
}
const ended = (over: Partial<TaskRecord>): Setup => ({ task: { finishedAt: now, workerPid: null, ...over } })
const old: Setup = { ...ended({ status: 'failed', reason: 'timeout', error: OLD_ERROR }), keeps: OLD_ERROR }

/** Runs `run` with the state in `setup` and nothing of this computer in reach. */
async function withSetup(setup: Setup, run: () => Promise<void>): Promise<void> {
  const env = { ...ENV, ...setup.env }
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const)
  Object.assign(process.env, env)
  try {
    assert.equal(os.homedir(), env.HOME)
    rmSync(stateDir, { recursive: true, force: true })
    saveConfig({ language: 'en', maxAppSlots: 2, maxWebSlots: 1, queueTimeoutSec: 1 }, stateDir)
    const slots = ensureSlots(loadConfig(stateDir), stateDir)
    saveSlots(slots.map((slot) => ({ ...slot, ...setup.slots?.[slot.id] })), stateDir)
    if (setup.task) saveTask(record(setup.task), stateDir)
    await run()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function inEnglish(name: string, text: string, setup: Setup): string[] {
  assert.ok(text.trim(), `${name}: said nothing`)
  if (setup.keeps) assert.ok(text.includes(setup.keeps), `${name}: ${text}`)
  const ours = setup.keeps ? text.replaceAll(setup.keeps, '') : text
  return ours.split('\n').filter((line) => CHINESE.test(line)).map((line) => `${name}: ${line.trim()}`)
}

type Command = [args: string[], setup?: Setup]

async function checkCommands(t: TestContext, commands: Command[]): Promise<void> {
  const chinese: string[] = []
  for (const [args, setup = {}] of commands) {
    await withSetup(setup, async () => {
      chinese.push(...inEnglish(args.join(' '), (await runQuietly(t, args)).text, setup))
    })
  }
  assert.deepEqual(chinese, [])
}

const BAD_CONFIG = [
  ['--set-language', 'fr'], ['--set-permission', 'x'], ['--set-model', 'x'], ['--set-effort', 'x'],
  ['--set-approval-timeout', 'x'],
]
const BAD_DISPATCH = [
  ['--target', 'x'], ['--mode', 'x'], ['--work-type', 'x'], ['--model', 'x'], ['--effort', 'x'],
  ['--permission-cap', 'x'], ['--timeout-min', 'x'], ['--dir', '-x'], ['--dir', '/nope/x'], ['--dir', botDir],
  ['--target', 'app'], ['--target', 'app', '--dir', project, '--mode', 'web_task'], ['--dir', 'x'],
  // Taken, and then ego-browser fails.
  ['--target', 'web', '--dir', project],
]

const COMMANDS: Command[] = [
  [['--help']],
  [['nope']],
  [['config']],
  [['config', '--set-approval-timeout', '10']],
  ...BAD_CONFIG.map((args): Command => [['config', ...args]]),
  [['slots']],
  [['slots', '--release', 'web-1'], held],
  [['slots', '--release', 'web-1'], running],
  [['slots', '--release', 'web-9']],
  [['prepare-slots']],
  [['prepare-slots', '--dir', '/nope/x']],
  [['prepare-slots', '--dir', project, '--count', '1'], waiting],
  [['prepare-slots', '--dir', project, '--count', '1'], held],
  [['status']],
  [['status'], running],
  [['status', '--task-id', ID], running],
  [['status', '--task-id', ID], waiting],
  [['status', '--task-id', ID], old],
  [['status', '--task-id', ID, '--json'], old],
  [['status', '--task-id', GONE]],
  [['status', '--task-id', GONE, '--json']],
  [['cancel']],
  [['cancel', '--task-id', ID], running],
  [['cancel', '--task-id', ID], { task: { status: 'queued', slotId: null, startedAt: null } }],
  [['prune']],
  [['prune', '--dry-run']],
  [['prune', '--keep', 'x']],
  [['prune', '--max-age-days', 'x']],
  [['dispatch', '--target', 'web']],
  ...BAD_DISPATCH.map((args): Command => [['dispatch', '--brief-text', 'hi', ...args]]),
  [['dispatch', '--brief-text', 'hi', '--target', 'web'], running],
  [['dispatch', '--brief-text', 'hi', '--target', 'web']],
  [['dispatch', '--brief-text', 'hi', '--target', 'web', '--json']],
  [['dispatch', '--brief-text', 'hi', '--target', 'web'], { env: { HOME: noEgo, PATH: '/usr/bin:/bin' } }],
  [['dispatch', '--brief', '/nope/x.md', '--target', 'web']],
  [['followup']],
  [['followup', '--task-id', GONE, '--text', 'x']],
  [['followup', '--task-id', ID], ended({ status: 'done' })],
  [['followup', '--task-id', ID, '--text', 'x'], running],
  [['followup', '--task-id', ID, '--text', 'x'], { ...ended({ status: 'failed', reason: 'timeout', error: 'x' }), ...held }],
]
const DOCTOR: Command[] = [
  [['doctor']],
  [['doctor', '--json']],
  [['doctor', '--redact']],
  [['doctor', '--redact', '--json']],
  [['doctor', '--target', 'web']],
  [['doctor', '--target', 'x']],
  [['doctor', '--redact', 'yes']],
  [['doctor'], held],
]
const SETUP_AGENT: Command[] = [
  [['setup-agent']],
  [['setup-agent', '--agent', 'x']],
  [['setup-agent', '--agent', 'all', '--dry-run']],
  [['setup-agent', '--agent', 'all', '--dry-run', '--json']],
  [['setup-agent', '--agent', 'cursor']],
  [['setup-agent', '--agent', 'claude', '--uninstall', '--dry-run']],
]

const hi = { brief: 'hi' }
const TOOLS: Array<[tool: string, args: Record<string, unknown>, setup?: Setup]> = [
  ['nope', {}],
  ['dispatch', {}],
  ['dispatch', { ...hi, target: 'x' }],
  ['dispatch', { ...hi, mode: 'x' }],
  ['dispatch', { ...hi, work_type: 'x' }],
  ['dispatch', { ...hi, model: 'x' }],
  ['dispatch', { ...hi, timeout_min: 'x' }],
  ['dispatch', { ...hi, target: 'web', dir: project }],
  ['dispatch', { ...hi, dir: '/nope/x' }],
  ['dispatch', { ...hi, target: 'web' }],
  ['followup', { task_id: GONE, text: 'x' }],
  ['status', { task_id: GONE }],
  ['cancel', { task_id: GONE }],
  ['status', { task_id: ID }, running],
  ['dispatch', { ...hi, target: 'web' }, running],
  ['followup', { task_id: ID, text: 'x' }, running],
  ['cancel', { task_id: ID }, running],
  ['status', { task_id: ID }, waiting],
  ['status', {}, waiting],
]

test.after(() => rmSync(root, { recursive: true, force: true }))

test('no Chinese from the command line', (t) => checkCommands(t, COMMANDS))
test('no Chinese from doctor', (t) => checkCommands(t, DOCTOR))
test('no Chinese from setup-agent', (t) => checkCommands(t, SETUP_AGENT))
test('no Chinese from the MCP server', async () => {
  const language = () => loadConfig(stateDir).language
  const orchestrator = new BridgeOrchestrator({
    stateDir,
    appDriver: new GeminiAppDriver({ stateDir, language }),
    webDriver: new GeminiWebDriver({ language }),
  })
  const handle = createMcpHandler({ orchestrator, stateDir, spawnPoller: () => assert.fail('nothing to poll') })
  const chinese: string[] = []
  const check = (name: string, method: string, params: Record<string, unknown>, setup: Setup = {}) =>
    withSetup(setup, async () => {
      const text = await askServer(handle, method, params)
      assert.doesNotMatch(text, /TypeError|undefined/, name)
      chinese.push(...inEnglish(name, text, setup))
    })
  for (const method of ['initialize', 'tools/list']) await check(method, method, {})
  for (const [name, args, setup] of TOOLS) {
    await check(`${name} ${JSON.stringify(args)}`, 'tools/call', { name, arguments: args }, setup)
  }
  assert.deepEqual(chinese, [])
})
