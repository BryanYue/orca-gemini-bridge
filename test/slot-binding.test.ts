import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { saveConfig } from '../src/core/config.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { getTaskPath } from '../src/core/paths.ts'
import {
  bindPollerPidLocked,
  ensureSlotsLocked,
  loadSlots,
  loadTask,
  reapDeadLeasesLocked,
  saveSlots,
  saveTask,
} from '../src/core/store.ts'
import type { SlotRecord, TaskRecord } from '../src/core/types.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { createEnv, earlier, MINE, TITLE, unrelated, type Env } from './support/app-env.ts'
import type { FakeConversation } from './support/fake-gemini-app.ts'

// Larger than any real pid, so whoever has it counts as gone.
const DEAD_PID = 2 ** 30

/** A conversation the user has set up for slot `index`. */
const pin = (index: number, name = `pin-${index}`): FakeConversation =>
  earlier(name, { title: `Bridge Slot ${index}`, sent: ['挂载目录'] })

const slot = (env: Env, id = 'app-1'): SlotRecord => loadSlots(env.stateDir).find((s) => s.id === id)!
const binding = ({ convTitle, convId, mountDir }: SlotRecord) => [convTitle, convId, mountDir]
const scrolls = (env: Env): number => env.app.log.filter((entry) => entry.startsWith('scroll:')).length
const touched = (env: Env): string[] => env.app.log.filter((entry) => !entry.startsWith('scroll:'))

/** What the command does after a dispatch, with a poller that is gone by the next command. */
async function losePoller(env: Env, task: TaskRecord): Promise<void> {
  assert.equal((await bindPollerPidLocked(task.id, task.slotId, DEAD_PID, env.stateDir)).ok, true)
}

function startElsewhere(env: Env): Promise<TaskRecord> {
  const projectDir = path.join(path.dirname(env.projectDir), 'other-project')
  mkdirSync(projectDir, { recursive: true })
  return env.orch.startTask({ briefText: '另一个任务', projectDir, target: 'app' })
}

const noPoller = (env: Env, task: TaskRecord) => bindPollerPidLocked(task.id, task.slotId, null, env.stateDir)
const endedAs = (status: 'cancelled' | 'failed') => async (env: Env, task: TaskRecord) => {
  // The process that ended the task was gone before it had seen Gemini stop.
  await losePoller(env, task)
  saveTask({ ...loadTask(task.id, env.stateDir)!, status }, env.stateDir)
}
const loseRecord = async (env: Env, task: TaskRecord) => {
  await losePoller(env, task)
  rmSync(getTaskPath(task.id, env.stateDir))
}

/** Every way a task can lose the process that follows it while Gemini goes on. */
const LOST: Array<[string, (env: Env, task: TaskRecord) => Promise<unknown>]> = [
  ['its poller has exited', losePoller],
  ['its poller could not be started', noPoller],
  ['it was cancelled, the stop never confirmed', endedAs('cancelled')],
  ['it had timed out, the stop never confirmed', endedAs('failed')],
  ['its record is gone', loseRecord],
]

for (const [how, lose] of LOST) {
  test(`the next task opens a conversation of its own when ${how}`, async () => {
    for (const maxAppSlots of [1, 5]) {
      const env = createEnv('ask', unrelated(3))
      try {
        saveConfig({ maxAppSlots }, env.stateDir)
        const lost = await env.start()
        assert.deepEqual([lost.status, lost.convTitle], ['running', TITLE])
        const before = structuredClone(env.app.conversation(MINE))
        await lose(env, lost)
        env.app.log.length = 0

        for (const [start, name] of [[() => startElsewhere(env), 'new-2'], [() => env.start(), 'new-3']] as const) {
          if (maxAppSlots === 1 && name === 'new-3') break
          assert.equal((await start()).status, 'running')
          assert.deepEqual([env.app.log.at(-1), env.app.conversation(name).sent.length], [`send:${name}`, 1])
        }
        assert.deepEqual(env.app.conversation(MINE), before)
        assert.deepEqual(touched(env).filter((entry) => entry.endsWith(`:${MINE}`)), [])
      } finally {
        env.cleanup()
      }
    }
  })

  test(`a Bridge Slot waits for the user when ${how}`, async () => {
    const env = createEnv('ask', [pin(1), ...unrelated(3)])
    try {
      await env.orch.prepareAppSlots({ mountDir: env.projectDir })
      const lost = await env.start()
      assert.equal(env.app.log.at(-1), 'send:pin-1')
      await lose(env, lost)
      env.app.log.length = 0

      await assert.rejects(env.start(), { code: 'busy' })
      const held = slot(env)
      assert.deepEqual([held.status, held.currentTaskId, held.convTitle], ['error', null, 'Bridge Slot 1'])
      assert.match(held.lastError ?? '', /手动释放槽位/)
      assert.deepEqual(await env.orch.prepareAppSlots({ mountDir: env.projectDir }), [held])
      assert.deepEqual(env.app.log, [])

      await env.orch.releaseSlot('app-1')
      assert.equal((await env.start()).status, 'running')
      assert.equal(env.app.log.at(-1), 'send:pin-1')
    } finally {
      env.cleanup()
    }
  })
}

