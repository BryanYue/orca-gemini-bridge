import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli/gemini-bridge.ts'
import { saveConfig } from '../src/core/config.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { ensureSlots, loadSlots, loadTask, saveSlots } from '../src/core/store.ts'
import { PERMISSION_LEVELS, type PermissionLevel, type TaskRecord } from '../src/core/types.ts'
import { GeminiAppDriver } from '../src/drivers/gemini-app-driver.ts'
import { FakeGeminiApp, type FakeConversation } from './support/fake-gemini-app.ts'
import { withStateSandbox } from './support/sandbox.ts'

const TITLE = '整理项目待办'
/** The conversation the bridge opens for the task under test. */
const MINE = 'new-1'

const sent = (taskId: string) => `读 .gemini-bridge/${taskId}/brief.md 照做（工作目录 /Users/dev/demo-app）。`

const earlier = (name: string, patch: Partial<FakeConversation> = {}): FakeConversation => ({
  name,
  title: TITLE,
  sent: [sent(`20260101-080000-${name}`)],
  state: 'idle',
  folder: 'project',
  ...patch,
})

const unrelated = (count: number): FakeConversation[] =>
  Array.from({ length: count }, (_, i) => ({
    name: `chat-${i}`,
    title: `闲聊 ${i}`,
    sent: ['晚饭吃什么'],
    state: 'idle' as const,
  }))

function createEnv(permission: PermissionLevel, conversations: FakeConversation[], sharedStateDir?: string) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-title-'))
  const stateDir = sharedStateDir ?? path.join(tmp, 'state')
  const projectDir = path.join(tmp, 'project')
  mkdirSync(projectDir, { recursive: true })
  saveConfig({ defaultPermission: permission, maxAppSlots: 1, maxWebSlots: 1, queueTimeoutSec: 1 }, stateDir)
  const app = new FakeGeminiApp()
  app.conversations = conversations
  app.nextTitle = TITLE
  const driver = new GeminiAppDriver({ computer: app, sleep: async () => {}, stateDir })
  let now = 1_000_000
  const orch = new BridgeOrchestrator({
    stateDir,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    },
    appDriver: driver,
    webDriver: {
      dispatch: async () => assert.fail('no web dispatch expected'),
      poll: async () => assert.fail('no web poll expected'),
      stopTask: async () => assert.fail('no web stop expected'),
    },
  })
  const env = {
    app,
    driver,
    orch,
    stateDir,
    projectDir,
    slot: () => loadSlots(stateDir).find((s) => s.id === 'app-1')!,
    async start(): Promise<TaskRecord> {
      const task = await orch.startTask({ briefText: '任务', projectDir, target: 'app' })
      return task
    },
    async finish(task: TaskRecord): Promise<void> {
      writeFileSync(task.resultPath, 'ok\nDONE\n', 'utf8')
      assert.equal((await orch.pollOnce(task.id))?.status, 'done')
      app.conversation(MINE).state = 'idle'
    },
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
  return env
}

type Env = ReturnType<typeof createEnv>

/** What the window looks like when the bridge comes back to it. `found` is false when no conversation is the task's. */
const SCENES: Array<{ name: string; found: boolean; arrange: (app: FakeGeminiApp) => void }> = [
  {
    name: 'the earlier one is open',
    found: true,
    arrange: (app) => {
      app.open = app.conversation('old')
    },
  },
  {
    name: 'both are in the sidebar and neither is open',
    found: true,
    arrange: (app) => {
      app.open = app.conversation('chat-0')
    },
  },
  {
    name: 'the right one has to be scrolled to',
    found: true,
    arrange: (app) => {
      const mine = app.conversation(MINE)
      app.conversations = [...app.conversations.filter((c) => c !== mine), mine]
      app.open = app.conversation('old')
    },
  },
  {
    name: 'neither can be recognised',
    found: false,
    arrange: (app) => {
      app.conversations = [earlier('older', { state: 'waiting' }), ...app.conversations.filter((c) => c.name !== MINE)]
      app.open = app.conversation('chat-0')
    },
  },
]

