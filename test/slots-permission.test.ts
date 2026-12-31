import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli/gemini-bridge.ts'
import { saveConfig } from '../src/core/config.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { ensureSlots, loadSlots, loadTask, saveSlots, saveTask } from '../src/core/store.ts'
import type { BridgeConfig, PermissionLevel, SlotRecord, TaskRecord } from '../src/core/types.ts'
import type { AppDriver, AppPrepareSlotOutput } from '../src/drivers/driver.ts'
import { GeminiAppDriver } from '../src/drivers/gemini-app-driver.ts'
import { parseTreeText } from '../src/drivers/orca-computer.ts'
import { withStateSandbox } from './support/sandbox.ts'
import './support/on-macos.ts'

// Larger than any real pid, so the lease counts as dead.
const DEAD_PID = 2 ** 30

function createEnv(options: {
  config?: Partial<BridgeConfig>
  driver?: Partial<AppDriver>
  onNow?: (stateDir: string) => void
  stateDir?: string
}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-slots-'))
  const stateDir = options.stateDir ?? path.join(tmp, 'state')
  const projectDir = path.join(tmp, 'project')
  mkdirSync(projectDir, { recursive: true })
  saveConfig({ maxAppSlots: 3, maxWebSlots: 1, queueTimeoutSec: 1, ...options.config }, stateDir)

  let now = 1_000_000
  const dispatched: PermissionLevel[] = []
  const polled: PermissionLevel[] = []
  const orch = new BridgeOrchestrator({
    stateDir,
    now: () => {
      options.onNow?.(stateDir)
      return now
    },
    sleep: async (ms) => {
      now += ms
    },
    appDriver: {
      async dispatch(input) {
        dispatched.push(input.permission)
        return { ok: true, convTitle: 'Task Chat' }
      },
      async poll(_slot, permission) {
        polled.push(permission)
        return { reachable: true, busy: true, needsApproval: false }
      },
      stopTask: async () => true,
      focusWindow: async () => ({ ok: true }),
      ...options.driver,
    },
    webDriver: {
      dispatch: async () => assert.fail('no web dispatch expected'),
      poll: async () => assert.fail('no web poll expected'),
      stopTask: async () => assert.fail('no web stop expected'),
    },
  })
  return {
    orch,
    stateDir,
    projectDir,
    mountDir: realpathSync.native(projectDir),
    dispatched,
    polled,
    slot: (id: string) => structuredClone(loadSlots(stateDir).find((s) => s.id === id)!),
    start: (permissionCap: PermissionLevel | null = null) =>
      orch.startTask({ briefText: '任务', projectDir, permissionCap }),
    async finishRound(task: TaskRecord) {
      writeFileSync(task.resultPath, 'ok\nDONE\n', 'utf8')
      assert.equal((await orch.pollOnce(task.id))?.status, 'done')
    },
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

type Env = ReturnType<typeof createEnv>

/** Stores app slots in the given states before the command runs. */
function seedSlots(env: Env, patches: Record<string, Partial<SlotRecord>>): void {
  const slots = ensureSlots(saveConfig({}, env.stateDir), env.stateDir)
  for (const [id, patch] of Object.entries(patches)) {
    Object.assign(slots.find((s) => s.id === id)!, patch)
  }
  saveSlots(slots, env.stateDir)
}

const prepared = (env: Env, index: number) => ({
  status: 'idle',
  convTitle: `Bridge Slot ${index}`,
  mountDir: env.mountDir,
  currentTaskId: null,
  lastError: null,
})

const pick = (slot: SlotRecord) => ({
  status: slot.status,
  convTitle: slot.convTitle,
  mountDir: slot.mountDir,
  currentTaskId: slot.currentTaskId,
  lastError: slot.lastError,
})

for (const outcome of ['succeeds', 'fails'] as const) {
  test(`prepareAppSlots leaves a slot alone when a task takes it while the UI step ${outcome}`, async () => {
    const taken: { task?: TaskRecord; slot?: SlotRecord } = {}
    const uiCalls: number[] = []
    const env: Env = createEnv({
      driver: {
        async prepareSlot(index): Promise<AppPrepareSlotOutput> {
          uiCalls.push(index)
          if (index === 1) {
            taken.task = structuredClone(await env.start())
            taken.slot = env.slot('app-1')
          }
          return outcome === 'succeeds' || index !== 1
            ? { ok: true, convTitle: `Bridge Slot ${index}` }
            : { ok: false, error: '请先手动挂载目录' }
        },
      },
    })
    try {
      const run = env.orch.prepareAppSlots({ mountDir: env.projectDir })
      if (outcome === 'succeeds') {
        const slots = await run
        assert.deepEqual(slots.map((s) => [s.id, s.status, s.currentTaskId]), [
          ['app-1', 'busy', taken.task?.id],
          ['app-2', 'idle', null],
          ['app-3', 'idle', null],
        ])
        assert.deepEqual(uiCalls, [1, 2, 3])
        assert.deepEqual(pick(env.slot('app-2')), prepared(env, 2))
      } else {
        await assert.rejects(run, { code: 'prepare_slot_failed', message: '请先手动挂载目录' })
        assert.deepEqual(uiCalls, [1])
      }
      assert.deepEqual([taken.slot?.status, taken.slot?.leasePid], ['busy', process.pid])
      assert.deepEqual(env.slot('app-1'), taken.slot)
      assert.deepEqual(loadTask(taken.task!.id, env.stateDir), taken.task)
    } finally {
      env.cleanup()
    }
  })
}

test('prepareAppSlots never drives the UI for a slot in use and still prepares the free ones', async () => {
  const uiCalls: number[] = []
  const env = createEnv({
    config: { maxAppSlots: 5 },
    driver: {
      async prepareSlot(index) {
        uiCalls.push(index)
        return { ok: true, convTitle: `Bridge Slot ${index}` }
      },
    },
  })
  try {
    const running = await env.start()
    const waiting = await env.start()
    const cancelling = await env.start()
    seedSlots(env, { 'app-2': { status: 'needs_approval' } })
    saveTask({ ...waiting, status: 'needs_approval' }, env.stateDir)
    // cancel() marks the task first and keeps the slot until stopTask has returned.
    saveTask({ ...cancelling, status: 'cancelled' }, env.stateDir)
    const before = ['app-1', 'app-2', 'app-3'].map(env.slot)
    assert.deepEqual(before.map((s) => [s.status, s.currentTaskId]), [
      ['busy', running.id],
      ['needs_approval', waiting.id],
      ['busy', cancelling.id],
    ])

    const result = await env.orch.prepareAppSlots({ mountDir: env.projectDir })
    assert.deepEqual(uiCalls, [4, 5])
    assert.deepEqual(['app-1', 'app-2', 'app-3'].map(env.slot), before)
    assert.deepEqual(result, ['app-1', 'app-2', 'app-3', 'app-4', 'app-5'].map(env.slot))
    assert.deepEqual(pick(env.slot('app-4')), prepared(env, 4))
    assert.deepEqual(pick(env.slot('app-5')), prepared(env, 5))
  } finally {
    env.cleanup()
  }
})

test('prepareAppSlots trusts an active owner even when the slot status says idle', async () => {
  const env = createEnv({ driver: { prepareSlot: async () => ({ ok: true }) } })
  try {
    // Older versions left this behind: status overwritten, task still running.
    const task = await env.start()
    seedSlots(env, { 'app-1': { status: 'idle' } })
    const before = env.slot('app-1')
    await env.orch.prepareAppSlots({ mountDir: env.projectDir, count: 1 })
    assert.deepEqual(env.slot('app-1'), before)
    assert.equal(before.currentTaskId, task.id)
  } finally {
    env.cleanup()
  }
})

test('prepareAppSlots still prepares idle, uninitialized, error and dead-lease slots', async () => {
  const env = createEnv({
    config: { maxAppSlots: 4 },
    driver: { prepareSlot: async (index) => ({ ok: true, convTitle: `Bridge Slot ${index}` }) },
  })
  try {
    const orphan = await env.start()
    saveTask({ ...orphan, workerPid: DEAD_PID }, env.stateDir)
    seedSlots(env, {
      'app-1': { leasePid: DEAD_PID },
      'app-2': { status: 'uninitialized' },
      'app-3': { status: 'error', lastError: '初始化槽位失败' },
    })
    const result = await env.orch.prepareAppSlots({ mountDir: env.projectDir })
    assert.deepEqual(result.map(pick), [1, 2, 3, 4].map((index) => prepared(env, index)))
    assert.deepEqual(result, ['app-1', 'app-2', 'app-3', 'app-4'].map(env.slot))
    assert.equal(loadTask(orphan.id, env.stateDir)?.reason, 'worker_exited')
  } finally {
    env.cleanup()
  }
})

test('prepareAppSlots marks a free slot error when its UI step fails, then stops', async () => {
  const uiCalls: number[] = []
  const env = createEnv({
    driver: {
      async prepareSlot(index) {
        uiCalls.push(index)
        return index === 2 ? { ok: false, error: '未找到对话' } : { ok: true, convTitle: `Bridge Slot ${index}` }
      },
    },
  })
  try {
    await assert.rejects(env.orch.prepareAppSlots({ mountDir: env.projectDir }), { code: 'prepare_slot_failed' })
    assert.deepEqual(uiCalls, [1, 2])
    assert.deepEqual(['app-1', 'app-2', 'app-3'].map((id) => [env.slot(id).status, env.slot(id).lastError]), [
      ['idle', null],
      ['error', '未找到对话'],
      ['idle', null],
    ])
  } finally {
    env.cleanup()
  }
})

test('prepareAppSlots without a UI step also skips slots in use', async () => {
  const env = createEnv({})
  try {
    await env.start()
    const before = env.slot('app-1')
    await env.orch.prepareAppSlots({ mountDir: env.projectDir })
    assert.deepEqual(env.slot('app-1'), before)
    assert.deepEqual([2, 3].map((index) => pick(env.slot(`app-${index}`))), [prepared(env, 2), prepared(env, 3)])
  } finally {
    env.cleanup()
  }
})

test('CLI prepare-slots says which slots were skipped and which task holds them', async (t) => {
  await withStateSandbox(async (stateDir) => {
    const env = createEnv({ stateDir, config: { maxAppSlots: 2 } })
    // runCli builds the real driver: stub its UI step so a regression can never reach Gemini.app.
    t.mock.method(GeminiAppDriver.prototype, 'prepareSlot', async (index: number) => ({
      ok: true,
      convTitle: `Bridge Slot ${index}`,
    }))
    // The test runner reports over stdout in binary frames; only the CLI writes strings.
    const passThrough = process.stdout.write.bind(process.stdout)
    let stdout = ''
    t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array, ...rest: []) => {
      if (typeof chunk !== 'string') return passThrough(chunk, ...rest)
      stdout += chunk
      return true
    })
    try {
      const task = await env.start()
      assert.equal(await runCli(['prepare-slots', '--dir', env.projectDir]), 0)
      assert.equal(
        stdout,
        `- app-1: busy，正被任务 ${task.id} 占用，已跳过\n✓ app-2: idle (Bridge Slot 2) -> ${env.mountDir}\n`,
      )
      stdout = ''
      assert.equal(await runCli(['prepare-slots', '--dir', env.projectDir, '--json']), 0)
      assert.deepEqual(JSON.parse(stdout), { ok: true, slots: [env.slot('app-1'), env.slot('app-2')] })
    } finally {
      env.cleanup()
    }
  })
})

