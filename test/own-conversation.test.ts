// The user can look at the tab of the bridge, and open a conversation of their own in it. That one is not written to, is
// not read, and is not stopped. Scripts, pollers and commands are the real ones: see outside.ts.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import type { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { reasonText } from '../src/core/reasons.ts'
import { readConversationNumber } from '../src/drivers/gemini-web-driver.ts'
import { shownQuestion, type FakeEgoLite } from './support/fake-ego-lite.ts'
import { El } from './support/fake-gemini-tab.ts'
import { byHand, withOutside, type Outside } from './support/outside.ts'

const SPACE = 'gemini-bridge-web-1'
const HOME = 'https://gemini.google.com/app'

test('the address tells a new chat from a conversation, and both from any other page', () => {
  const at = (path: string) => readConversationNumber(`https://gemini.google.com${path}`)
  // Someone with several accounts has the one in use in the address.
  for (const path of ['/app', '/app/', '/app?hl=en', '/app#top', '/u/1/app']) assert.equal(at(path), '', path)
  for (const path of ['/app/c0ffee', '/app/c0ffee?hl=en', '/u/1/app/c0ffee']) assert.equal(at(path), 'c0ffee', path)
  for (const path of ['', '/', '/gems/view', '/gem/c0ffee', '/gem/a/c0ffee', '/apple']) assert.equal(at(path), null, path)
  assert.equal(readConversationNumber('https://example.com/app/c0ffee'), null)
})

const GO_OFF = ['onGoto', 'onMenu', 'onFilled'] as const
const LEFT_WHEN: Record<(typeof GO_OFF)[number], string> = {
  onGoto: 'while the page opens',
  onMenu: 'while the model is chosen',
  onFilled: 'when the text is in the input box',
}

for (const at of GO_OFF)
  for (const language of ['zh', 'en'] as const)
    test(`nothing is sent into a conversation that the user has opened ${LEFT_WHEN[at]} (${language})`, async (t) => {
      await withOutside({ language }, async ({ lite, cli, slot }) => {
        const send = () =>
          cli(t, 'dispatch', '--target', 'web', '--mode', 'web_task', '--model', 'flash', '--brief-text', 'Lighthouses', '--wait-seconds', '30')
        let own: ReturnType<FakeEgoLite['open']> | undefined
        lite[at] = async () => void (own ??= lite.open(lite.tabs(SPACE)[0]))
        const { code, status, error, attention } = await send()
        assert.deepEqual([code, status, error], [1, 'failed', reasonText(language).webNotAtNewChat])
        assert.deepEqual([attention.code, attention.phase, attention.retry_safe], ['not_sent', 'before_send', true])
        assert.deepEqual([own!.asked, lite.conversations, slot('web-1').status], [['What is for dinner?'], [], 'idle'])
        if (at !== 'onFilled') assert.deepEqual(lite.written, [])
        // If it was there before anything was chosen on the page, nothing is chosen on it either.
        const [{ mode, model }] = lite.tabs(SPACE)
        if (at === 'onGoto') assert.deepEqual([mode, model], ['chat', 'Carbon'])

        assert.equal((await send()).status, 'done')
        assert.deepEqual([own!.asked.length, lite.conversations.length], [1, 1])
      })
    })

// The address of a new conversation names it only after some seconds. From then on it is known which one is the task's.
for (const before of ['stays', 'has a look at another one'])
  test(`the reply of another conversation is not taken for that of the task, which goes on once it is back (the user ${before} until it has a name)`, async () => {
    await withOutside({}, async (world) => {
      const { lite, slot, task } = world
      const orch = byHand(world)
      lite.answersAtOnce = false
      const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web' })
      const look = async () => (await orch.pollOnce(id))?.status
      const [tab] = lite.tabs(SPACE)
      const mine = lite.conversations[0]
      if (before !== 'stays') {
        lite.open(tab)
        for (let n = 0; n < 3; n += 1) assert.equal(await look(), 'running')
        lite.open(tab, mine)
      }
      assert.equal(await look(), 'running')
      lite.clock += lite.namedAfter
      assert.equal(await look(), 'running')
      const { resultPreview } = task(id)
      assert.match(resultPreview, /^The answer 1 so far/)

      lite.open(tab)
      for (let n = 0; n < 4; n += 1) assert.equal(await look(), 'running')
      assert.deepEqual([task(id).resultPreview, task(id).convId, slot('web-1').status], [resultPreview, mine.url, 'busy'])
      // A new chat is not the task's either, nor is anything else in that tab.
      for (const url of ['https://gemini.google.com/app', 'https://gemini.google.com/gems/view', 'https://example.com/app/c1']) {
        Object.assign(tab, { shows: null, url })
        assert.deepEqual([await look(), await look(), task(id).convId], ['running', 'running', mine.url], url)
      }

      mine.writing = false
      lite.open(tab, mine)
      assert.deepEqual([await look(), await look()], ['running', 'done'])
      assert.match(task(id).resultPreview, /^The answer 1 to its end/)

      // A follow-up is sent in a new conversation, so the one before does not count for it.
      lite.answersAtOnce = true
      await orch.startFollowup({ taskId: id, text: 'and fog signals' })
      lite.clock += lite.namedAfter
      assert.deepEqual([await look(), await look(), task(id).convId], ['running', 'done', lite.conversations[1].url])
    })
  })

