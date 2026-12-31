import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli/gemini-bridge.ts'
import { createMcpHandler } from '../src/cli/mcp-server.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { saveConfig } from '../src/core/config.ts'
import { loadSlots, loadTasks } from '../src/core/store.ts'
import type { AppDriver, WebDriver } from '../src/drivers/driver.ts'
import { GeminiAppDriver } from '../src/drivers/gemini-app-driver.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import './support/on-macos.ts'

test('MCP server supports initialize, tools/list, validation, and non-blocking status while dispatch waits', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-mcp-'))
  const stateDir = path.join(tmp, 'state')
  const projDir = path.join(tmp, 'proj')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(projDir, { recursive: true })

  try {
    const appDriver: AppDriver = {
      async dispatch() {
        return { ok: true, convTitle: 'Bridge Slot 1' }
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
        return { ok: true, done: true, responseText: 'ok' }
      },
      async poll() {
        return { reachable: true, busy: false, done: true, responseText: 'ok' }
      },
      async stopTask() {
        return true
      },
    }

    const orch = new BridgeOrchestrator({
      stateDir,
      appDriver,
      webDriver,
    })
    const spawned: string[] = []
    const handle = createMcpHandler({
      orchestrator: orch,
      stateDir,
      spawnPoller: (taskId) => {
        spawned.push(taskId)
        return process.pid
      },
    })

    const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    assert.equal(init?.id, 1)
    assert.equal((init?.result as { protocolVersion: string }).protocolVersion, '2024-11-05')

    const toolsResp = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    const tools = (toolsResp?.result as { tools: { name: string }[] }).tools.map((t) => t.name)
    assert.deepEqual(tools, ['dispatch', 'followup', 'status', 'cancel'])

    // Reject option-injection dir
    const badDir = await handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'dispatch', arguments: { brief: 'hi', dir: '--evil' } },
    })
    assert.equal(badDir?.error?.code, -32602)

    // Non-blocking test: start a dispatch waiting 0.6s while concurrently calling ping & status
    const dispatchPromise = handle({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'dispatch',
        arguments: { brief: '# 后台测试任务', dir: projDir, wait_seconds: 0.4 },
      },
    })
    const pingStart = Date.now()
    const pingResp = await handle({ jsonrpc: '2.0', id: 5, method: 'ping', params: {} })
    assert.equal(pingResp?.id, 5)
    assert.ok(Date.now() - pingStart < 150)

    const dispatchResp = await dispatchPromise
    const text = (dispatchResp?.result as { content: { text: string }[] }).content[0].text
    const payload = JSON.parse(text) as { status: string; task_id: string }
    assert.equal(payload.status, 'running')
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0], payload.task_id)

    const cancelResp = await handle({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'cancel', arguments: { task_id: payload.task_id } },
    })
    const cancelText = (cancelResp?.result as { content: { text: string }[] }).content[0].text
    assert.equal(JSON.parse(cancelText).status, 'cancelled')

    // Reject invalid model and effort in MCP
    const badModel = await handle({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'dispatch', arguments: { brief: 'hi', model: 'gpt-x' } },
    })
    assert.equal(badModel?.error?.code, -32602)

    const badEffort = await handle({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'dispatch', arguments: { brief: 'hi', effort: 'turbo' } },
    })
    assert.equal(badEffort?.error?.code, -32602)

    // Null poller PID marks task failed and releases slot immediately
    const noPollerHandle = createMcpHandler({
      orchestrator: orch,
      stateDir,
      spawnPoller: () => null,
    })
    const npResp = await noPollerHandle({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'dispatch', arguments: { brief: 'no poller', dir: projDir, wait_seconds: 1 } },
    })
    const npPayload = JSON.parse(
      (npResp?.result as { content: { text: string }[] }).content[0].text,
    ) as { status: string; reason?: string; slot_id: string }
    assert.equal(npPayload.status, 'failed')
    assert.equal(npPayload.reason, 'poller_spawn_failed')
    assert.equal(loadSlots(stateDir).find((s) => s.id === npPayload.slot_id)?.currentTaskId, null)

    // CLI rejects missing value flag (--dir --bad) and leading-dash model (--model=-neon)
    const prevStateEnv = process.env.GEMINI_BRIDGE_STATE_DIR
    process.env.GEMINI_BRIDGE_STATE_DIR = stateDir
    try {
      const code1 = await runCli(['dispatch', '--brief-text', 'x', '--dir', '--bad', '--json'])
      assert.equal(code1, 2)
      const code2 = await runCli(['dispatch', '--brief-text', 'x', '--model=-pro', '--json'])
      assert.equal(code2, 2)
    } finally {
      if (prevStateEnv === undefined) delete process.env.GEMINI_BRIDGE_STATE_DIR
      else process.env.GEMINI_BRIDGE_STATE_DIR = prevStateEnv
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

function createRoutingHarness(config: Parameters<typeof saveConfig>[0] = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-mcp-route-'))
  const stateDir = path.join(tmp, 'state')
  const projDir = path.join(tmp, 'proj')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(projDir, { recursive: true })
  saveConfig(config, stateDir)

  const calls: string[] = []
  const appDriver: AppDriver = {
    async dispatch() {
      calls.push('app.dispatch')
      return { ok: true, convTitle: 'Bridge Slot 1' }
    },
    async poll() {
      calls.push('app.poll')
      return { reachable: true, busy: true, needsApproval: false }
    },
    async stopTask() {
      calls.push('app.stopTask')
      return true
    },
    async focusWindow() {
      calls.push('app.focusWindow')
      return { ok: true }
    },
  }
  const webDriver: WebDriver = {
    async dispatch() {
      calls.push('web.dispatch')
      return { ok: true, done: true, responseText: 'ok' }
    },
    async poll() {
      calls.push('web.poll')
      return { reachable: true, busy: false, done: true, responseText: 'ok' }
    },
    async stopTask() {
      calls.push('web.stopTask')
      return true
    },
  }

  // Fake clock: a full slot reports `busy` without a real one-second wait.
  let fakeNow = 1_000_000
  const orchestrator = new BridgeOrchestrator({
    stateDir,
    appDriver,
    webDriver,
    now: () => fakeNow,
    sleep: async (ms) => {
      fakeNow += ms
    },
  })
  const handle = createMcpHandler({
    orchestrator,
    stateDir,
    spawnPoller: () => {
      calls.push('spawnPoller')
      return process.pid
    },
  })

  return {
    projDir,
    stateDir,
    dispatch: (args: Record<string, unknown>) =>
      handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'dispatch', arguments: { brief: '# 路由校验', background: true, ...args } },
      }),
    sideEffects: () => ({
      tasks: loadTasks(stateDir).length,
      heldSlots: loadSlots(stateDir).filter((s) => s.currentTaskId).length,
      calls: [...calls],
    }),
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

