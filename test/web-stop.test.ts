// A Web slot is free again only if Gemini was seen to stop. The real scripts run against a made-up tab in which Gemini
// writes on until it is really stopped, whether anyone looks or not.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadTasks } from '../src/core/store.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { createBridge } from './support/bridge.ts'
import { openGeminiTab, type FakeTabOptions } from './support/fake-gemini-tab.ts'
import { withStateSandbox } from './support/sandbox.ts'

type World = ReturnType<typeof createBridge> & { tab: ReturnType<typeof openGeminiTab> }

const withTab = (options: FakeTabOptions, run: (world: World) => Promise<void>) =>
  withStateSandbox(async (stateDir) => {
    const bridge = createBridge(stateDir, { language: options.language })
    const tab = openGeminiTab(bridge.gemini, options)
    const driver = new GeminiWebDriver({ runner: tab.runner })
    Object.assign(bridge.orch.webDriver, {
      dispatch: driver.dispatch.bind(driver),
      poll: driver.poll.bind(driver),
      stopTask: driver.stopTask.bind(driver),
    })
    await run({ ...bridge, tab })
  })

const ENDINGS: Record<string, (world: World, id: string) => Promise<unknown>> = {
  'a cancel': ({ call }, id) => call('cancel', { task_id: id }),
  'the time limit': ({ orch }, id) => orch.pollUntilSettled(id, 1),
}

/** Whether the slot is free and whether the user is told how to free it, which go together. Free means stopped. */
async function assertSlot({ slot, call, tab }: World, id: string, expected: 'idle' | 'error') {
  const { attention } = JSON.parse(await call('status', { task_id: id }))
  const toldToRelease = (attention?.next_steps ?? []).some((step: string) => step.includes('slots --release web-1'))
  assert.deepEqual([slot('web-1').status, toldToRelease], [expected, expected === 'error'])
  tab.growsIn(60_000)
  if (expected === 'idle') assert.equal(tab.writing, false, 'the slot is free and Gemini writes on')
}

const STOP = { zh: '停止回答', en: 'Stop response' }
const YES = { zh: '是，取消', en: 'Yes, cancel' }

for (const language of ['zh', 'en'] as const)
  for (const mode of ['chat', 'task'] as const)
    for (const [ending, end] of Object.entries(ENDINGS))
      test(`${ending} stops Gemini, and only then is the slot free (${mode}, ${language})`, async () => {
        await withTab({ mode, language }, async (world) => {
          const { tab, start } = world
          const { id } = await start('web')
          assert.equal(tab.growsIn(5000), true)
          await end(world, id)
          await assertSlot(world, id, 'idle')
          assert.deepEqual(tab.pressed, mode === 'task' ? [STOP[language], YES[language]] : [STOP[language]])
          // It does not wait longer than it has to.
          assert.ok(tab.took < (mode === 'task' ? 6500 : 1000), `${tab.took} ms`)
        })
      })

const CASES: Array<[name: string, page: FakeTabOptions, pressed: string[], slot: 'idle' | 'error']> = [
  // The box that asks again.
  ['the box has its buttons the other way round', { mode: 'task', boxes: [[YES.zh, '不要']] }, [STOP.zh, YES.zh], 'idle'],
  ['the English box has them the other way round', { mode: 'task', language: 'en', boxes: [[YES.en, 'No']] }, [STOP.en, 'No'], 'error'],
  ['the box has three buttons', { mode: 'task', boxes: [['不要', '稍后', YES.zh]] }, [STOP.zh], 'error'],
  ['the box has one button', { mode: 'task', boxes: [['知道了']] }, [STOP.zh], 'error'],
  ['two boxes open', { mode: 'task', boxes: [['不要', YES.zh], ['以后再说', '试用']] }, [STOP.zh], 'error'],
  ['the box is of another kind', { mode: 'task', boxTag: 'dialog' }, [STOP.zh], 'error'],
  // A box that is none of our business.
  ['another box was open before', { mode: 'task', openBefore: ['以后再说', '试用'] }, [STOP.zh, YES.zh], 'idle'],
  ['another box was open before, and none opens', { openBefore: ['以后再说', '试用'] }, [STOP.zh], 'idle'],
  // How long it takes.
  ['it takes twice as long as ever seen', { mode: 'task', stopsAfter: 11_000 }, [STOP.zh, YES.zh], 'idle'],
  ['it says yes and goes on', { mode: 'task', stopsAfter: null, readableAfter: 3000 }, [STOP.zh, YES.zh], 'error'],
  ['it goes on without a box', { stopsAfter: null }, [STOP.zh], 'error'],
  // What can be seen of it.
  ['the conversation comes back after Stop is gone', { mode: 'task', stopsAfter: 1000, readableAfter: 6000 }, [STOP.zh, YES.zh], 'idle'],
  ['the conversation does not come back', { mode: 'task', readableAfter: null }, [STOP.zh, YES.zh], 'error'],
  ['the page cannot be looked at any more', { lost: true }, [STOP.zh], 'error'],
  ['there is no word of the reply yet', { reply: 'thinking' }, [STOP.zh], 'idle'],
  ['nothing on the page has a name', { plain: true }, [STOP.zh], 'idle'],
  // No Stop button.
  ['the Stop button is not known', { stopLabel: '■' }, [], 'error'],
  ['the Stop button is not known, in Task mode', { mode: 'task', stopLabel: '■' }, [], 'error'],
  ['the Stop button is not known, and there is no word yet', { reply: 'thinking', stopLabel: '■' }, [], 'error'],
  ['neither Stop nor anything else on the page is known, and there is no word yet', { reply: 'thinking', stopLabel: '■', plain: true }, [], 'error'],
  ['the reply has just been finished', { reply: 'finished' }, [], 'idle'],
]
for (const [name, page, pressed, slot] of CASES)
  test(`a cancel when ${name}: ${slot}`, async () => {
    await withTab(page, async (world) => {
      const { tab, start, call } = world
      const { id } = await start('web')
      await call('cancel', { task_id: id })
      await assertSlot(world, id, slot)
      assert.deepEqual([tab.pressed, tab.left], [pressed, false])
      assert.ok(tab.took < tab.allowed, `${tab.took} of ${tab.allowed} ms`)
    })
  })