test('the conversation of the task is also known if the page shows its question line by line, and not word for word', async () => {
  await withOutside({}, async (world) => {
    const { lite, task } = world
    const orch = byHand(world)
    const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web' })
    for (let n = 0; n < 2; n += 1) await orch.pollOnce(id)
    lite.answersAtOnce = false
    await orch.startFollowup({ taskId: id, text: 'and fog signals' })
    const mine = lite.conversations[1]
    const lines = mine.asked[0].split('\n').map((line) => new El('p', {}, [line.replace(/^# /, '')]))
    mine.turns = [new El('user-query', {}, lines), new El('model-response', {}, [new El('message-content', {}, ['Fog horns'])])]
    lite.clock += lite.namedAfter
    await orch.pollOnce(id)
    lite.open(lite.tabs(SPACE)[0])
    for (let n = 0; n < 3; n += 1) assert.equal((await orch.pollOnce(id))?.status, 'running')
    assert.deepEqual([task(id).resultPreview, task(id).convId], ['Fog horns\n', mine.url])
  })
})

const ENDINGS = {
  'a cancel': (orch: BridgeOrchestrator, id: string) => orch.cancel(id),
  'the time limit': (orch: BridgeOrchestrator, id: string) => orch.pollUntilSettled(id, 1),
}

/** What the user may open before the conversation of the task has a number. They stay for more than two looks. */
const OTHERS = { 'that is finished': false, 'that Gemini is writing': true }
for (const [what, writing] of Object.entries(OTHERS)) {
  const openOther = ({ lite }: Outside) => lite.open(lite.tabs(SPACE)[0], { url: `${HOME}/own`, asked: ['What is for dinner?'], writing })

  /** The task is sent, and for 16 seconds, the longest ever seen, its conversation has no number. */
  const goOff = async (world: Outside) => {
    const { lite, slot, task } = world
    const orch = byHand(world)
    lite.answersAtOnce = false
    lite.namedAfter = 16_000
    const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web' })
    const look = async () => (await orch.pollOnce(id))?.status
    const other = openOther(world)
    const { run } = lite
    for (let n = 1; n <= 7; n += 1) {
      lite.clock += 2000
      // One of the looks finds nothing at all.
      lite.run = n === 4 ? async () => [] : run
      assert.equal(await look(), 'running')
    }
    const { resultPath, resultPreview, convId } = task(id)
    assert.deepEqual([existsSync(resultPath), resultPreview, convId, slot('web-1').status], [false, '', HOME, 'busy'])
    return { orch, id, look, other, mine: lite.conversations[0] }
  }

  for (const isLate of [false, true])
    test(`another conversation ${what} is not read while that of the task has no number (the user is back ${isLate ? 'after it got one' : 'before'})`, async () => {
      await withOutside({}, async (world) => {
        const { lite, slot, task } = world
        const { look, id, mine } = await goOff(world)
        const [tab] = lite.tabs(SPACE)
        if (isLate) lite.clock += lite.namedAfter
        lite.open(tab, mine)
        assert.equal(await look(), 'running')
        assert.match(task(id).resultPreview, /^The answer 1 so far/)
        mine.writing = false
        assert.deepEqual([await look(), await look()], ['running', 'done'])
        assert.match(task(id).resultPreview, /^The answer 1 to its end/)
        assert.equal(slot('web-1').status, 'idle')
      })
    })

  for (const [ending, end] of Object.entries(ENDINGS))
    test(`${ending} leaves another conversation ${what} alone while that of the task has no number, and does not say that Gemini has stopped`, async () => {
      await withOutside({}, async (world) => {
        const { slot, task, call } = world
        const { orch, id, other, mine } = await goOff(world)
        await end(orch, id)
        assert.deepEqual([other.writing, mine.writing, slot('web-1').status], [writing, true, 'error'])
        assert.deepEqual([existsSync(task(id).resultPath), task(id).convId], [false, HOME])
        const { attention } = await call('status', { task_id: id })
        assert.equal(attention.code, ending === 'a cancel' ? 'stop_unconfirmed' : 'timed_out')
      })
    })

  test(`a cancel before anything was sent leaves another conversation ${what} alone`, async () => {
    await withOutside({}, async (world) => {
      const { lite, slot, task } = world
      const orch = byHand(world)
      let other: ReturnType<FakeEgoLite['open']>
      let then: unknown[] = []
      lite.onFilled = async () => {
        other = openOther(world)
        // The dispatch does not go on before the cancel is done, so it cannot say yet that it did not send.
        await orch.cancel(slot('web-1').currentTaskId!)
        then = [other.writing, slot('web-1').status]
      }
      const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web' })
      assert.deepEqual(then, [writing, 'error'])
      assert.deepEqual([other!.writing, lite.conversations.length], [writing, 0])
      assert.deepEqual([task(id).status, task(id).notSent, task(id).error, slot('web-1').status], ['cancelled', true, null, 'idle'])
    })
  })

  test(`a cancel while the message goes out leaves another conversation ${what} alone, and stops that of the task`, async () => {
    await withOutside({}, async (world) => {
      const { lite, slot, task } = world
      const orch = byHand(world)
      lite.answersAtOnce = false
      let other: ReturnType<FakeEgoLite['open']>
      let then: unknown[] = []
      lite.onPress = async () => {
        const [tab] = lite.tabs(SPACE)
        other = openOther(world)
        await orch.cancel(slot('web-1').currentTaskId!)
        then = [other.writing, slot('web-1').status]
        Object.assign(tab, { shows: null, url: HOME })
      }
      const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web' })
      assert.deepEqual(then, [writing, 'error'])
      assert.deepEqual([other!.writing, lite.conversations.map((one) => one.writing)], [writing, [false]])
      assert.deepEqual([task(id).status, task(id).error, slot('web-1').status], ['cancelled', null, 'idle'])
    })
  })

  test(`another conversation ${what} is not taken for that of the task if it is opened right after the message was sent`, async () => {
    await withOutside({}, async (world) => {
      const { lite, task } = world
      const orch = byHand(world)
      lite.onPress = async () => void setImmediate(() => openOther(world))
      const { id, status } = await orch.startTask({ briefText: 'Lighthouses', target: 'web' })
      assert.deepEqual([status, lite.conversations.length, lite.tabs(SPACE)[0].url], ['running', 1, `${HOME}/own`])
      assert.equal(task(id).convId, HOME)
    })
  })
}

test('a cancel stops the message that has just gone out, before the dispatch says that it has', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot, task } = world
    const orch = byHand(world)
    lite.answersAtOnce = false
    let then: unknown[] = []
    lite.onPress = async () => {
      lite['send'](lite.tabs(SPACE)[0])
      const id = slot('web-1').currentTaskId!
      await orch.cancel(id)
      then = [lite.conversations[0].writing, task(id).status, task(id).error]
    }
    await orch.startTask({ briefText: 'Lighthouses', target: 'web' })
    assert.deepEqual(then, [false, 'cancelled', null])
    assert.deepEqual([lite.conversations.length, slot('web-1').status], [1, 'idle'])
  })
})

