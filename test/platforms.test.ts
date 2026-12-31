import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { AppDriver, WebDriver } from '../src/drivers/driver.ts'
import type { TaskRecord } from '../src/core/types.ts'
import { withPlatform } from './support/platform.ts'
import { withStateSandbox } from './support/sandbox.ts'

// Nothing in this file may start a real process. The recorder goes in before the sources are
// loaded, because the drivers capture execFile at import time.
const launched: { api: string; args: unknown[] }[] = []
for (const api of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const) {
  ;(childProcess as unknown as Record<string, unknown>)[api] = (...args: unknown[]) => {
    launched.push({ api, args })
    if (api === 'spawn') return { pid: process.pid, unref() {} }
    throw new Error(`blocked in test: ${api}`)
  }
}
syncBuiltinESMExports()

const { runCli, spawnDetachedPoller } = await import('../src/cli/gemini-bridge.ts')
const { createMcpHandler } = await import('../src/cli/mcp-server.ts')
const { saveConfig } = await import('../src/core/config.ts')
const { BridgeOrchestrator } = await import('../src/core/orchestrator.ts')
const { decideRoute } = await import('../src/core/router.ts')
const security = await import('../src/core/security.ts')
const { saveTask } = await import('../src/core/store.ts')

const OTHER_SYSTEMS = ['linux', 'win32'] as const
const LANGUAGES = ['zh', 'en'] as const

/** Every file under `root` with its content, so any write shows up. */
function filesUnder(root: string): Record<string, string> {
  const found: Record<string, string> = {}
  for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const full = path.join(root, name)
    if (statSync(full).isFile()) found[name] = readFileSync(full, 'utf8')
  }
  return found
}

function fakeDrivers() {
  const calls: string[] = []
  const appDriver: AppDriver = {
    async dispatch() {
      calls.push('app.dispatch')
      return { ok: true }
    },
    async poll() {
      return { reachable: true, busy: true, needsApproval: false }
    },
    async stopTask() {
      return true
    },
    async focusWindow() {
      return { ok: true }
    },
  }
  const webDriver: WebDriver = {
    async dispatch() {
      calls.push('web.dispatch')
      return { ok: true }
    },
    async poll() {
      return { reachable: true, busy: true, done: false }
    },
    async stopTask() {
      return true
    },
  }
  return { calls, appDriver, webDriver }
}

async function withBridge(
  run: (bridge: {
    stateDir: string
    projectDir: string
    calls: string[]
    spawned: string[]
    call(name: string, args: Record<string, unknown>): Promise<{ code: number | null; text: string }>
  }) => Promise<void>,
): Promise<void> {
  const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gb-platform-'))
  mkdirSync(path.join(projectDir, 'src'))
  const session = process.env.ORCA_AGENT_SESSION_ID
  const skip = process.env.GEMINI_BRIDGE_SKIP_CALLER_LOOKUP
  // With a session id and no skip flag, capturing the caller runs `orca agent show`.
  process.env.ORCA_AGENT_SESSION_ID = 'session-under-test'
  delete process.env.GEMINI_BRIDGE_SKIP_CALLER_LOOKUP
  try {
    await withStateSandbox(async (stateDir) => {
      const { calls, appDriver, webDriver } = fakeDrivers()
      const spawned: string[] = []
      const handle = createMcpHandler({
        orchestrator: new BridgeOrchestrator({ stateDir, appDriver, webDriver }),
        stateDir,
        spawnPoller: (taskId) => {
          spawned.push(taskId)
          return process.pid
        },
      })
      await run({
        stateDir,
        projectDir,
        calls,
        spawned,
        async call(name, args) {
          const resp = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
          if (resp?.error) return { code: resp.error.code, text: resp.error.message }
          return { code: null, text: (resp?.result as { content: { text: string }[] }).content[0].text }
        },
      })
    })
  } finally {
    if (session === undefined) delete process.env.ORCA_AGENT_SESSION_ID
    else process.env.ORCA_AGENT_SESSION_ID = session
    if (skip === undefined) delete process.env.GEMINI_BRIDGE_SKIP_CALLER_LOOKUP
    else process.env.GEMINI_BRIDGE_SKIP_CALLER_LOOKUP = skip
    rmSync(projectDir, { recursive: true, force: true })
  }
}

async function captureCli(argv: string[]): Promise<{ exit: number; out: string }> {
  const chunks: string[] = []
  const stdout = process.stdout.write
  const stderr = process.stderr.write
  const record = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk))
    return true
  }) as typeof process.stdout.write
  process.stdout.write = record
  process.stderr.write = record
  try {
    const exit = await runCli(argv)
    return { exit, out: chunks.join('') }
  } finally {
    process.stdout.write = stdout
    process.stderr.write = stderr
  }
}

