import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { runCli } from '../src/cli/gemini-bridge.ts'
import { createMcpHandler, MAX_WAIT_SECONDS, mcpTools } from '../src/cli/mcp-server.ts'
import { saveConfig } from '../src/core/config.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { getSlotsPath, getTaskPath } from '../src/core/paths.ts'
import { loadTask, saveSlots, saveTask } from '../src/core/store.ts'
import type { TaskRecord, TaskStatus } from '../src/core/types.ts'
import { withStateSandbox } from './support/sandbox.ts'

/** No process has this pid, so it stands for a poller that died. */
const DEAD_PID = 2 ** 31 - 2

type Timeline = [atSeconds: number, change: () => void][]

/**
 * Runs `run` with `setTimeout` and `Date` faked, making each change in `timeline` when its time comes.
 * Nothing sleeps for real; `seconds` is how long `run` believes it took.
 */
async function onFakeClock<T>(t: TestContext, run: () => Promise<T>, timeline: Timeline = []) {
  const start = 1_000_000
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start })
  try {
    let settled = false
    const result = run().finally(() => {
      settled = true
    })
    // Awaited below; this only keeps an early rejection from being reported as unhandled.
    result.catch(() => {})
    const pending = [...timeline]
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve))
      if (settled) break
      const seconds = (Date.now() - start) / 1000
      while (pending.length && pending[0][0] <= seconds) pending.shift()![1]()
      assert.ok(seconds < 7200, 'still waiting after two fake hours')
      t.mock.timers.tick(250)
    }
    return { value: await result, seconds: (Date.now() - start) / 1000 }
  } finally {
    t.mock.timers.reset()
  }
}

async function cli(t: TestContext, argv: string[]) {
  const written = { stdout: '', stderr: '' }
  const mocks = (['stdout', 'stderr'] as const).map((name) => {
    const passThrough = process[name].write.bind(process[name])
    // The test runner reports over stdout in binary frames; only the CLI writes strings.
    return t.mock.method(process[name], 'write', (chunk: string | Uint8Array, ...rest: []) => {
      if (typeof chunk !== 'string') return passThrough(chunk, ...rest)
      written[name] += chunk
      return true
    })
  })
  try {
    return { code: await runCli(argv), ...written }
  } finally {
    for (const mocked of mocks) mocked.mock.restore()
  }
}

function makeTask(stateDir: string, status: TaskStatus, over: Partial<TaskRecord> = {}): TaskRecord {
  const id = `t-${status}`
  const task: TaskRecord = {
    id, title: 'wait', target: 'web', mode: 'readonly_text', webMode: 'chat', status,
    projectDir: null, mountDir: null, slotId: 'web-1', convId: null, convTitle: null, taskSpaceName: null,
    briefPath: path.join(stateDir, 'brief.md'), resultPath: path.join(stateDir, 'result.md'),
    model: null, thinkingLevel: null, workType: null, caller: null,
    permissionRequested: null, permissionEffective: 'ask', permissionClamped: false,
    createdAt: 1, updatedAt: 1, startedAt: 1, finishedAt: null,
    approvalRequiredAt: null, approvalPrompt: null, approvalReason: null,
    error: null, reason: null, maybeSent: false, workerPid: process.pid,
    followups: [], resultPreview: '', overflowedFromApp: false, routedReason: 'test',
    ...over,
  }
  saveTask(task, stateDir)
  return task
}

/** The slot a running task holds, leased by `pid`. */
function holdSlot(stateDir: string, taskId: string, pid: number): void {
  saveSlots(
    [{
      id: 'web-1', target: 'web', index: 1, status: 'busy', convTitle: null, convId: null, mountDir: null,
      taskSpaceName: null, currentTaskId: taskId, leasePid: pid, leaseStartedAt: 1, lastError: null, updatedAt: 1,
    }],
    stateDir,
  )
}

function change(stateDir: string, id: string, patch: Partial<TaskRecord>): () => void {
  return () => void saveTask({ ...loadTask(id, stateDir)!, ...patch }, stateDir)
}

const EXIT_CODES: Record<TaskStatus, number> = {
  done: 0, failed: 1, needs_approval: 3, cancelled: 4, queued: 124, running: 124,
}