// All follow-ups of a task begin with the same words.
test('once the conversation of the task has a number, another one with the same question is neither read nor stopped', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot, task } = world
    lite.answersAtOnce = false
    const { id } = await byHand(world).startTask({ briefText: 'Lighthouses', target: 'web' })
    // Another poller each time, as when the one before is gone.
    const look = async () => (await byHand(world).pollOnce(id))?.status
    const [mine] = lite.conversations
    lite.clock += lite.namedAfter
    assert.equal(await look(), 'running')
    const other = lite.open(lite.tabs(SPACE)[0], { url: `${HOME}/own`, asked: [...mine.asked], writing: false })
    for (let n = 0; n < 3; n += 1) assert.equal(await look(), 'running')
    assert.match(task(id).resultPreview, /^The answer 1 so far/)
    other.writing = true
    await byHand(world).cancel(id)
    assert.deepEqual([other.writing, mine.writing, slot('web-1').status], [true, true, 'error'])
  })
})

test('a conversation without a number is read and stopped for as long as its question is there', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot, task } = world
    const orch = byHand(world)
    lite.answersAtOnce = false
    lite.namedAfter = Infinity
    const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web' })
    for (let n = 0; n < 3; n += 1) assert.equal((await orch.pollOnce(id))?.status, 'running')
    assert.match(task(id).resultPreview, /^The answer 1 so far/)
    await orch.cancel(id)
    assert.deepEqual([lite.conversations[0].writing, slot('web-1').status], [false, 'idle'])
  })
})