async function inScene(
  scene: (typeof SCENES)[number],
  permission: PermissionLevel,
  oldState: FakeConversation['state'],
  run: (env: Env, task: TaskRecord) => Promise<void>,
  before?: (env: Env, task: TaskRecord) => Promise<void>,
): Promise<void> {
  // Under `ask` the card text tells the two apart; otherwise the folder is one that would be allowed automatically.
  const folder = permission === 'ask' ? 'elsewhere' : 'project'
  const env = createEnv(permission, [earlier('old', { state: oldState, folder }), ...unrelated(8)])
  try {
    const task = await env.start()
    assert.equal(task.status, 'running')
    assert.deepEqual([env.slot().convTitle, env.app.conversation(MINE).title], [TITLE, TITLE])
    env.app.conversation(MINE).folder = 'project'
    await before?.(env, task)
    scene.arrange(env.app)
    env.app.log.length = 0
    await run(env, task)
    assert.deepEqual(env.app.touchedOutside(MINE), [])
  } finally {
    env.cleanup()
  }
}

const waitForApproval = async (env: Env) => {
  env.app.conversation(MINE).state = 'waiting'
}

for (const scene of SCENES) {
  for (const oldState of ['idle', 'waiting', 'running'] as const) {
    const when = `when ${scene.name} (earlier one ${oldState})`

    for (const permission of PERMISSION_LEVELS) {
      test(`poll, ${permission}: only the task's own approval counts ${when}`, async () => {
        await inScene(
          scene,
          permission,
          oldState,
          async ({ app, orch, slot }, task) => {
            for (let round = 0; round < 3; round++) await orch.pollOnce(task.id)
            const polled = (await orch.pollOnce(task.id))!
            const presses = app.log.filter((entry) => !/^(open|scroll):/.test(entry))
            if (!scene.found) {
              assert.deepEqual([polled.status, polled.approvalPrompt, slot().status, presses], ['running', null, 'busy', []])
            } else if (permission === 'ask') {
              assert.deepEqual([polled.status, slot().status, presses], ['needs_approval', 'needs_approval', []])
              assert.match(polled.approvalPrompt ?? '', /要授予对“project”的访问权限吗/)
            } else {
              assert.deepEqual([polled.status, presses], ['running', [`allow:${MINE}`]])
            }
          },
          waitForApproval,
        )
      })
    }

    test(`cancel stops the task's own conversation or says it could not ${when}`, async () => {
      for (const state of ['waiting', 'running'] as const) {
        await inScene(
          scene,
          'full_access',
          oldState,
          async ({ app, orch, slot, stateDir }, task) => {
            const cancelled = await orch.cancel(task.id)
            assert.equal(cancelled.status, 'cancelled')
            assert.deepEqual(loadTask(task.id, stateDir), cancelled)
            const presses = app.log.filter((entry) => !/^(open|scroll):/.test(entry))
            if (scene.found) {
              assert.deepEqual(presses, [state === 'waiting' ? `deny:${MINE}` : `stop:${MINE}`])
              assert.equal(app.conversation(MINE).state, 'idle')
              assert.deepEqual([slot().status, slot().lastError, cancelled.error], ['idle', null, null])
            } else {
              assert.deepEqual(presses, [])
              assert.equal(slot().status, 'error')
              assert.match(slot().lastError ?? '', /未能确认停止/)
              assert.equal(cancelled.error, slot().lastError)
            }
          },
          async (env) => {
            env.app.conversation(MINE).state = state
          },
        )
      }
    })

    test(`followup is typed into the task's own conversation or not at all ${when}`, async () => {
      await inScene(
        scene,
        'full_access',
        oldState,
        async ({ app, orch, slot }, task) => {
          const asked = await orch.startFollowup({ taskId: task.id, text: '再补一条' })
          const presses = app.log.filter((entry) => !/^(open|scroll):/.test(entry))
          if (scene.found) {
            assert.equal(asked.status, 'running')
            assert.deepEqual(presses, [`write:${MINE}`, `send:${MINE}`])
            assert.equal(app.conversation(MINE).sent.length, 2)
          } else {
            assert.deepEqual([asked.status, asked.reason, asked.maybeSent], ['failed', 'dispatch_failed', false])
            assert.match(asked.error ?? '', new RegExp(`${TITLE}.*${task.id}`))
            assert.deepEqual([presses, slot().status], [[], 'idle'])
          }
        },
        (env, task) => env.finish(task),
      )
    })
  }
}