test('wait: each of the six statuses has its own exit code, and a finished task returns at once', async (t) => {
  await withStateSandbox(async (stateDir) => {
    for (const [status, code] of Object.entries(EXIT_CODES) as [TaskStatus, number][]) {
      const task = makeTask(stateDir, status)
      const run = await onFakeClock(t, () => cli(t, ['wait', '--task-id', task.id, '--wait-seconds', '2', '--json']))
      assert.equal(run.value.code, code, status)
      assert.equal(JSON.parse(run.value.stdout).status, status)
      assert.equal(run.seconds, code === 124 ? 2 : 0, status)
    }
  })
})

test('wait: returns when a running task finishes, fails, is cancelled or asks for approval', async (t) => {
  await withStateSandbox(async (stateDir) => {
    for (const status of ['done', 'failed', 'cancelled', 'needs_approval'] as const) {
      const task = makeTask(stateDir, 'running')
      const run = await onFakeClock(
        t,
        () => cli(t, ['wait', '--task-id', task.id, '--json']),
        [[3, change(stateDir, task.id, { status })]],
      )
      assert.equal(run.value.code, EXIT_CODES[status], status)
      assert.equal(JSON.parse(run.value.stdout).status, status)
      assert.ok(run.seconds >= 3 && run.seconds <= 3.5, `${status} took ${run.seconds}s`)
      assert.equal(run.value.stderr, '')
    }
  })
})

test('wait: without --wait-seconds it waits past every other limit', async (t) => {
  await withStateSandbox(async (stateDir) => {
    const task = makeTask(stateDir, 'running')
    holdSlot(stateDir, task.id, process.pid)
    const run = await onFakeClock(
      t,
      () => cli(t, ['wait', '--task-id', task.id]),
      [[3600, change(stateDir, task.id, { status: 'done' })]],
    )
    assert.equal(run.value.code, 0)
    assert.ok(run.seconds >= 3600, `returned after ${run.seconds}s`)
  })
})

test('wait: --wait-seconds is not capped at 160, and running out changes nothing', async (t) => {
  await withStateSandbox(async (stateDir) => {
    const task = makeTask(stateDir, 'running')
    holdSlot(stateDir, task.id, process.pid)
    const stored = () => [readFileSync(getTaskPath(task.id, stateDir), 'utf8'), readFileSync(getSlotsPath(stateDir), 'utf8')]
    const before = stored()
    const run = await onFakeClock(t, () => cli(t, ['wait', '--task-id', task.id, '--wait-seconds', '600', '--json']))
    assert.equal(run.value.code, 124)
    assert.equal(run.seconds, 600)
    assert.equal(JSON.parse(run.value.stdout).status, 'running')
    assert.deepEqual(stored(), before)
  })
})

test('wait: a poller that died makes the task fail within seconds', async (t) => {
  await withStateSandbox(async (stateDir) => {
    const task = makeTask(stateDir, 'running')
    holdSlot(stateDir, task.id, process.pid)
    const die = () => {
      change(stateDir, task.id, { workerPid: DEAD_PID })()
      holdSlot(stateDir, task.id, DEAD_PID)
    }
    const run = await onFakeClock(t, () => cli(t, ['wait', '--task-id', task.id, '--json']), [[12, die]])
    assert.equal(run.value.code, 1)
    assert.equal(JSON.parse(run.value.stdout).reason, 'worker_exited')
    assert.ok(run.seconds >= 12 && run.seconds <= 17.5, `noticed after ${run.seconds}s`)
  })
})

test('wait: what it returns when time runs out is as fresh as status', async (t) => {
  await withStateSandbox(async (stateDir) => {
    const task = makeTask(stateDir, 'running')
    holdSlot(stateDir, task.id, process.pid)
    const die = () => {
      change(stateDir, task.id, { workerPid: DEAD_PID })()
      holdSlot(stateDir, task.id, DEAD_PID)
    }
    // Shorter than the interval between two looks for dead pollers.
    const argv = ['wait', '--task-id', task.id, '--wait-seconds', '3', '--json']
    const run = await onFakeClock(t, () => cli(t, argv), [[1, die]])
    assert.deepEqual([run.value.code, JSON.parse(run.value.stdout).reason], [1, 'worker_exited'])
  })
})