for (const [language, text] of [
  ['zh', /^- app-1: error，已跳过：.*Gemini.*还在.*orca-gemini-bridge slots --release app-1$/],
  ['en', /^- app-1: error, skipped: Gemini may still .*orca-gemini-bridge slots --release app-1$/],
] as const) {
  test(`CLI prepare-slots says which slot has to be released by hand, why and how (${language})`, async (t) => {
    await withStateSandbox(async (stateDir) => {
      const env = createEnv({
        stateDir,
        config: { maxAppSlots: 2, language },
        driver: { stopTask: async () => false },
      })
      t.mock.method(GeminiAppDriver.prototype, 'prepareSlot', async (index: number) => ({
        ok: true,
        convTitle: `Bridge Slot ${index}`,
      }))
      const passThrough = process.stdout.write.bind(process.stdout)
      let stdout = ''
      t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array, ...rest: []) => {
        if (typeof chunk !== 'string') return passThrough(chunk, ...rest)
        stdout += chunk
        return true
      })
      try {
        await env.orch.cancel((await env.start()).id)
        const held = env.slot('app-1')
        assert.equal(await runCli(['prepare-slots', '--dir', env.projectDir]), 0)
        const lines = stdout.trimEnd().split('\n')
        assert.match(lines[0], text)
        assert.deepEqual(lines.slice(1), [`✓ app-2: idle (Bridge Slot 2) -> ${env.mountDir}`])
        stdout = ''
        assert.equal(await runCli(['prepare-slots', '--dir', env.projectDir, '--json']), 0)
        assert.deepEqual(JSON.parse(stdout), { ok: true, slots: [held, env.slot('app-2')] })
      } finally {
        env.cleanup()
      }
    })
  })
}

