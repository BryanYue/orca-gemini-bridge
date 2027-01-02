// A Web slot is free again only if Gemini was seen to stop. The real scripts run against a made-up tab in which Gemini
// writes on until it is really stopped, whether anyone looks or not.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { loadSlots, reapDeadLeasesLocked, saveSlots } from '../src/core/store.ts'
import type { TaskRecord } from '../src/core/types.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { createBridge } from './support/bridge.ts'
import { openGeminiTab, STOP_DIALOG, type FakeTabOptions } from './support/fake-gemini-tab.ts'
import { withStateSandbox } from './support/sandbox.ts'

type World = ReturnType<typeof createBridge> & { tab: ReturnType<typeof openGeminiTab> }

const withTab = (options: FakeTabOptions, run: (world: World) => Promise<void>) =>
  withStateSandbox(async (stateDir) => {
    const bridge = createBridge(stateDir, { language: options.language })
    const tab = openGeminiTab(bridge.gemini, options)
    const driver = new GeminiWebDriver({ runner: tab.runner, sleep: async () => {} })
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

const ASKS = STOP_DIALOG.zh
const OFFER =
  '<mat-dialog-container role="dialog"><button mat-dialog-close>以后再说</button><button mat-dialog-close>试用</button></mat-dialog-container>'

const CASES: Array<[name: string, page: FakeTabOptions, pressed: string[], slot: 'idle' | 'error']> = [
  // The dialog that asks again is known by its names. Whatever is not known is not pressed.
  ['the dialog speaks another language', { mode: 'task', dialogs: [ASKS.replace(YES.zh, 'はい')] }, [STOP.zh, 'はい'], 'idle'],
  ['its button has another name', { mode: 'task', dialogs: [ASKS.replace('confirm-cancel-button', 'ok')] }, [STOP.zh], 'error'],
  ['the dialog has another name', { mode: 'task', dialogs: [ASKS.replaceAll('response-generation-cancel-dialog', 'x-dialog')] }, [STOP.zh], 'error'],
  ['the dialog is of another kind', { mode: 'task', dialogs: [ASKS.replaceAll('mat-dialog-container', 'dialog')] }, [STOP.zh], 'error'],
  ['another dialog opens as well', { mode: 'task', dialogs: [ASKS, OFFER] }, [STOP.zh, YES.zh], 'error'],
  // A dialog that is none of our business.
  ['another dialog was open before', { mode: 'task', openBefore: OFFER }, [STOP.zh, YES.zh], 'idle'],
  ['another dialog was open before, and none opens', { openBefore: OFFER }, [STOP.zh], 'idle'],
  ['someone had been asked already and has not answered', { openBefore: ASKS }, [STOP.zh], 'idle'],
  // How long it takes.
  ['it takes twice as long as ever seen', { mode: 'task', stopsAfter: 11_000 }, [STOP.zh, YES.zh], 'idle'],
  ['it says yes and goes on', { mode: 'task', stopsAfter: null, readableAfter: 3000 }, [STOP.zh, YES.zh], 'error'],
  ['it goes on without a dialog', { stopsAfter: null }, [STOP.zh], 'error'],
  ['it has not begun yet, and does', { reply: 'starting', stopsAfter: null, readableAfter: 800 }, [STOP.zh], 'error'],
  ['it has not begun yet, says yes and does', { mode: 'task', reply: 'starting', stopsAfter: null, readableAfter: 3000 }, [STOP.zh, YES.zh], 'error'],
  // What can be seen of it.
  ['the conversation comes back after Stop is gone', { mode: 'task', stopsAfter: 1000, readableAfter: 6000 }, [STOP.zh, YES.zh], 'idle'],
  ['the conversation does not come back', { mode: 'task', readableAfter: null }, [STOP.zh, YES.zh], 'error'],
  ['something else is in its place', { mode: 'task', readableAfter: null, loading: 'Loading the conversation' }, [STOP.zh, YES.zh], 'error'],
  ['the page cannot be looked at any more', { lost: true }, [STOP.zh], 'error'],
  ['there is no word of the reply yet', { reply: 'thinking' }, [STOP.zh], 'idle'],
  ['nothing on the page has a name', { plain: true }, [STOP.zh], 'idle'],
  // No Stop button.
  ['the Stop button is not known', { stopLabel: '■' }, [], 'error'],
  ['the Stop button is not known, in Task mode', { mode: 'task', stopLabel: '■' }, [], 'error'],
  ['the Stop button is not known, and there is no word yet', { reply: 'thinking', stopLabel: '■' }, [], 'error'],
  ['neither Stop nor anything else on the page is known, and there is no word yet', { reply: 'thinking', stopLabel: '■', plain: true }, [], 'error'],
  ['the reply has just been finished', { reply: 'finished' }, [], 'idle'],
  ['the reply has just been finished, and another dialog is open', { reply: 'finished', openBefore: OFFER }, [], 'idle'],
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

test('while Gemini stops and shows no reply, what was read of it before stays', async () => {
  await withTab({ mode: 'task' }, async ({ tab, orch, start }) => {
    const { id, resultPath } = await start('web')
    tab.growsIn(5000)
    await orch.pollOnce(id)
    const before = readFileSync(resultPath, 'utf8')
    assert.ok(before.length > 100, before)
    // Someone else stops it in the browser, so the bridge goes on looking.
    tab.press(`form button[aria-label="${STOP.zh}"]`)
    tab.growsIn(500)
    tab.press('button[data-test-id="confirm-cancel-button"]')
    for (let look = 0; look < 3; look++) {
      tab.growsIn(1000)
      assert.equal((await orch.pollOnce(id))?.status, 'running')
      assert.equal(readFileSync(resultPath, 'utf8'), before)
    }
    assert.equal((await orch.pollUntilSettled(id, 1)).reason, 'stopped_in_browser')
    const after = readFileSync(resultPath, 'utf8')
    assert.match(after, /^The first words\.x+\n$/)
    assert.ok(after.length > before.length, after)
  })
})

const gate = () => {
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { open, opened }
}

interface Sending {
  id: string
  goOn: () => Promise<TaskRecord>
}

/** Begins a round and stops right before it is sent. `goOn` sends it. */
async function beginRound({ tab, orch, start, slot }: World, round: string, { tabOpen = false } = {}): Promise<Sending> {
  let first: TaskRecord | undefined
  if (tabOpen || round === 'follow-up') {
    const { reply } = tab
    tab.reply = 'finished'
    first = await start('web')
    assert.equal((await orch.pollUntilSettled(first.id, 1)).status, 'done')
    tab.reply = reply
    tab.open = tabOpen
  }
  const [atTheDoor, door] = [gate(), gate()]
  tab.beforeSend = () => {
    tab.beforeSend = async () => {}
    atTheDoor.open()
    return door.opened
  }
  const sending = round === 'follow-up' ? orch.startFollowup({ taskId: first!.id, text: 'more' }) : start('web')
  await atTheDoor.opened
  return { id: slot('web-1').currentTaskId!, goOn: () => (door.open(), sending) }
}

const PAGES: Array<[name: string, page: FakeTabOptions, slot: 'idle' | 'error']> = [
  ['stops', {}, 'idle'],
  ['does not stop', { stopLabel: '■' }, 'error'],
  // All there is to read is the question.
  ['does not stop and has no word yet', { stopLabel: '■', reply: 'thinking' }, 'error'],
]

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
    for (const [name, page, slot] of PAGES) {
      const sent = `what ${sendSeen ? 'is' : 'may be'} sent after it ${name}: ${slot} (${round})`
      test(`a cancel before there is a tab holds nothing; ${sent}`, async () => {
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

      // The usual one: the tab is there from the task before, and nothing in it tells the cancel anything.
      for (const last of ['the send', 'the cancel'] as const)
        test(`a cancel while it is being sent in an open tab, ${last} is done last; ${sent}`, async () => {
          await withTab(page, async (world) => {
            const sending = await beginRound(world, round, { tabOpen: true })
            world.tab.sendSeen = sendSeen
            const task = await cancelWhileSending(world, sending, last)
            const reply = JSON.parse(await world.call('status', { task_id: sending.id }))
            assert.deepEqual([reply.status, 'error' in reply], ['cancelled', slot === 'error'])
            assert.equal(Boolean(task.error), slot === 'error')
            await assertSlot(world, sending.id, slot)
            assert.deepEqual(world.tab.pressed, slot === 'idle' ? [STOP.zh] : [])
          })
        })
    }
}

/** Both try to stop it. `last` says how that went after the other one is done. Returns what `last` says of the task. */
async function cancelWhileSending(world: World, { id, goOn }: Sending, last: 'the send' | 'the cancel'): Promise<TaskRecord> {
  if (last === 'the send') {
    await world.orch.cancel(id)
    assert.equal(world.slot('web-1').status, 'error')
    return goOn()
  }
  const { webDriver } = world.orch
  const { stopTask } = webDriver
  const [looked, sent] = [gate(), gate()]
  webDriver.stopTask = async (...args) => {
    webDriver.stopTask = stopTask
    const outcome = await stopTask(...args)
    looked.open()
    await sent.opened
    return outcome
  }
  const cancelling = world.orch.cancel(id)
  await looked.opened
  await goOn()
  // The cancel may still press Stop, so nobody else gets the tab before it is done.
  assert.equal(world.slot('web-1').currentTaskId, id)
  sent.open()
  return cancelling
}

// As it was seen on the real page on 2027-01-01. In a chat, Stop is gone 0.5 s after it was pressed, and the reply has
// its element 0.3 s later. In Task mode only the end of it was seen: that element, without a word in it.
for (const [mode, page, pressed] of [
  ['chat', { stopsAfter: 500, readableAfter: 800 }, [STOP.zh]],
  ['task', {}, [STOP.zh, YES.zh]],
] as Array<['chat' | 'task', FakeTabOptions, string[]]>)
  test(`a cancel while it is being sent, and Gemini stops before its reply has begun: idle (${mode})`, async () => {
    await withTab({ mode, reply: 'starting', ...page }, async (world) => {
      const sending = await beginRound(world, 'first round', { tabOpen: true })
      const task = await cancelWhileSending(world, sending, 'the send')
      assert.deepEqual([task.status, Boolean(task.error)], ['cancelled', false])
      await assertSlot(world, sending.id, 'idle')
      assert.deepEqual(world.tab.pressed, pressed)
    })
  })

for (const [name, page, held] of PAGES)
  test(`the time runs out while a follow-up is being sent without a tab yet, and what is sent ${name}: ${held}`, async () => {
    await withTab(page, async (world) => {
      const { id, goOn } = await beginRound(world, 'follow-up')
      // What the driver says of a page it could not read.
      world.orch.webDriver.poll = async () => ({ reachable: true })
      assert.equal((await world.orch.pollUntilSettled(id, 1)).reason, 'timeout')
      assert.equal(world.slot('web-1').status, 'idle')
      await goOn()
      await assertSlot(world, id, held)
    })
  })

test('the send is done between the two steps in which a cancel ends', async () => {
  await withTab({}, async (world) => {
    const { id, goOn } = await beginRound(world, 'first round', { tabOpen: true })
    const orch = world.orch as unknown as { releaseSlotInternal: (...args: unknown[]) => Promise<void> }
    const release = orch.releaseSlotInternal
    orch.releaseSlotInternal = async (...args) => {
      await goOn()
      return release.apply(orch, args)
    }
    await world.call('cancel', { task_id: id })
    await assertSlot(world, id, 'idle')
  })
})

test('a cancel that saw Gemini stop is right, although the send cannot tell any more', async () => {
  await withTab({ reply: 'thinking' }, async (world) => {
    const { tab, call } = world
    const { id, goOn } = await beginRound(world, 'first round', { tabOpen: true })
    tab.afterSend = async () => {
      await call('cancel', { task_id: id })
      assert.deepEqual(tab.pressed, [STOP.zh])
    }
    await goOn()
    await assertSlot(world, id, 'idle')
  })
})

test('a cancel while the message goes out does not take the question for a reply that has stopped', async () => {
  await withTab({ stopLabel: '■', reply: 'thinking' }, async (world) => {
    const { id, goOn } = await beginRound(world, 'first round', { tabOpen: true })
    world.tab.afterSend = async () => void (await world.orch.cancel(id))
    await goOn()
    await assertSlot(world, id, 'error')
  })
})

for (const sendSeen of [true, false])
  for (const tabOpen of [true, false])
    test(`the tab is closed right after what ${sendSeen ? 'was' : 'may have been'} sent: error (${tabOpen ? 'open' : 'no'} tab at the cancel)`, async () => {
      await withTab({}, async (world) => {
        const { tab, call } = world
        const { id, goOn } = await beginRound(world, 'first round', { tabOpen })
        await call('cancel', { task_id: id })
        tab.sendSeen = sendSeen
        tab.afterSend = async () => void (tab.open = false)
        await goOn()
        await assertSlot(world, id, 'error')
      })
    })

for (const sendIsDone of [true, false])
  test(`the task before stood still, and this one went out right after that was seen: error (the send ${sendIsDone ? 'is done' : 'goes on'})`, async () => {
    await withTab({ stopLabel: '■' }, async (world) => {
      const { tab, orch, start, slot } = world
      tab.reply = 'finished'
      await orch.pollUntilSettled((await start('web')).id, 1)
      tab.reply = 'writing'
      // The cancel looks before the dispatch has opened a new chat.
      const { dispatch } = orch.webDriver
      const [asked, looked, isOut, door] = [gate(), gate(), gate(), gate()]
      orch.webDriver.dispatch = async (input) => {
        asked.open()
        await looked.opened
        return dispatch(input)
      }
      tab.afterSend = () => (isOut.open(), door.opened)
      const sending = start('web')
      await asked.opened
      const id = slot('web-1').currentTaskId!
      const { runScript } = tab.runner
      tab.runner.runScript = async (...args) => {
        tab.runner.runScript = runScript
        const seen = await runScript(...args)
        looked.open()
        if (sendIsDone) door.open()
        await (sendIsDone ? sending : isOut.opened)
        return seen
      }
      await orch.cancel(id)
      assert.equal(slot('web-1').status, 'error')
      door.open()
      await sending
      await assertSlot(world, id, 'error')
    })
  })

for (const first of ['the clean-up', 'the send'])
  test(`the process that cancelled it died, and ${first} comes first: idle`, async () => {
    await withTab({}, async (world) => {
      const { stateDir, orch, slot } = world
      const { id, goOn } = await beginRound(world, 'first round', { tabOpen: true })
      const { stopTask } = orch.webDriver
      const stopping = gate()
      orch.webDriver.stopTask = () => {
        orch.webDriver.stopTask = stopTask
        stopping.open()
        return new Promise(() => {})
      }
      void orch.cancel(id)
      await stopping.opened
      const cleanUp = async () => {
        saveSlots(loadSlots(stateDir).map((one) => ({ ...one, leasePid: one.leasePid && 2 ** 30 })), stateDir)
        await reapDeadLeasesLocked(stateDir)
      }
      if (first === 'the clean-up') {
        await cleanUp()
        assert.equal(slot('web-1').status, 'error')
      }
      await goOn()
      if (first === 'the send') await cleanUp()
      await assertSlot(world, id, 'idle')
    })
  })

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

for (const [who, next] of [
  ['another task', ({ start }) => start('web')],
  ['a follow-up', ({ orch }, id) => orch.startFollowup({ taskId: id, text: 'more' })],
] as Array<[string, (world: World, id: string) => Promise<TaskRecord>]>)
  for (const held of [false, true])
    test(`the user released the slot, and ${who} ${held ? 'has left it to them' : 'is at work in it'}: it stays as it is`, async () => {
      await withTab({}, async (world) => {
        const { orch, call, slot, task } = world
        const { id, goOn } = await beginRound(world, 'first round', { tabOpen: true })
        await call('cancel', { task_id: id })
        await orch.releaseSlot('web-1')
        const later = await next(world, id)
        if (held) {
          const { stopTask } = orch.webDriver
          orch.webDriver.stopTask = async () => false
          await call('cancel', { task_id: later.id })
          orch.webDriver.stopTask = stopTask
        }
        const now = () => {
          const { status, error, slotHeld, resultPath } = task(later.id)
          return [slot('web-1').status, slot('web-1').currentTaskId, status, error, slotHeld, resultPath]
        }
        const before = now()
        assert.deepEqual(before.slice(0, 3), held ? ['error', null, 'cancelled'] : ['busy', later.id, 'running'])
        await goOn()
        assert.deepEqual(now(), before)
        if (later.id !== id) assert.equal(task(id).error, null)
      })
    })