test('ask leaves the window alone while no conversation with the title waits for approval', async () => {
  await inScene(SCENES[1], 'ask', 'idle', async ({ app, orch }, task) => {
    assert.equal((await orch.pollOnce(task.id))?.status, 'running')
    assert.deepEqual(app.log, [])
  })
})

for (const [way, leave] of [
  ['another App task was sent', (env) => env.start()],
  ['prepare-slots ran', (env) => assert.rejects(env.orch.prepareAppSlots({ mountDir: env.projectDir }), /Bridge Slot 2/)],
  [
    'a task was sent to a Bridge Slot further down the sidebar',
    async (env) => {
      const slots = loadSlots(env.stateDir)
      slots.find((s) => s.id === 'app-2')!.convTitle = 'Bridge Slot 2'
      saveSlots(slots, env.stateDir)
      await env.start()
      assert.equal(env.app.open?.name, 'pin')
    },
  ],
] as Array<[string, (env: Env) => Promise<unknown>]>) {
  test(`ask reports the approval of a task the bridge itself moved away from: ${way}`, async () => {
    const pin = earlier('pin', { title: 'Bridge Slot 2' })
    const env = createEnv('ask', [earlier('old'), ...unrelated(8), pin])
    try {
      saveConfig({ maxAppSlots: 2 }, env.stateDir)
      const task = await env.start()
      env.app.conversation(MINE).state = 'waiting'
      env.app.nextTitle = '另一件事'
      await leave(env)
      assert.notEqual(env.app.open?.name, MINE)
      env.app.log.length = 0
      assert.equal((await env.orch.pollOnce(task.id))?.status, 'needs_approval')
      assert.deepEqual(env.app.touchedOutside(MINE), [])
    } finally {
      env.cleanup()
    }
  })
}

test('an approval read off the title alone says so when the bridge has used that title before', async () => {
  const cases = [
    { language: 'zh', repeated: true, prompt: '有同名对话在等授权，请到 Gemini 里确认是哪一个' },
    { language: 'en', repeated: true, prompt: 'A conversation with the same title is waiting for approval. Check in Gemini which one it is.' },
    { language: 'zh', repeated: false, prompt: `对话「${TITLE}」等待人工确认` },
    { language: 'en', repeated: false, prompt: `Conversation "${TITLE}" is waiting for manual approval` },
    // Two tasks in one Bridge Slot share the conversation, so its title does not repeat.
    { language: 'zh', repeated: true, pinned: true, prompt: '对话「Bridge Slot 1」等待人工确认' },
  ] as const
  for (const { language, repeated, prompt, ...rest } of cases) {
    const pinned = 'pinned' in rest
    const env = createEnv('ask', [...(pinned ? [earlier('pin', { title: 'Bridge Slot 1' })] : []), ...unrelated(8)])
    try {
      const slots = ensureSlots(saveConfig({ language }, env.stateDir), env.stateDir)
      if (pinned) slots.find((s) => s.id === 'app-1')!.convTitle = 'Bridge Slot 1'
      saveSlots(slots, env.stateDir)
      if (repeated) {
        const before = await env.start()
        writeFileSync(before.resultPath, 'ok\nDONE\n', 'utf8')
        assert.equal((await env.orch.pollOnce(before.id))?.status, 'done')
        env.app.open!.state = 'idle'
        // Out of sight: the sidebar shows one conversation with the title.
        if (!pinned) env.app.conversations.push(env.app.conversations.shift()!)
      } else {
        env.app.nextTitle = '另一件事'
        await env.finish(await env.start())
        env.app.nextTitle = TITLE
      }
      const task = await env.start()
      env.app.open!.state = 'waiting'
      env.app.open = env.app.conversation('chat-0')
      env.app.log.length = 0
      const polled = await env.orch.pollOnce(task.id)
      assert.deepEqual([polled?.status, polled?.approvalPrompt, env.app.log], ['needs_approval', prompt, []])
    } finally {
      env.cleanup()
    }
  }
})