type DispatchResponse = Awaited<ReturnType<ReturnType<typeof createRoutingHarness>['dispatch']>>

function outcomeOf(resp: DispatchResponse): string {
  if (resp?.error) return `rpc ${resp.error.code}`
  const text = (resp?.result as { content: { text: string }[] }).content[0].text
  const failure = /^执行失败 \[(\w+)\]/.exec(text)
  if (failure) return failure[1]
  const p = JSON.parse(text) as { target: string; mode: string; status: string; overflowed_from_app: boolean }
  return `${p.target}/${p.mode}/${p.status}${p.overflowed_from_app ? ' overflowed' : ''}`
}

const NO_SIDE_EFFECTS = { tasks: 0, heldSlots: 0, calls: [] }

test('MCP dispatch rejects a non-boolean allow_web_fallback before touching any state', async () => {
  const observed: unknown[] = []
  const expected: unknown[] = []
  for (const value of ['false', 'true', 0, 1, '', {}]) {
    const h = createRoutingHarness()
    try {
      const resp = await h.dispatch({ dir: h.projDir, allow_web_fallback: value })
      observed.push({
        value,
        outcome: outcomeOf(resp),
        namesParam: /allow_web_fallback/.test(resp?.error?.message ?? ''),
        ...h.sideEffects(),
      })
      expected.push({ value, outcome: 'rpc -32602', namesParam: true, ...NO_SIDE_EFFECTS })
    } finally {
      h.cleanup()
    }
  }
  assert.deepEqual(observed, expected)
})