function assertRefusal(text: string, language: 'zh' | 'en', platform: string): void {
  assert.match(text, /app_unsupported/)
  assert.match(text, /macOS/)
  assert.match(text, /target=web/)
  assert.ok(text.includes(platform), text)
  assert.equal(/只支持/.test(text), language === 'zh', text)
  assert.equal(/only supported/.test(text), language === 'en', text)
}

test('decideRoute refuses every route that would reach the App on a system other than macOS', () => {
  const reachesApp = [
    { target: 'app', projectDir: '/tmp/p' },
    { target: 'app', projectDir: '/tmp/p', mode: 'workspace' },
    { target: 'auto', projectDir: '/tmp/p' },
    { projectDir: '/tmp/p', mode: 'workspace' },
    { projectDir: '/tmp/p', allowWebFallback: true },
  ] as const
  for (const language of LANGUAGES) {
    const config = { webEnabled: true, webAllowOverflow: true, language }
    for (const input of reachesApp) {
      const mac = decideRoute(input, config, 'darwin')
      assert.ok(mac.ok && mac.target === 'app', JSON.stringify(input))
      for (const platform of OTHER_SYSTEMS) {
        const other = decideRoute(input, config, platform)
        assert.ok(!other.ok, `${platform} ${JSON.stringify(input)}`)
        assertRefusal(`${other.code} ${other.reason}`, language, platform)
      }
    }
  }
})

test('decideRoute leaves routes that never reach the App alone on every system', () => {
  const config = { webEnabled: true, webAllowOverflow: true }
  const elsewhere = [
    { target: 'app' },
    { target: 'app', projectDir: '/tmp/p', mode: 'web_task' },
    { target: 'web', projectDir: '/tmp/p' },
    { projectDir: '/tmp/p', mode: 'readonly_text' },
    { workType: 'code' },
    {},
  ] as const
  for (const input of elsewhere) {
    const mac = decideRoute(input, config, 'darwin')
    for (const platform of OTHER_SYSTEMS) assert.deepEqual(decideRoute(input, config, platform), mac)
  }
})

test('MCP dispatch refuses the App before any task, slot, file or process', async () => {
  const requests: Record<string, unknown>[] = [
    { target: 'app' },
    { target: 'auto' },
    { allow_web_fallback: true },
    { target: 'app', mode: 'workspace', background: true },
  ]
  for (const platform of OTHER_SYSTEMS) {
    for (const language of LANGUAGES) {
      await withBridge(async (bridge) => {
        saveConfig({ language }, bridge.stateDir)
        const dir = platform === 'win32' ? 'C:\\work\\project' : bridge.projectDir
        const stateBefore = filesUnder(bridge.stateDir)
        const projectBefore = filesUnder(bridge.projectDir)
        launched.length = 0
        await withPlatform(platform, async () => {
          for (const extra of requests) {
            const reply = await bridge.call('dispatch', { brief: 'refactor it', dir, ...extra })
            assertRefusal(reply.text, language, platform)
          }
        })
        assert.deepEqual(filesUnder(bridge.stateDir), stateBefore)
        assert.deepEqual(filesUnder(bridge.projectDir), projectBefore)
        assert.deepEqual(launched, [])
        assert.deepEqual(bridge.calls, [])
        assert.deepEqual(bridge.spawned, [])
      })
    }
  }
})

test('CLI dispatch and prepare-slots refuse the App before any task, slot, file or process', async () => {
  for (const platform of OTHER_SYSTEMS) {
    for (const language of LANGUAGES) {
      await withBridge(async (bridge) => {
        saveConfig({ language }, bridge.stateDir)
        const dir = platform === 'win32' ? 'C:\\work\\project' : bridge.projectDir
        const commands = [
          ['dispatch', '--brief-text', 'refactor it', '--dir', dir, '--target', 'app'],
          ['dispatch', '--brief-text', 'refactor it', '--dir', dir, '--json'],
          ['dispatch', '--brief-text', 'refactor it', '--dir', dir, '--allow-web-fallback'],
          ['prepare-slots', '--dir', dir, '--json'],
        ]
        const stateBefore = filesUnder(bridge.stateDir)
        const projectBefore = filesUnder(bridge.projectDir)
        launched.length = 0
        await withPlatform(platform, async () => {
          for (const argv of commands) {
            const { exit, out } = await captureCli(argv)
            assert.equal(exit, 1, out)
            assertRefusal(out, language, platform)
          }
        })
        assert.deepEqual(filesUnder(bridge.stateDir), stateBefore)
        assert.deepEqual(filesUnder(bridge.projectDir), projectBefore)
        assert.deepEqual(launched, [])
      })
    }
  }
})