const NEW_ROUND = { zh: /已开始新一轮追问/, en: /new follow-up round/ }

for (const language of ['zh', 'en'] as const) {
  test(`wait, ${language}: a new round is not taken for the one that was waited for`, async (t) => {
    await withStateSandbox(async (stateDir) => {
      saveConfig({ language }, stateDir)
      // The new round may still be running, or be done by the time it is first seen.
      for (const status of ['running', 'done'] as const) {
        const task = makeTask(stateDir, 'running')
        const next = path.join(stateDir, 'next-result.md')
        const run = await onFakeClock(
          t,
          () => cli(t, ['wait', '--task-id', task.id, '--json']),
          [[2, change(stateDir, task.id, { resultPath: next, status })]],
        )
        const reply = JSON.parse(run.value.stdout)
        assert.equal(run.value.code, 1)
        assert.equal(reply.code, 'new_round')
        assert.match(reply.error, NEW_ROUND[language])
        assert.ok(reply.error.includes(task.resultPath) && !reply.error.includes(next), reply.error)
      }
    })
  })

  test(`wait, ${language}: bad parameters`, async (t) => {
    await withStateSandbox(async (stateDir) => {
      saveConfig({ language }, stateDir)
      makeTask(stateDir, 'done')
      const hint = language === 'en' ? /positive number/ : /需为正数/
      for (const bad of ['0', '-1', 'abc', 'Infinity']) {
        const run = await cli(t, ['wait', '--task-id', 't-done', '--wait-seconds', bad])
        assert.equal(run.code, 2, bad)
        assert.match(run.stderr, /\[invalid_params\]/)
        assert.match(run.stderr, hint)
      }
      const noId = await cli(t, ['wait'])
      assert.equal(noId.code, 2)
      assert.match(noId.stderr, language === 'en' ? /wait requires --task-id/ : /wait 需要 --task-id/)
      const unknown = await cli(t, ['wait', '--task-id', 'nope', '--json'])
      assert.deepEqual([unknown.code, JSON.parse(unknown.stdout).code], [1, 'task_not_found'])
    })
  })
}

test('wait: prints what status --task-id prints, with and without --json', async (t) => {
  await withStateSandbox(async (stateDir) => {
    const states: [TaskStatus, Partial<TaskRecord>][] = [
      ['done', {}],
      ['failed', { error: 'boom', reason: 'maybe_sent' }],
      ['needs_approval', { approvalPrompt: 'allow?', approvalRequiredAt: 5 }],
      ['running', {}],
    ]
    for (const [status, over] of states) {
      const task = makeTask(stateDir, status, over)
      for (const flags of [['--json'], []]) {
        const waited = await onFakeClock(t, () => cli(t, ['wait', '--task-id', task.id, '--wait-seconds', '1', ...flags]))
        const asked = await cli(t, ['status', '--task-id', task.id, ...flags])
        assert.equal(waited.value.stdout, asked.stdout, `${status} ${flags}`)
      }
    }
  })
})

test('--help lists wait', async (t) => {
  const run = await cli(t, ['--help'])
  assert.match(run.stdout, /wait[^\n]*\n\s+--task-id <ID> \[--wait-seconds <秒>\] \[--json\]/)
})

function mcpServer(stateDir: string) {
  const orchestrator = new BridgeOrchestrator({ stateDir, appDriver: {} as never, webDriver: {} as never })
  const handle = createMcpHandler({ orchestrator, stateDir })
  return (args: Record<string, unknown>) =>
    handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'status', arguments: args } })
}

function textOf(response: Awaited<ReturnType<ReturnType<typeof mcpServer>>>) {
  const result = response!.result as { isError?: boolean; content: { text: string }[] }
  return { isError: Boolean(result.isError), text: result.content[0].text }
}