const LEVELS = { a: 'ask', s: 'safe_auto', f: 'full_access' } as const
type Level = keyof typeof LEVELS

// global, previous round, this request -> effective, clamped. Written out by hand on purpose.
// clamped means: lower than the current setting allows, or lower than this request asked for.
const FOLLOWUP_TABLE = `
  a a a -> a no    s a a -> a yes   f a a -> a yes
  a a s -> a yes   s a s -> a yes   f a s -> a yes
  a a f -> a yes   s a f -> a yes   f a f -> a yes
  a s a -> a no    s s a -> a yes   f s a -> a yes
  a s s -> a yes   s s s -> s no    f s s -> s yes
  a s f -> a yes   s s f -> s yes   f s f -> s yes
  a f a -> a no    s f a -> a yes   f f a -> a yes
  a f s -> a yes   s f s -> s no    f f s -> s yes
  a f f -> a yes   s f f -> s yes   f f f -> f no
`

test('a followup runs at the lowest of the setting, the previous round and the request, and polling keeps it', async () => {
  const rows = [...FOLLOWUP_TABLE.matchAll(/([asf]) ([asf]) ([asf]) -> ([asf]) (yes|no)/g)]
  assert.equal(new Set(rows.map((row) => row.slice(1, 4).join(''))).size, 27)
  const observed: string[] = []
  const expected: string[] = []
  for (const cells of rows) {
    const [, global, prior, request, effective] = cells as unknown as [string, ...Level[]]
    const env = createEnv({ config: { defaultPermission: LEVELS[prior] } })
    try {
      const first = await env.start()
      await env.finishRound(first)
      saveConfig({ defaultPermission: LEVELS[global] }, env.stateDir)

      const started = await env.orch.startFollowup({
        taskId: first.id,
        text: '追问',
        permissionCap: LEVELS[request],
      })
      const atStart = [env.dispatched[1], started.permissionEffective, started.permissionClamped]
      const polledTask = await env.orch.pollOnce(first.id)
      const atPoll = [env.polled[0], polledTask?.permissionEffective, polledTask?.permissionClamped]

      const row = `${global} ${prior} ${request}`
      const want = [LEVELS[effective], LEVELS[effective], cells[5] === 'yes']
      observed.push(`${row} -> ${atStart} | ${atPoll}`)
      expected.push(`${row} -> ${want} | ${want}`)
    } finally {
      env.cleanup()
    }
  }
  assert.deepEqual(observed, expected)
})

