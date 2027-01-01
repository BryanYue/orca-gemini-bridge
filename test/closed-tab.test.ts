// The tab of a Web slot was closed while another tab kept its Space open. The next task goes on in a new tab, and no
// tab that somebody else has open there is used. Commands, pollers and scripts are the real ones: see outside.ts.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadConfig } from '../src/core/config.ts'
import { buildSnapshot, ensureSlots } from '../src/core/store.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { snapshotToView } from '../src/worker.ts'
import { FakeEgoLite } from './support/fake-ego-lite.ts'
import { withOutside, type Outside } from './support/outside.ts'
import { withStateSandbox } from './support/sandbox.ts'

const SPACE = 'gemini-bridge-web-1'
const dispatch = ({ cli }: Outside, t: TestContext, text: string) =>
  cli(t, 'dispatch', '--target', 'web', '--brief-text', text, '--wait-seconds', '30')

/** A tab of the user's in the Space of the slot, with a chat of their own. */
function openOwnTab({ lite }: Outside) {
  const chat = { url: 'https://gemini.google.com/app/mine', asked: ['a question of mine'], writing: false }
  lite.conversations.push(chat)
  const tab = lite.openTab(lite.space(SPACE), 'unknown', chat.url)
  tab.shows = chat
  return { ...tab, tab, isLeftAlone: () => assert.deepEqual([tab.touched, tab.closed, tab.shows?.asked], [[], false, ['a question of mine']]) }
}
const labels = ({ lite }: Outside) => lite.tabs(SPACE).map((tab) => tab.label)

test('the stand-in for ego lite does what the real one was seen to do', async () => {
  const seen = JSON.parse(readFileSync(new URL('fixtures/ego-lite-tabs.json', import.meta.url), 'utf8')) as Array<{
    what: string
    script: string[]
    printed: string[]
  }>
  const lite = new FakeEgoLite()
  lite.nextSpaceId = 88
  for (const { what, script, printed } of seen) assert.deepEqual(await lite.run(script.join('\n')), printed, what)
})

test('the next task goes on in a new tab, and so do those after it', async (t) => {
  await withOutside({}, async (world) => {
    const { lite } = world
    assert.equal((await dispatch(world, t, 'the first')).status, 'done')
    const mine = openOwnTab(world)
    lite.tabs(SPACE)[0].closed = true

    for (const text of ['the second', 'the third']) {
      const reply = await dispatch(world, t, text)
      assert.deepEqual([reply.code, reply.status, reply.result, reply.attention], [0, 'done', 'The answer 1 to its end.\n', undefined])
      assert.deepEqual(labels(world), ['p2', 'p3'])
      assert.match(lite.tabs(SPACE)[1].shows!.asked.join(), new RegExp(text))
    }
    mine.isLeftAlone()
  })
})

test('a follow-up goes on in a new tab as it always does: in a chat of its own, with the answer before', async (t) => {
  await withOutside({}, async (world) => {
    const { lite, cli } = world
    const first = await dispatch(world, t, 'the first')
    const mine = openOwnTab(world)
    lite.tabs(SPACE)[0].closed = true
    const before = lite.conversations.length

    const reply = await cli(t, 'followup', '--task-id', first.task_id, '--text', 'and then', '--wait-seconds', '30')
    assert.deepEqual([reply.code, reply.status, reply.result], [0, 'done', 'The answer 1 to its end.\n'])
    assert.deepEqual(labels(world), ['p2', 'p3'])
    const [asked, ...others] = lite.conversations.slice(before).map((one) => one.asked)
    assert.deepEqual([asked.length, others], [1, []])
    assert.ok(asked[0].includes('and then') && asked[0].includes('The answer 1 to its end.'), asked[0])
    assert.equal(lite.conversations[0].asked.length, 1)
    mine.isLeftAlone()
  })
})

test('a tab that is closed while Gemini is at work says nothing of a stop, and nothing is sent again', async (t) => {
  for (const end of ['cancel', 'wait'])
    await withOutside({}, async (world) => {
      const { lite, cli, slot } = world
      lite.answersAtOnce = false
      const { task_id } = await cli(t, 'dispatch', '--target', 'web', '--brief-text', 'long', '--background')
      const mine = openOwnTab(world)
      lite.tabs(SPACE)[0].closed = true

      const reply = await cli(t, end, '--task-id', task_id)
      assert.deepEqual(
        [reply.status, reply.attention.code, slot('web-1').status],
        // Nobody held the slot before, either, once the tab cannot be reached any more.
        end === 'cancel' ? ['cancelled', 'stop_unconfirmed', 'error'] : ['failed', 'tracking_lost', 'idle'],
      )
      assert.deepEqual(labels(world), ['p2'])
      assert.deepEqual([lite.written.length, lite.conversations[0].writing], [1, true])
      mine.isLeftAlone()
    })
})

