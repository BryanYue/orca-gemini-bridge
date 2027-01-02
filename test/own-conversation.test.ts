// The user can look at the tab of the bridge, and open a conversation of their own in it. That one is not written to, is
// not read, and is not stopped. Scripts, pollers and commands are the real ones: see outside.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { reasonText } from '../src/core/reasons.ts'
import { GeminiWebDriver, readConversationNumber } from '../src/drivers/gemini-web-driver.ts'
import type { FakeEgoLite } from './support/fake-ego-lite.ts'
import { El } from './support/fake-gemini-tab.ts'
import { withOutside, type Outside } from './support/outside.ts'

const SPACE = 'gemini-bridge-web-1'

/** Every look at the page is made by the test. What the bridge waits for takes no time. */
const byHand = ({ lite, stateDir }: Outside) => {
  const sleep = async (ms: number) => void (lite.clock += ms)
  return new BridgeOrchestrator({
    stateDir,
    appDriver: {} as never,
    webDriver: new GeminiWebDriver({
      runner: { runScript: async (script) => ({ ok: true, stdout: (await lite.run(script)).join('\n'), stderr: '' }) },
      sleep,
    }),
    now: () => lite.clock,
    sleep,
  })
}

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
        assert.equal(await look(), 'running')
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