test('a followup without its own cap keeps the previous level and says so', async () => {
  const cases: Array<[prior: Level, global: Level, effective: Level, clamped: boolean]> = [
    ['a', 'f', 'a', true],
    ['s', 'f', 's', true],
    ['f', 'f', 'f', false],
    ['a', 'a', 'a', false],
    // The user lowered the setting: that is the setting itself, not a clamp.
    ['f', 'a', 'a', false],
  ]
  for (const [prior, global, effective, clamped] of cases) {
    const env = createEnv({ config: { defaultPermission: LEVELS[prior] } })
    try {
      const first = await env.start()
      await env.finishRound(first)
      saveConfig({ defaultPermission: LEVELS[global] }, env.stateDir)
      const task = await env.orch.startFollowup({ taskId: first.id, text: '追问' })
      const polled = await env.orch.pollOnce(first.id)
      for (const seen of [task, polled!]) {
        assert.deepEqual(
          [seen.permissionEffective, seen.permissionClamped],
          [LEVELS[effective], clamped],
          `${prior} -> ${global}`,
        )
      }
    } finally {
      env.cleanup()
    }
  }
})

test('permission only goes down across followup rounds, even while the setting is raised mid-round', async () => {
  const env = createEnv({ config: { defaultPermission: 'full_access' } })
  try {
    const setting = (level: Level) => saveConfig({ defaultPermission: LEVELS[level] }, env.stateDir)
    const task = await env.start()
    assert.equal(task.permissionEffective, 'full_access')
    await env.finishRound(task)

    // setting at start, request, then the level seen at start and after the setting is raised to full_access
    const rounds: Array<[Level, Level | null, Level, Level]> = [
      ['f', 's', 's', 's'],
      ['a', 'f', 'a', 's'],
      ['f', 'f', 's', 's'],
      ['f', 'a', 'a', 'a'],
      ['f', null, 'a', 'a'],
      ['f', 'f', 'a', 'a'],
    ]
    for (const [i, [start, request, atStart, raised]] of rounds.entries()) {
      setting(start)
      const round = await env.orch.startFollowup({
        taskId: task.id,
        text: `追问 ${i + 1}`,
        permissionCap: request ? LEVELS[request] : null,
      })
      assert.equal(env.dispatched.at(-1), LEVELS[atStart], `round ${i + 1} dispatch`)
      await env.orch.pollOnce(task.id)
      assert.equal(env.polled.at(-1), LEVELS[atStart], `round ${i + 1} first poll`)
      setting('f')
      for (let poll = 0; poll < 3; poll++) {
        const seen = await env.orch.pollOnce(task.id)
        assert.equal(env.polled.at(-1), LEVELS[raised], `round ${i + 1} raised`)
        assert.deepEqual([seen?.permissionEffective, seen?.permissionClamped], [LEVELS[raised], true])
      }
      await env.finishRound(round)
    }
  } finally {
    env.cleanup()
  }
})