test('when the time is up and the Stop button is not known, the slot is held', async () => {
  await withTab({ stopLabel: '■' }, async (world) => {
    const { id } = await world.start('web')
    await world.orch.pollUntilSettled(id, 1)
    assert.equal(world.tab.growsIn(1000), true)
    await assertSlot(world, id, 'error')
  })
})

/** Begins a round for which there is no tab yet, and stops right before it is sent. `goOn` sends it. */
async function beginRound({ stateDir, tab, orch, start }: World, round: string) {
  if (round === 'follow-up') {
    tab.reply = 'finished'
    const { id } = await start('web')
    assert.equal((await orch.pollUntilSettled(id, 1)).status, 'done')
    tab.reply = 'writing'
    tab.open = false
  }
  let goOn!: () => void
  const reached = new Promise<void>((atTheDoor) => {
    tab.beforeSend = () => {
      tab.beforeSend = async () => {}
      atTheDoor()
      return new Promise<void>((resolve) => (goOn = resolve))
    }
  })
  const [first] = loadTasks(stateDir)
  const sending = first ? orch.startFollowup({ taskId: first.id, text: 'more' }) : start('web')
  await reached
  return { id: loadTasks(stateDir)[0].id, goOn: () => (goOn(), sending) }
}

for (const round of ['first round', 'follow-up']) {
  for (const [ending, end] of Object.entries(ENDINGS))
    test(`closing the tab does not stop what has been sent (${ending}, ${round})`, async () => {
      await withTab({}, async (world) => {
        const { id, goOn } = await beginRound(world, round)
        assert.equal((await goOn()).status, 'running')
        const { webDriver } = world.orch
        const { stopTask } = webDriver
        webDriver.stopTask = (...args) => {
          world.tab.open = false
          return stopTask(...args)
        }
        await end(world, id)
        await assertSlot(world, id, 'error')
      })
    })

  for (const sendSeen of [true, false])
    for (const [name, page, slot] of [
      ['stops', {}, 'idle'],
      ['does not stop', { stopLabel: '■' }, 'error'],
    ] as Array<[string, FakeTabOptions, 'idle' | 'error']>)
      test(`a cancel before there is a tab holds nothing; what ${sendSeen ? 'is' : 'may be'} sent after it ${name}: ${slot} (${round})`, async () => {
        await withTab(page, async (world) => {
          const { id, goOn } = await beginRound(world, round)
          await world.call('cancel', { task_id: id })
          await assertSlot(world, id, 'idle')
          world.tab.sendSeen = sendSeen
          const task = await goOn()
          assert.deepEqual([task.status, Boolean(task.error)], ['cancelled', slot === 'error'])
          await assertSlot(world, id, slot)
        })
      })
}

test('what is sent after a cancel leaves the slot to the task that has it by then', async () => {
  await withTab({ stopLabel: '■' }, async (world) => {
    const { id, goOn } = await beginRound(world, 'first round')
    await world.call('cancel', { task_id: id })
    const next = await world.start('web')
    await goOn()
    assert.deepEqual([world.slot('web-1').status, world.slot('web-1').currentTaskId], ['busy', next.id])
    assert.equal(JSON.parse(await world.call('status', { task_id: id })).attention.code, 'stop_unconfirmed')
  })
})