test('unread output does not hide the conversation of the task', async () => {
  await inScene(
    SCENES[0],
    'ask',
    'idle',
    async ({ app, orch }, task) => {
      assert.equal((await orch.startFollowup({ taskId: task.id, text: '再补一条' })).status, 'running')
      assert.deepEqual(app.log, [`open:${MINE}`, `write:${MINE}`, `send:${MINE}`])
    },
    async (env, task) => {
      await env.finish(task)
      env.app.conversation(MINE).unread = true
    },
  )
})

test('a conversation that is still loading is given time before it is ruled out', async () => {
  await inScene(
    SCENES[1],
    'full_access',
    'idle',
    async ({ app, orch }, task) => {
      app.loadingReads = 3
      assert.equal((await orch.cancel(task.id)).error, null)
      assert.equal(app.log.at(-1), `deny:${MINE}`)
    },
    waitForApproval,
  )
})

test('a reply that quotes the task folder does not make the conversation the task\'s', async () => {
  const env = createEnv('full_access', unrelated(3))
  try {
    const task = await env.start()
    const quoting = env.app.conversation('chat-0')
    quoting.reply = `结果在 .gemini-bridge/${task.id}/brief.md 旁边`
    quoting.state = 'waiting'
    quoting.folder = 'project'
    env.app.open = quoting
    env.app.log.length = 0
    await env.orch.pollOnce(task.id)
    assert.deepEqual(env.app.log, [`open:${MINE}`])
  } finally {
    env.cleanup()
  }
})

for (const [what, onDeny] of [
  [
    'the conversation is gone',
    (app) => {
      app.conversations = app.conversations.filter((c) => c.name !== MINE)
      app.open = app.conversation('old')
    },
  ],
  [
    'the card is still there',
    (app) => {
      app.conversation(MINE).state = 'waiting'
    },
  ],
] as Array<[string, (app: FakeGeminiApp) => void]>) {
  test(`cancel does not claim a stop when ${what} after the card was refused`, async () => {
    const env = createEnv('ask', [earlier('old'), ...unrelated(3)])
    try {
      const task = await env.start()
      env.app.conversation(MINE).state = 'waiting'
      env.app.onDeny = () => onDeny(env.app)
      env.app.log.length = 0
      const cancelled = await env.orch.cancel(task.id)
      assert.match(cancelled.error ?? '', /未能确认停止/)
      assert.deepEqual([env.slot().status, env.slot().lastError], ['error', cancelled.error])
      assert.deepEqual(env.app.touchedOutside(MINE), [])
    } finally {
      env.cleanup()
    }
  })
}

test('CLI cancel only reports a stop that was confirmed', async (t) => {
  await withStateSandbox(async (stateDir) => {
    // The test runner reports over stdout in binary frames; only the CLI writes strings.
    const passThrough = process.stdout.write.bind(process.stdout)
    let stdout = ''
    t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array, ...rest: []) => {
      if (typeof chunk !== 'string') return passThrough(chunk, ...rest)
      stdout += chunk
      return true
    })
    // runCli builds the real driver: stub its UI step so a regression can never reach Gemini.app.
    let stopped = true
    t.mock.method(GeminiAppDriver.prototype, 'stopTask', async () => stopped)
    for (stopped of [true, false]) {
      const env = createEnv('ask', unrelated(3), stateDir)
      try {
        const task = await env.start()
        stdout = ''
        assert.equal(await runCli(['cancel', '--task-id', task.id]), 0)
        if (stopped) assert.equal(stdout, `已中止任务 ${task.id}\n`)
        else assert.match(stdout, /已取消，但不确定 Gemini 是否已停下：未能确认停止/)
        assert.equal(env.slot().status, stopped ? 'idle' : 'error')
      } finally {
        env.cleanup()
      }
    }
  })
})

test('focusWindow opens the task\'s own conversation and says when the title only led to others', async () => {
  for (const scene of SCENES) {
    await inScene(scene, 'ask', 'waiting', async ({ app, driver }, task) => {
      const res = await driver.focusWindow(task.convTitle, task.id)
      assert.equal(res.ok, scene.found, scene.name)
      if (scene.found) assert.equal(app.open?.name, MINE)
      else assert.match(res.error ?? '', new RegExp(`${TITLE}.*${task.id}`))
    })
  }
})