test('MCP status: still immediate without wait_seconds, and waits with it', async (t) => {
  await withStateSandbox(async (stateDir) => {
    const status = mcpServer(stateDir)
    const task = makeTask(stateDir, 'running')
    for (const extra of [{}, { wait_seconds: null }, { wait_seconds: '' }]) {
      const run = await onFakeClock(t, () => status({ task_id: task.id, ...extra }))
      assert.equal(run.seconds, 0)
      assert.equal(JSON.parse(textOf(run.value).text).status, 'running')
    }

    const finished = await onFakeClock(
      t,
      () => status({ task_id: task.id, wait_seconds: 60 }),
      [[3, change(stateDir, task.id, { status: 'done' })]],
    )
    assert.ok(finished.seconds >= 3 && finished.seconds <= 3.5, `took ${finished.seconds}s`)
    // The same reply, byte for byte, as status without the wait.
    assert.deepEqual(finished.value, await status({ task_id: task.id }))

    makeTask(stateDir, 'running')
    const approval = await onFakeClock(
      t,
      () => status({ task_id: task.id, wait_seconds: 60 }),
      [[3, change(stateDir, task.id, { status: 'needs_approval' })]],
    )
    assert.equal(JSON.parse(textOf(approval.value).text).status, 'needs_approval')
    assert.deepEqual(approval.value, await status({ task_id: task.id }))
  })
})

test('MCP status: wait_seconds is capped like the other short waits', async (t) => {
  await withStateSandbox(async (stateDir) => {
    const status = mcpServer(stateDir)
    const task = makeTask(stateDir, 'running')
    const run = await onFakeClock(t, () => status({ task_id: task.id, wait_seconds: 9999 }))
    assert.equal(run.seconds, MAX_WAIT_SECONDS)
    assert.equal(textOf(run.value).isError, false)
    assert.equal(JSON.parse(textOf(run.value).text).status, 'running')
  })
})

test('MCP status: a task whose poller died comes back failed', async (t) => {
  await withStateSandbox(async (stateDir) => {
    const status = mcpServer(stateDir)
    const task = makeTask(stateDir, 'running')
    holdSlot(stateDir, task.id, process.pid)
    const run = await onFakeClock(t, () => status({ task_id: task.id, wait_seconds: 60 }), [
      [2, () => {
        change(stateDir, task.id, { workerPid: DEAD_PID })()
        holdSlot(stateDir, task.id, DEAD_PID)
      }],
    ])
    assert.equal(JSON.parse(textOf(run.value).text).reason, 'worker_exited')
    assert.ok(run.seconds <= 7.5, `noticed after ${run.seconds}s`)
  })
})

for (const language of ['zh', 'en'] as const) {
  test(`MCP status, ${language}: new round, bad parameters and unknown task`, async (t) => {
    await withStateSandbox(async (stateDir) => {
      saveConfig({ language }, stateDir)
      const status = mcpServer(stateDir)
      const task = makeTask(stateDir, 'running')

      const moved = await onFakeClock(
        t,
        () => status({ task_id: task.id, wait_seconds: 60 }),
        [[2, change(stateDir, task.id, { resultPath: path.join(stateDir, 'next-result.md'), status: 'done' })]],
      )
      assert.equal(textOf(moved.value).isError, true)
      assert.match(textOf(moved.value).text, NEW_ROUND[language])
      assert.ok(textOf(moved.value).text.includes(task.resultPath))

      const alone = await status({ wait_seconds: 5 })
      assert.equal(alone!.error?.code, -32602)
      assert.match(alone!.error!.message, language === 'en' ? /requires task_id/ : /需要同时传 task_id/)
      for (const bad of [0, -1, 'abc']) {
        assert.equal((await status({ task_id: task.id, wait_seconds: bad }))!.error?.code, -32602, String(bad))
      }
      assert.deepEqual(await status({ task_id: 'nope', wait_seconds: 5 }), await status({ task_id: 'nope' }))
    })
  })
}

test('MCP still has four tools, and status describes wait_seconds with its limit', () => {
  const tools = mcpTools('zh')
  assert.deepEqual(tools.map((tool) => tool.name), ['dispatch', 'followup', 'status', 'cancel'])
  const { wait_seconds } = tools[2].inputSchema.properties as { wait_seconds?: { description: string } }
  assert.ok(wait_seconds?.description.includes(String(MAX_WAIT_SECONDS)))
})