test('a label counts only in the Space it is from: in one made since, it may be a tab of the user', async (t) => {
  await withOutside({}, async (world) => {
    const { lite, slot } = world
    await dispatch(world, t, 'the first')
    openOwnTab(world).tab.closed = true
    lite.tabs(SPACE)[0].closed = true
    await dispatch(world, t, 'the second')
    lite.openTab(lite.space(SPACE))
    assert.deepEqual([slot('web-1').pageLabel, labels(world)], ['p3', ['p3', 'p4']])

    // Closed, and made again without the bridge having kept the label: p3 is now somebody else's.
    lite.closeSpace(SPACE)
    const space = lite.addSpace(SPACE)
    lite.openTab(space, 'agent')
    lite.openTab(space, 'agent')
    const mine = openOwnTab(world)
    assert.equal(mine.label, 'p3')
    assert.equal((await dispatch(world, t, 'the third')).status, 'done')
    assert.deepEqual([slot('web-1').pageLabel, labels(world)], ['p4', ['p1', 'p2', 'p3', 'p4']])
    mine.isLeftAlone()

    // Closed for good: the bridge makes the next one itself.
    lite.closeSpace(SPACE)
    await dispatch(world, t, 'the fourth')
    const later = openOwnTab(world)
    assert.equal((await dispatch(world, t, 'the fifth')).status, 'done')
    assert.deepEqual([slot('web-1').pageLabel, labels(world)], ['p1', ['p1', 'p2']])
    later.isLeftAlone()
  })
})

test('a round is looked at and stopped in the tab it was sent from, not in the one the slot has by then', async (t) => {
  // In a Space that is made anew, the next task has the label that the late round had in the old one.
  for (const [closed, label] of [['tab', 'p3'], ['Space', 'p1']])
    await withOutside({}, async (world) => {
      const { lite, call, cli, slot, task } = world
      await dispatch(world, t, 'the first')
      lite.answersAtOnce = false
      let pressing!: () => void
      let goOn!: () => void
      const pressed = new Promise<void>((resolve) => (pressing = resolve))
      const held = new Promise<void>((resolve) => (goOn = resolve))
      lite.onPress = () => {
        lite.onPress = async () => {}
        pressing()
        return held
      }
      const sending = call('dispatch', { target: 'web', brief: 'the late one', background: true })
      await pressed
      const late = slot('web-1').currentTaskId!
      assert.equal((await cli(t, 'cancel', '--task-id', late)).attention.code, 'stop_unconfirmed')

      openOwnTab(world)
      if (closed === 'tab') lite.tabs(SPACE)[0].closed = true
      else lite.closeSpace(SPACE)
      await cli(t, 'slots', '--release', 'web-1')
      const next = await cli(t, 'dispatch', '--target', 'web', '--brief-text', 'the next', '--background')
      assert.deepEqual([next.status, slot('web-1').pageLabel], ['running', label])
      const chat = lite.tabs(SPACE).at(-1)!.shows!

      goOn()
      const reply = await sending
      assert.deepEqual([reply.task_id, reply.status, reply.attention.code], [late, 'cancelled', 'stop_unconfirmed'])
      assert.equal(chat.writing, true, closed)
      assert.deepEqual([slot('web-1').status, slot('web-1').currentTaskId, task(next.task_id).status], ['busy', next.task_id, 'running'])

      // Its own stop goes to its own tab.
      const cancelled = await cli(t, 'cancel', '--task-id', next.task_id)
      assert.deepEqual([cancelled.status, cancelled.attention, chat.writing, slot('web-1').status], ['cancelled', undefined, false, 'idle'])
    })
})

test('a round is found in its tab although its script was killed, or is still sending', async () => {
  await withStateSandbox(async (dir) => {
    const lite = new FakeEgoLite()
    lite.answersAtOnce = false
    // As 0.3.0 left it: a slot without a word of its tab, which has been closed.
    const slot = ensureSlots(loadConfig(dir), dir).find((one) => one.id === 'web-1')!
    lite.openTab(lite.addSpace(SPACE), 'agent')
    lite.openTab(lite.space(SPACE))
    lite.tabs(SPACE)[0].closed = true
    let isKilled = false
    const driver = new GeminiWebDriver({
      runner: {
        runScript: async (script) => {
          const printed = await lite.run(script)
          return isKilled ? { ok: false, stdout: '', stderr: 'killed' } : { ok: true, stdout: printed.join('\n'), stderr: '' }
        },
      },
    })
    const resultPath = path.join(dir, 'result.md')
    const stop = () => driver.stopTask(slot, '', resultPath)

    const lookedAt: string[] = []
    lite.onPress = async () => {
      for (const tab of lite.tabs(SPACE)) tab.touched = []
      await stop()
      lookedAt.push(...lite.tabs(SPACE).filter((tab) => tab.touched.length > 0).map((tab) => tab.label))
    }
    isKilled = true
    const res = await driver.dispatch({
      taskId: 't',
      slot,
      prompt: 'hello',
      resultPath,
      isFollowup: false,
      egoServerName: '',
      timeoutSec: 60,
    })
    isKilled = false
    assert.deepEqual([lookedAt, res.ok, res.maybeSent, res.pageLabel, res.spaceId], [['p3'], false, true, 'p3', 1])
    assert.equal(lite.conversations[0].writing, true)
    assert.equal(await stop(), true)
    assert.equal(lite.conversations[0].writing, false)
  })
})

test('which tab it was is kept in the record of the slot alone', async (t) => {
  await withOutside({}, async (world) => {
    await dispatch(world, t, 'the first')
    const kept = ['pageLabel', 'spaceId']
    for (const key of kept) assert.ok(key in world.slot('web-1'), key)
    const shown = [
      (await world.cli(t, 'status', '--all')).slots,
      (await world.call('status', { all: true })).slots,
      snapshotToView(buildSnapshot(world.stateDir)).slots,
      Object.values(await world.cli(t, 'slots')),
      [await world.cli(t, 'slots', '--release', 'web-1')],
    ]
    for (const slots of shown) {
      const web = (slots as object[]).find((slot) => (slot as { id?: string }).id === 'web-1')!
      for (const key of kept) assert.equal(key in web, false, JSON.stringify(web))
    }
  })
})