test('the first task in a Bridge Slot goes by its title, which must then be unique', async () => {
  for (const copies of [1, 2]) {
    const pinned = Array.from({ length: copies }, (_, i) => earlier(`pin-${i}`, { title: 'Bridge Slot 1' }))
    const env = createEnv('full_access', [...unrelated(2), ...pinned])
    try {
      const slots = ensureSlots(saveConfig({}, env.stateDir), env.stateDir)
      slots.find((s) => s.id === 'app-1')!.convTitle = 'Bridge Slot 1'
      saveSlots(slots, env.stateDir)

      const task = await env.start()
      if (copies === 1) {
        assert.equal(task.status, 'running')
        assert.deepEqual(env.app.log, ['open:pin-0', 'write:pin-0', 'send:pin-0'])
        // From here on the task id decides, also when somebody adds a second conversation with the title.
        env.app.conversation('pin-0').state = 'waiting'
        env.app.conversation('pin-0').folder = 'project'
        env.app.conversations.push(earlier('copy', { title: 'Bridge Slot 1', state: 'waiting' }))
        env.app.open = env.app.conversation('copy')
        await env.orch.pollOnce(task.id)
        assert.deepEqual(env.app.touchedOutside('pin-0'), [])
        assert.equal(env.app.log.at(-1), 'allow:pin-0')
      } else {
        assert.deepEqual([task.status, task.reason, env.app.log], ['failed', 'dispatch_failed', []])
        assert.match(task.error ?? '', /2 条.*Bridge Slot 1/)
        assert.deepEqual([env.slot().status, env.slot().convTitle], ['idle', 'Bridge Slot 1'])
      }
    } finally {
      env.cleanup()
    }
  }
})

test('without a repeated title every step is the one it was before', async () => {
  const cases: Array<{
    permission: PermissionLevel
    window: string
    state: FakeConversation['state']
    act: 'poll' | 'cancel' | 'followup'
    log: string[]
  }> = [
    { permission: 'ask', window: 'chat-0', state: 'running', act: 'poll', log: [] },
    { permission: 'ask', window: 'chat-0', state: 'waiting', act: 'poll', log: [] },
    { permission: 'ask', window: MINE, state: 'waiting', act: 'poll', log: [] },
    { permission: 'full_access', window: MINE, state: 'running', act: 'poll', log: [] },
    { permission: 'full_access', window: MINE, state: 'waiting', act: 'poll', log: [`allow:${MINE}`] },
    { permission: 'full_access', window: 'chat-0', state: 'waiting', act: 'poll', log: [`open:${MINE}`, `allow:${MINE}`] },
    { permission: 'safe_auto', window: 'chat-0', state: 'waiting', act: 'poll', log: [`open:${MINE}`, `allow:${MINE}`] },
    { permission: 'ask', window: MINE, state: 'waiting', act: 'cancel', log: [`deny:${MINE}`] },
    { permission: 'ask', window: 'chat-0', state: 'running', act: 'cancel', log: [`open:${MINE}`, `stop:${MINE}`] },
    { permission: 'ask', window: MINE, state: 'idle', act: 'followup', log: [`write:${MINE}`, `send:${MINE}`] },
    { permission: 'ask', window: 'chat-0', state: 'idle', act: 'followup', log: [`open:${MINE}`, `write:${MINE}`, `send:${MINE}`] },
  ]
  for (const { permission, window, state, act, log } of cases) {
    const env = createEnv(permission, unrelated(8))
    try {
      const task = await env.start()
      if (act === 'followup') await env.finish(task)
      Object.assign(env.app.conversation(MINE), { state, folder: 'project' })
      env.app.open = env.app.conversation(window)
      env.app.log.length = 0
      if (act === 'poll') await env.orch.pollOnce(task.id)
      else if (act === 'cancel') await env.orch.cancel(task.id)
      else await env.orch.startFollowup({ taskId: task.id, text: '再补一条' })
      assert.deepEqual(env.app.log, log, `${act} ${permission} ${state}, window on ${window}`)
    } finally {
      env.cleanup()
    }
  }
})