test('a Bridge Slot is free when the task had finished before its poller was gone', async () => {
  const finish = [
    // Gemini has written the result, nobody was left to read it.
    (_env: Env, task: TaskRecord) => writeFileSync(task.resultPath, 'ok\nDONE\n', 'utf8'),
    // It was read, but the slot not yet released.
    (env: Env, task: TaskRecord) => saveTask({ ...loadTask(task.id, env.stateDir)!, status: 'done' }, env.stateDir),
  ]
  for (const end of finish) {
    const env = createEnv('ask', [pin(1), ...unrelated(3)])
    try {
      await env.orch.prepareAppSlots({ mountDir: env.projectDir })
      const task = await env.start()
      await losePoller(env, task)
      end(env, task)
      env.app.conversation('pin-1').state = 'idle'
      assert.equal((await env.start()).status, 'running')
      assert.deepEqual([slot(env).convTitle, env.app.conversation('pin-1').sent.length], ['Bridge Slot 1', 3])
    } finally {
      env.cleanup()
    }
  }
})

test('a follow-up still finds the conversation of a task whose poller has exited', async () => {
  const env = createEnv('ask', unrelated(3))
  try {
    const task = await env.start()
    await losePoller(env, task)
    // What `status` does first.
    await reapDeadLeasesLocked(env.stateDir)
    assert.deepEqual([slot(env).status, ...binding(slot(env))], ['idle', null, null, null])
    env.app.open = env.app.conversation('chat-0')
    assert.equal((await env.orch.startFollowup({ taskId: task.id, text: '接着做' })).status, 'running')
    assert.deepEqual([env.app.log.at(-1), env.app.conversation(MINE).sent.length], [`send:${MINE}`, 2])
  } finally {
    env.cleanup()
  }
})

test('a free slot that an earlier version left bound does not lead the next task into that conversation', async () => {
  for (const start of [startElsewhere, (env: Env) => env.start()]) {
    const env = createEnv('ask', [earlier('old'), ...unrelated(3)])
    try {
      await bindSlot(env, TITLE)
      const task = await start(env)
      assert.deepEqual([task.status, task.mountDir, env.app.log.at(-1)], ['running', task.projectDir, `send:${MINE}`])
      assert.equal(env.app.conversation('old').sent.length, 1)
    } finally {
      env.cleanup()
    }
  }
})

test('a Web slot waits for the user when nobody follows its task any more', async () => {
  const sent = `__GEMINI_BRIDGE_JSON__:${JSON.stringify({ ok: true, done: false, taskSpaceName: 'gemini-bridge-web-1' })}`
  for (const finished of [false, true]) {
    const env = createEnv('ask', [])
    try {
      let scripts = 0
      const runner = {
        async runScript() {
          scripts += 1
          return { ok: true, stdout: sent, stderr: '' }
        },
      }
      const orch = new BridgeOrchestrator({
        stateDir: env.stateDir,
        now: () => env.app.clock,
        sleep: env.app.sleep,
        appDriver: env.driver,
        webDriver: new GeminiWebDriver({ runner }),
      })
      const start = () => orch.startTask({ briefText: '纯文本任务', target: 'web' })
      const task = await start()
      await losePoller(env, task)
      if (finished) saveTask({ ...loadTask(task.id, env.stateDir)!, status: 'done' }, env.stateDir)
      else await assert.rejects(start(), { code: 'busy' })
      if (!finished) {
        assert.deepEqual([slot(env, 'web-1').status, scripts], ['error', 1])
        assert.match(slot(env, 'web-1').lastError ?? '', /网页版.*手动释放槽位/)
        await orch.releaseSlot('web-1')
      }
      assert.equal((await start()).status, 'running')
      assert.equal(scripts, 2)
    } finally {
      env.cleanup()
    }
  }
})