test('MCP dispatch honours boolean, null and omitted allow_web_fallback when App slots are full', async () => {
  const cases: [label: string, extra: Record<string, unknown>, expected: string][] = [
    ['true', { allow_web_fallback: true }, 'web/readonly_text/done overflowed'],
    ['false', { allow_web_fallback: false }, 'busy'],
    ['null', { allow_web_fallback: null }, 'busy'],
    ['omitted', {}, 'busy'],
    ['true with explicit target=app', { allow_web_fallback: true, target: 'app' }, 'busy'],
  ]
  const observed: [string, string][] = []
  for (const [label, extra] of cases) {
    const h = createRoutingHarness({ maxAppSlots: 1, queueTimeoutSec: 1 })
    try {
      assert.equal(outcomeOf(await h.dispatch({ dir: h.projDir })), 'app/workspace/running')
      observed.push([label, outcomeOf(await h.dispatch({ dir: h.projDir, ...extra }))])
    } finally {
      h.cleanup()
    }
  }
  assert.deepEqual(observed, cases.map(([label, , expected]) => [label, expected]))
})

test('MCP dispatch returns invalid_params for target=app with mode=web_task or readonly_text', async () => {
  const observed: unknown[] = []
  const expected: unknown[] = []
  for (const mode of ['web_task', 'readonly_text']) {
    for (const withDir of [true, false]) {
      for (const webEnabled of [true, false]) {
        const h = createRoutingHarness({ webEnabled })
        try {
          const resp = await h.dispatch({ target: 'app', mode, ...(withDir ? { dir: h.projDir } : {}) })
          const message = resp?.error?.message ?? ''
          const label = { mode, withDir, webEnabled }
          observed.push({
            ...label,
            outcome: outcomeOf(resp),
            namesBothParams: message.includes('target=app') && message.includes(`mode=${mode}`),
            ...h.sideEffects(),
          })
          expected.push({ ...label, outcome: 'rpc -32602', namesBothParams: true, ...NO_SIDE_EFFECTS })
        } finally {
          h.cleanup()
        }
      }
    }
  }
  assert.deepEqual(observed, expected)
})

test('MCP dispatch still reports missing_dir for target=app without dir', async () => {
  for (const extra of [{}, { mode: 'workspace' }]) {
    const h = createRoutingHarness()
    try {
      assert.equal(outcomeOf(await h.dispatch({ target: 'app', ...extra })), 'missing_dir')
      assert.deepEqual(h.sideEffects(), NO_SIDE_EFFECTS)
    } finally {
      h.cleanup()
    }
  }
})

test('MCP dispatch refuses a readonly_text task with dir while the web carrier is off, without side effects', async () => {
  for (const extra of [{}, { target: 'auto' }, { allow_web_fallback: true }]) {
    const h = createRoutingHarness({ webEnabled: false })
    try {
      const resp = await h.dispatch({ dir: h.projDir, mode: 'readonly_text', ...extra })
      assert.equal(outcomeOf(resp), 'web_disabled')
      assert.deepEqual(h.sideEffects(), NO_SIDE_EFFECTS)
    } finally {
      h.cleanup()
    }
  }
})

test('CLI dispatch returns invalid_params for conflicting target and mode', async (t) => {
  // runCli builds real drivers, so stub them: a regression must never reach Gemini.
  // dispatch fails on purpose so that no detached _poll process is ever spawned.
  const calls: string[] = []
  const stub = (name: string) => async () => {
    calls.push(name)
    return { ok: false, error: 'stubbed driver' }
  }
  for (const method of ['dispatch', 'poll', 'stopTask'] as const) {
    t.mock.method(GeminiAppDriver.prototype, method, stub(`app.${method}`))
    t.mock.method(GeminiWebDriver.prototype, method, stub(`web.${method}`))
  }

  const h = createRoutingHarness()
  const prevStateEnv = process.env.GEMINI_BRIDGE_STATE_DIR
  process.env.GEMINI_BRIDGE_STATE_DIR = h.stateDir
  let stderr = ''
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  })
  try {
    const observed: [string, number, boolean][] = []
    for (const mode of ['web_task', 'readonly_text']) {
      stderr = ''
      const code = await runCli([
        'dispatch', '--brief-text', 'x', '--dir', h.projDir, '--target', 'app', '--mode', mode,
      ])
      observed.push([mode, code, stderr.includes('[invalid_params]') && stderr.includes(`mode=${mode}`)])
    }
    assert.deepEqual(observed, [
      ['web_task', 2, true],
      ['readonly_text', 2, true],
    ])
    assert.deepEqual({ ...h.sideEffects(), calls }, NO_SIDE_EFFECTS)
  } finally {
    if (prevStateEnv === undefined) delete process.env.GEMINI_BRIDGE_STATE_DIR
    else process.env.GEMINI_BRIDGE_STATE_DIR = prevStateEnv
    h.cleanup()
  }
})