// The real page has a question twice, and folds a long one: see shownQuestion().
for (const shown of ['only the beginning', 'every line on its own', 'all of it, folded'])
  test(`a long brief is known although the page shows ${shown}`, async () => {
    await withOutside({}, async (world) => {
      const { lite, task, slot } = world
      const orch = byHand(world)
      const briefText = `# Lighthouses\n\n- **Where** they are\n- who pays for them\n\n${'Some more about each of these. '.repeat(65)}`
      assert.ok(briefText.length > 2000)
      const { id } = await orch.startTask({ briefText, target: 'web' })
      const [mine] = lite.conversations
      const words = mine.asked[0].replace(/\s+/g, ' ')
      const lines = mine.asked[0].split('\n').map((line) => new El('p', {}, [line]))
      const reply = new El('model-response', {}, [new El('message-content', {}, ['Fog horns'])])
      const question = new El('user-query', {}, shown === 'only the beginning' ? [`${words.slice(0, 100)}…`] : lines)
      mine.turns = [shown === 'all of it, folded' ? shownQuestion(mine.asked[0]) : question, reply]
      await orch.pollOnce(id)
      assert.equal(task(id).resultPreview, 'Fog horns\n')
      // Now it gets its number, and is known by that from then on.
      lite.clock += lite.namedAfter
      await orch.pollOnce(id)
      lite.open(lite.tabs(SPACE)[0])
      for (let n = 0; n < 3; n += 1) assert.equal((await orch.pollOnce(id))?.status, 'running')
      assert.equal(task(id).convId, mine.url)
      reply.append(new El('message-actions'))
      lite.open(lite.tabs(SPACE)[0], mine)
      for (let n = 0; n < 2; n += 1) await orch.pollOnce(id)
      assert.deepEqual([task(id).status, task(id).resultPreview, slot('web-1').status], ['done', 'Fog horns\n', 'idle'])
    })
  })

for (const [ending, end] of Object.entries(ENDINGS)) {
  test(`${ending} does not stop another conversation, and does not say that Gemini has stopped`, async () => {
    await withOutside({}, async (world) => {
      const { lite, slot, call } = world
      const orch = byHand(world)
      lite.answersAtOnce = false
      const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web' })
      lite.clock += lite.namedAfter
      await orch.pollOnce(id)
      const own = lite.open(lite.tabs(SPACE)[0])
      own.writing = true
      await end(orch, id)
      assert.deepEqual([own.writing, lite.conversations[0].writing, slot('web-1').status], [true, true, 'error'])
      const { attention } = await call('status', { task_id: id })
      assert.equal(attention.code, ending === 'a cancel' ? 'stop_unconfirmed' : 'timed_out')
      assert.ok(attention.next_steps.some((step: string) => step.includes('换成了别的对话')), JSON.stringify(attention))
    })
  })

  test(`${ending} is not confirmed by another conversation that is opened after Stop was pressed`, async () => {
    await withOutside({}, async (world) => {
      const { lite, slot } = world
      const orch = byHand(world)
      lite.answersAtOnce = false
      const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web' })
      lite.clock += lite.namedAfter
      await orch.pollOnce(id)
      let pressed = 0
      Object.defineProperty(lite.conversations[0], 'writing', {
        get: () => true,
        set: () => {
          pressed += 1
          lite.open(lite.tabs(SPACE)[0])
        },
      })
      await end(orch, id)
      assert.deepEqual([pressed, slot('web-1').status], [1, 'error'])
    })
  })
}

test('a cancel stops Gemini if the user is back in time', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot } = world
    const orch = byHand(world)
    lite.answersAtOnce = false
    const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web' })
    lite.clock += lite.namedAfter
    await orch.pollOnce(id)
    const [tab] = lite.tabs(SPACE)
    const mine = lite.conversations[0]
    lite.open(tab)
    const { run } = lite
    lite.run = (script) => {
      const since = lite.clock
      Object.defineProperty(tab, 'shows', {
        get: () => (lite.clock > since ? mine : own),
        set: () => assert.fail('the bridge has opened something'),
      })
      Object.defineProperty(tab, 'url', { get: () => tab.shows!.url })
      return run.call(lite, script)
    }
    const own = tab.shows
    await orch.cancel(id)
    assert.deepEqual([mine.writing, slot('web-1').status], [false, 'idle'])
  })
})