test('prepare-slots finds the conversation of a slot wherever it is in the sidebar', async () => {
  // Gemini has 40 of them in the sidebar at first, and adds more twice on the way to the last one.
  for (const place of [0, 5, 6, 17, 40, 120]) {
    const env = createEnv('ask', unrelated(120))
    try {
      env.app.conversations.splice(place, 0, pin(1))
      env.app.open = env.app.conversation('chat-39')
      const [prepared] = await env.orch.prepareAppSlots({ mountDir: env.projectDir })
      assert.deepEqual([place, prepared.status, prepared.convTitle], [place, 'idle', 'Bridge Slot 1'])
      assert.deepEqual([touched(env), env.app.open.name, env.app.topRow], [[], 'chat-39', 0])
      assert.equal((await env.start()).status, 'running')
      assert.deepEqual(touched(env), ['open:pin-1', 'write:pin-1', 'send:pin-1'])
    } finally {
      env.cleanup()
    }
  }
})

test('prepare-slots asks for a conversation only if there is none, and reports two', async () => {
  const none = createEnv('ask', unrelated(40))
  const two = createEnv('ask', [pin(1, 'mine'), ...unrelated(40), pin(1, 'copy')])
  try {
    await assert.rejects(none.orch.prepareAppSlots({ mountDir: none.projectDir }), /重命名为「Bridge Slot 1」/)
    await assert.rejects(two.orch.prepareAppSlots({ mountDir: two.projectDir }), /2 条名为「Bridge Slot 1」/)
    assert.deepEqual([touched(two), two.app.topRow, slot(two).status], [[], 0, 'error'])
  } finally {
    none.cleanup()
    two.cleanup()
  }
})

/** Slot 1 as `prepare-slots` leaves it, without the look at the sidebar. */
async function bindSlot(env: Env, convTitle = 'Bridge Slot 1'): Promise<void> {
  const slots = await ensureSlotsLocked(saveConfig({}, env.stateDir), env.stateDir)
  Object.assign(slots.find((s) => s.id === 'app-1')!, { convTitle, mountDir: realpathSync.native(env.projectDir) })
  saveSlots(slots, env.stateDir)
}

test('a new task for a Bridge Slot is not sent while a second conversation has the title, however far down', async () => {
  // Where all titles around them are the same, two views can seem to overlap by more than they do.
  const same = (count: number) => Array.from({ length: count }, (_, i) => earlier(`same-${i}`))
  const places = [[0, 1], [0, 6], [0, 41], [3, 20], [10, 14], [14, 18], [20, 41], [21, 26], [39, 40]]
  const cases = [
    ...places.map((place) => [unrelated(40), place] as const),
    ...places.map((place) => [same(40), place] as const),
    ...[[0, 7], [4, 12], [6, 13]].map((place) => [same(100), place] as const),
  ]
  for (const [others, [first, second]] of cases) {
    for (const open of [others[0].name, 'mine', 'copy']) {
      const env = createEnv('ask', structuredClone(others))
      try {
        env.app.conversations.splice(first, 0, pin(1, 'mine'))
        env.app.conversations.splice(second, 0, pin(1, 'copy'))
        await bindSlot(env)
        env.app.open = env.app.conversation(open)
        const task = await env.start()
        const where = `${others.length} ${others[0].name} ${first} ${second} ${open}`
        assert.deepEqual([task.status, task.reason, task.maybeSent], ['failed', 'dispatch_failed', false], where)
        assert.match(task.error ?? '', /2 条名为「Bridge Slot 1」/)
        assert.deepEqual([touched(env), env.app.open.name, env.app.topRow, slot(env).status], [[], open, 0, 'idle'])
      } finally {
        env.cleanup()
      }
    }
  }
})

test('a new task gets into the only conversation of its Bridge Slot, whatever the titles around it', async () => {
  const same = Array.from({ length: 41 }, (_, i) => earlier(`same-${i}`))
  const turns = Array.from({ length: 41 }, (_, i) => earlier(`turn-${i}`, { title: ['闲聊', TITLE, '待办'][i % 3] }))
  for (const others of [unrelated(41), same, turns]) {
    for (let place = 0; place <= others.length; place++) {
      for (const open of [others[0].name, 'pin-1']) {
        const env = createEnv('ask', structuredClone(others))
        try {
          env.app.conversations.splice(place, 0, pin(1))
          await bindSlot(env)
          env.app.open = env.app.conversation(open)
          assert.equal((await env.start()).status, 'running', `${others[0].name} ${place} ${open}`)
          assert.deepEqual(touched(env), [...(open === 'pin-1' ? [] : ['open:pin-1']), 'write:pin-1', 'send:pin-1'])
        } finally {
          env.cleanup()
        }
      }
    }
  }
})

