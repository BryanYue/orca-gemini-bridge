import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli/gemini-bridge.ts'
import { createMcpHandler } from '../src/cli/mcp-server.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { loadSlots } from '../src/core/store.ts'
import type { AppDriver, WebDriver } from '../src/drivers/driver.ts'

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