test('followup of an App task is refused on another system without touching it', async () => {
  await withBridge(async (bridge) => {
    const task = {
      id: 'app-task-from-a-mac',
      title: 't',
      target: 'app',
      mode: 'workspace',
      status: 'done',
      projectDir: bridge.projectDir,
      slotId: 'app-1',
      followups: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      finishedAt: Date.now(),
    } as unknown as TaskRecord
    saveTask(task, bridge.stateDir)
    const stateBefore = filesUnder(bridge.stateDir)
    launched.length = 0
    await withPlatform('linux', async () => {
      const reply = await bridge.call('followup', { task_id: task.id, text: 'go on' })
      assertRefusal(reply.text, 'zh', 'linux')
    })
    assert.deepEqual(filesUnder(bridge.stateDir), stateBefore)
    assert.deepEqual(filesUnder(bridge.projectDir), {})
    assert.deepEqual(launched, [])
    assert.deepEqual(bridge.calls, [])
  })
})

test('MCP dir accepts fully qualified Windows paths and refuses the rest', async () => {
  await withBridge(async (bridge) => {
    await withPlatform('win32', async () => {
      // A dir that passes validation goes on to routing, which refuses the App here.
      for (const dir of ['C:\\work\\p', 'C:/work/p', 'd:\\', '\\\\server\\share\\p', '~/p', '~']) {
        const reply = await bridge.call('dispatch', { brief: 'x', dir })
        assert.match(reply.text, /app_unsupported/, dir)
      }
      for (const dir of ['C:', 'C:p', '\\p', '/p', '\\\\server', 'p\\q', '.\\p', '~\\p']) {
        const reply = await bridge.call('dispatch', { brief: 'x', dir })
        assert.equal(reply.code, -32602, dir)
      }
    })
  })
})

test('the blocked-root comparison follows the system it runs on', () => {
  const home = 'C:\\Users\\me'
  const bots = `${home}\\.orca\\bots`
  const windows: [string, string, boolean][] = [
    [bots, bots, true],
    [`${bots}\\b1`, bots, true],
    ['c:\\users\\ME\\.ORCA\\Bots\\b1', bots, true],
    ['C:/Users/me/.orca/bots/b1', bots, true],
    [`${bots}\\b1\\..\\..`, bots, false],
    [`${home}\\.orca\\bots-x\\..\\bots\\b1`, bots, true],
    [`${bots}-x`, bots, false],
    [`${bots}\\..b`, bots, true],
    [home, bots, false],
    [home, home, true],
    ['C:\\anything', 'C:\\', true],
    ['D:\\anything', 'C:\\', false],
    ['\\\\SERVER\\share\\p', '\\\\server\\share', true],
    ['\\\\server\\other', '\\\\server\\share', false],
  ]
  for (const [dir, root, inside] of windows) {
    assert.equal(security.isSameOrInside(dir, root, 'win32'), inside, `${dir} in ${root}`)
  }
  assert.equal(security.isSameOrInside('/a/b/c', '/a/b', 'linux'), true)
  assert.equal(security.isSameOrInside('/a/bc', '/a/b', 'linux'), false)
  assert.equal(security.isSameOrInside('/a/B', '/a/b', 'darwin'), false)
})

test('both _poll launches hide the console window on Windows', async () => {
  launched.length = 0
  spawnDetachedPoller('task-from-cli', 5)
  await withBridge(async (bridge) => {
    const { appDriver, webDriver } = fakeDrivers()
    const handle = createMcpHandler({
      orchestrator: new BridgeOrchestrator({ stateDir: bridge.stateDir, appDriver, webDriver }),
      stateDir: bridge.stateDir,
    })
    delete process.env.ORCA_AGENT_SESSION_ID
    await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'dispatch', arguments: { brief: 'x', target: 'web', background: true } },
    })
  })
  const pollers = launched.filter((l) => l.api === 'spawn' && (l.args[1] as string[])[1] === '_poll')
  assert.equal(pollers.length, 2)
  for (const { args } of pollers) {
    const { detached, stdio, windowsHide } = args[2] as Record<string, unknown>
    assert.deepEqual({ detached, stdio, windowsHide }, { detached: true, stdio: 'ignore', windowsHide: true })
  }
})