test('a new task for a Bridge Slot is not sent when the sidebar is too long to be read to its end', async () => {
  const env = createEnv('ask', [pin(1), ...unrelated(1_000)])
  try {
    await bindSlot(env)
    const task = await env.start()
    assert.deepEqual([task.status, task.reason, touched(env)], ['failed', 'dispatch_failed', []])
    assert.match(task.error ?? '', /没能看完整个侧边栏.*Bridge Slot 1/)
    await assert.rejects(env.orch.prepareAppSlots({ mountDir: env.projectDir }), /没能看完整个侧边栏.*Bridge Slot 1/)
    assert.deepEqual(touched(env), [])
  } finally {
    env.cleanup()
  }
})

test('a new task for a Bridge Slot is not sent if the sidebar cannot be seen, or its conversation does not open', async () => {
  const cases: Array<[RegExp, (env: Env) => void]> = [
    [/没能看完整个侧边栏/, ({ app }) => {
      const render = app.render.bind(app)
      app.render = () => render().split('\n').filter((line) => !line.includes('列表 边栏')).join('\n')
    }],
    [/未能确认切换到槽位对话/, ({ app }) => {
      app.click = async () => ({ ok: true })
    }],
  ]
  for (const [error, change] of cases) {
    const env = createEnv('ask', [...unrelated(3), pin(1)])
    try {
      await bindSlot(env)
      env.app.open = env.app.conversation('chat-0')
      change(env)
      const task = await env.start()
      assert.deepEqual([task.status, task.reason, touched(env)], ['failed', 'dispatch_failed', []])
      assert.match(task.error ?? '', error)
    } finally {
      env.cleanup()
    }
  }
})

test('only the first message of a task in a Bridge Slot takes the way through the whole sidebar', async () => {
  const env = createEnv('ask', [pin(1), ...unrelated(40)])
  try {
    await bindSlot(env)
    const task = await env.start()
    assert.ok(scrolls(env) > 0)
    env.app.log.length = 0
    env.app.open = env.app.conversation('chat-0')
    await env.orch.pollOnce(task.id)
    writeFileSync(task.resultPath, 'ok\nDONE\n', 'utf8')
    assert.equal((await env.orch.pollOnce(task.id))?.status, 'done')
    env.app.conversation('pin-1').state = 'idle'
    assert.equal((await env.orch.startFollowup({ taskId: task.id, text: '再补一条' })).status, 'running')
    assert.equal(env.app.log.at(-1), 'send:pin-1')
    await env.orch.cancel(task.id)
    assert.equal(scrolls(env), 0)
  } finally {
    env.cleanup()
  }
})

test('a slot in error outlives a lower number of slots until the user releases it', async () => {
  const env = createEnv('ask', [pin(1), pin(2), ...unrelated(1)])
  try {
    const setSlots = (maxAppSlots: number) => ensureSlotsLocked(saveConfig({ maxAppSlots }, env.stateDir), env.stateDir)
    const ids = () => loadSlots(env.stateDir).filter((s) => s.target === 'app').map((s) => s.id)
    await setSlots(2)
    await env.orch.prepareAppSlots({ mountDir: env.projectDir })
    await env.start()
    const second = await env.start()
    assert.equal(second.slotId, 'app-2')
    env.app.onStop = () => {
      env.app.conversation('pin-2').state = 'running'
    }
    assert.match((await env.orch.cancel(second.id)).error ?? '', /未能确认停止/)
    const held = slot(env, 'app-2')
    assert.equal(held.status, 'error')
    env.app.log.length = 0

    await setSlots(1)
    assert.deepEqual([ids(), slot(env, 'app-2')], [['app-1', 'app-2'], held])
    await assert.rejects(env.start(), { code: 'busy' })
    await setSlots(2)
    assert.deepEqual((await env.orch.prepareAppSlots({ mountDir: env.projectDir }))[1], held)
    await assert.rejects(env.start(), { code: 'busy' })
    assert.deepEqual([touched(env), env.app.conversation('pin-2').sent.length], [[], 2])

    await setSlots(1)
    await env.orch.releaseSlot('app-2')
    await setSlots(1)
    assert.deepEqual([ids(), binding(slot(env))[0]], [['app-1'], 'Bridge Slot 1'])
  } finally {
    env.cleanup()
  }
})