test('a followup is never stored as running with the previous round’s higher permission', async () => {
  const seen: Array<[PermissionLevel, PermissionLevel | null]> = []
  let watching: string | null = null
  const env = createEnv({
    config: { defaultPermission: 'full_access' },
    onNow: (stateDir) => {
      const task = watching ? loadTask(watching, stateDir) : null
      if (task?.status === 'running') seen.push([task.permissionEffective, task.permissionRequested])
    },
  })
  try {
    const first = await env.start()
    await env.finishRound(first)
    watching = first.id
    await env.orch.startFollowup({ taskId: first.id, text: '追问', permissionCap: 'ask' })
    assert.ok(seen.length > 0)
    for (const pair of seen) assert.deepEqual(pair, ['ask', 'ask'])
  } finally {
    env.cleanup()
  }
})

test('a followup that throws gives the task back its previous permission', async () => {
  let failing = false
  const env = createEnv({
    config: { defaultPermission: 'safe_auto' },
    driver: {
      dispatch: async () => {
        if (failing) throw new Error('driver crashed')
        return { ok: true, convTitle: 'Task Chat' }
      },
    },
  })
  try {
    const first = await env.start()
    await env.finishRound(first)
    const before = loadTask(first.id, env.stateDir)!
    failing = true
    await assert.rejects(
      env.orch.startFollowup({ taskId: first.id, text: '追问', permissionCap: 'ask' }),
      /driver crashed/,
    )
    const { updatedAt: _a, ...after } = loadTask(first.id, env.stateDir)!
    const { updatedAt: _b, ...expected } = before
    assert.deepEqual(after, expected)
  } finally {
    env.cleanup()
  }
})

test('full_access clicks a confirmation card, but not in a followup held at ask', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-card-'))
  const stateDir = path.join(tmp, 'state')
  mkdirSync(stateDir, { recursive: true })
  let taskId = ''
  // The driver recognises its own conversation by the task folder named in the first message.
  const treeText = () =>
    [
      '0 standard window Gemini - Task Chat',
      `\t1 heading 读 .gemini-bridge/${taskId}/brief.md`,
      '\t2 container 要运行 “run_command” 吗？',
      '\t\t3 text 要运行 “run_command” 吗？',
      '\t\t4 button 不允许',
      '\t\t5 button 允许',
    ].join('\n')
  const clicks: number[] = []
  const driver = new GeminiAppDriver({
    stateDir,
    sleep: async () => {},
    computer: {
      launchAppBackground: async () => ({ ok: true, delivery: 'background' }),
      launchAppActivate: async () => ({ ok: true }),
      getAppState: async () => ({
        ok: true,
        snapshot: {
          snapshotId: 'card',
          windowTitle: 'Gemini - Task Chat',
          windowId: 1,
          pid: 1,
          bundleId: 'com.google.GeminiMacOS',
          focusedElementId: null,
          disabledIndexes: new Set<number>(),
          treeText: treeText(),
          nodes: parseTreeText(treeText()),
        },
      }),
      click: async (_app, index) => {
        clicks.push(index)
        return { ok: true, delivery: 'background' }
      },
      setValue: async () => ({ ok: true }),
    },
  })
  const env = createEnv({
    stateDir,
    config: { defaultPermission: 'full_access' },
    driver: { poll: (slot, permission, projectDir) => driver.poll(slot, permission, projectDir) },
  })
  try {
    const free = await env.start()
    taskId = free.id
    assert.equal((await env.orch.pollOnce(free.id))?.status, 'running')
    assert.deepEqual(clicks, [5])

    clicks.length = 0
    const held = await env.start('ask')
    taskId = held.id
    await env.finishRound(held)
    await env.orch.startFollowup({ taskId: held.id, text: '追问', permissionCap: 'full_access' })
    for (let poll = 0; poll < 3; poll++) {
      const task = await env.orch.pollOnce(held.id)
      assert.deepEqual([task?.status, task?.permissionEffective], ['needs_approval', 'ask'])
    }
    assert.deepEqual(clicks, [])
  } finally {
    env.cleanup()
    rmSync(tmp, { recursive: true, force: true })
  }
})
