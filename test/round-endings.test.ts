// A round on the Web ends in one of three ways: Gemini has written its answer, someone has pressed Stop in the browser, or
// Gemini has given up. What the page shows is from recordings of the real one, see showMoment(). Commands and scripts are
// the real ones: see outside.ts.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { loadConfig, saveConfig } from '../src/core/config.ts'
import { t as texts } from '../src/core/i18n.ts'
import { reasonText } from '../src/core/reasons.ts'
import { saveTask } from '../src/core/store.ts'
import { toTaskView } from '../src/worker.ts'
import type { FakeEgoLite } from './support/fake-ego-lite.ts'
import { El, parse } from './support/fake-gemini-tab.ts'
import { byHand, withOutside, type Outside } from './support/outside.ts'

const STOPPED = [
  'a chat, the user has stopped the reply',
  'a task, the user has stopped it',
  'a task, the user has stopped it and loaded the page again',
]
/** The same before its first word. There is no recording of the last one. */
const WITHOUT_A_WORD: Record<string, [moment: string, ...without: string[]]> = {
  [STOPPED[0]]: ['a chat, the user has stopped it before its first word'],
  [STOPPED[1]]: ['a task, the user has stopped it before its first word'],
  [STOPPED[2]]: [STOPPED[2], 'message-content p'],
}
const WRITTEN = 'a chat, the reply is written'
const AT_WORK = 'research, the sub-agents are at work'
const GAVE_UP = 'research, the turn after the opening has failed'
const OPENING = 'I have split this up by country. Three agents are on their way.\n'
const HALF = 'A horn that is heard when the light\n'

/** Gemini says below its last turn that it has failed. */
const giveUp = (lite: FakeEgoLite, moment: string, ...without: string[]) => {
  lite.showMoment(moment, ...without)
  const notice = '<user-notice><response-failure-notice><span>That did not work.</span></response-failure-notice></user-notice>'
  lite.conversations.at(-1)!.turns!.at(-1)!.append(parse(notice))
}

for (const moment of STOPPED)
  for (const hasText of [true, false])
    test(`a round that was stopped in the browser ${hasText ? 'keeps what there is of it' : 'before its first word has no result'} (${moment})`, async (t) => {
      await withOutside({}, async (world) => {
        const { stateDir, lite, cli, call, say, slot, task } = world
        const orch = byHand(world)
        const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' })
        const look = async () => (await orch.pollOnce(id))?.status
        const [mine] = lite.conversations
        if (!hasText) {
          // Before there is a reply, what else is there is taken for one, and is in the file.
          mine.turns = [new El('user-query', {}, mine.asked), new El('div', {}, ['Gemini said'])]
          assert.equal(await look(), 'running')
          assert.equal(readFileSync(task(id).resultPath, 'utf8'), 'Gemini said\n')
        }
        const shown: [string, ...string[]] = hasText ? [moment] : WITHOUT_A_WORD[moment]
        lite.showMoment(...shown)
        assert.deepEqual([await look(), slot('web-1').status], ['running', 'busy'])
        assert.deepEqual([await look(), slot('web-1').status, slot('web-1').currentTaskId], ['cancelled', 'idle', null])
        assert.equal(readFileSync(task(id).resultPath, 'utf8'), hasText ? HALF : '')
        const events = readFileSync(path.join(stateDir, 'events.jsonl'), 'utf8').trim().split('\n')
        assert.equal(JSON.parse(events.at(-1)!).kind, 'task_cancelled')

        // Everyone is told why there is no more, and nobody is told to stop Gemini or to release a slot.
        for (const language of ['zh', 'en'] as const) {
          saveConfig({ ...loadConfig(stateDir), language }, stateDir)
          const said = texts(language).stoppedInBrowser(hasText)
          const replies = [
            await cli(t, 'wait', '--task-id', id),
            await cli(t, 'status', '--task-id', id),
            await cli(t, 'cancel', '--task-id', id),
            await call('status', { task_id: id }),
          ]
          assert.equal(replies[0].code, 4)
          for (const { status, reason, message, error, attention } of replies)
            assert.deepEqual([status, reason, message, error, attention], ['cancelled', 'stopped_in_browser', said, undefined, undefined])
          for (const command of ['wait', 'status']) {
            const lines = (await say(t, command, '--task-id', id)).trimEnd().split('\n')
            assert.deepEqual(lines.slice(1), [said, `result: ${task(id).resultPath}`], command)
          }
          const { error, attention, note } = toTaskView(task(id), undefined, language)
          assert.deepEqual([error, attention, note], [null, undefined, said])
        }
      })
    })

test('a round goes on while its reply has no element, and nothing of that page is in its result', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot, task } = world
    const orch = byHand(world)
    const briefText = `# Fog signals\n\n${['Who', 'Where', 'Since when', 'What for'].map((one) => `- ${one}\n${'Some more about that. '.repeat(20)}`).join('\n\n')}`
    const { id } = await orch.startTask({ briefText, target: 'web' })
    const look = async () => (await orch.pollOnce(id))?.status
    lite.showMoment('a chat, there is no element for the reply yet')
    for (let n = 0; n < 3; n += 1) assert.equal(await look(), 'running')
    lite.conversations[0].writing = false
    for (let n = 0; n < 3; n += 1) assert.equal(await look(), 'running')
    lite.showMoment(WRITTEN)
    assert.deepEqual([await look(), await look(), slot('web-1').status], ['running', 'done', 'idle'])
    assert.equal(readFileSync(task(id).resultPath, 'utf8'), 'A horn that is heard when the light cannot be seen.\n')
  })
})

test('a round has ended when two looks in a row say so, and say the same of how', async () => {
  await withOutside({}, async (world) => {
    const { lite } = world
    const { id } = await byHand(world).startTask({ briefText: 'Fog signals', target: 'web' })
    // Another poller each time, as when the one before is gone.
    const look = async () => (await byHand(world).pollOnce(id))?.status
    const finish = (words = HALF.trim()) => {
      lite.showMoment(WRITTEN)
      lite.conversations[0].turns!.at(-1)!.querySelector('message-content p')!.textContent = words
    }
    lite.showMoment(STOPPED[0])
    assert.equal(await look(), 'running')
    finish()
    assert.equal(await look(), 'running')
    finish('A horn that is heard')
    assert.equal(await look(), 'running')
    giveUp(lite, WRITTEN)
    assert.equal(await look(), 'running')
    lite.showMoment(STOPPED[0])
    assert.equal(await look(), 'running')
    finish()
    assert.deepEqual([await look(), await look()], ['running', 'done'])
  })
})

for (const [moment, sign, status] of [
  [WRITTEN, 'message-actions', 'done'],
  [STOPPED[0], 'response-info-line', 'cancelled'],
  [GAVE_UP, 'response-failure-notice', 'failed'],
])
  test(`neither what the page hides nor what it says next to a Stop button ends the round (${sign})`, async () => {
    await withOutside({}, async (world) => {
      const { lite } = world
      const orch = byHand(world)
      const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' })
      const look = async () => (await orch.pollOnce(id))?.status
      lite.showMoment(moment)
      const shown = lite.conversations[0].turns!.at(-1)!.querySelector(sign)!
      shown.setAttribute('aria-hidden', 'true')
      for (let n = 0; n < 3; n += 1) assert.equal(await look(), 'running')
      shown.removeAttribute('aria-hidden')
      lite.conversations[0].writing = true
      for (let n = 0; n < 3; n += 1) assert.equal(await look(), 'running')
      lite.conversations[0].writing = false
      assert.deepEqual([await look(), await look()], ['running', status])
    })
  })

test('a poller of 0.3.1 that goes on after an update still knows the tab', async () => {
  await withOutside({}, async (world) => {
    const { lite, task } = world
    const orch = byHand(world)
    const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' })
    const file = path.join(path.dirname(task(id).resultPath), '.web-baseline.json')
    for (const moment of [AT_WORK, STOPPED[0]]) {
      // Without these two it does not take the file for one.
      const { prevCount, prevLastText } = JSON.parse(readFileSync(file, 'utf8'))
      assert.deepEqual([typeof prevCount, typeof prevLastText], ['number', 'string'])
      lite.showMoment(moment)
      assert.equal((await orch.pollOnce(id))?.status, 'running')
    }
  })
})

const GIVEN_UP: Array<[what: string, page: (lite: FakeEgoLite) => void, result: string]> = [
  ['in the middle', (lite) => giveUp(lite, WRITTEN, 'message-actions'), 'A horn that is heard when the light cannot be seen.\n'],
  ['in the middle, and has a toolbar', (lite) => giveUp(lite, WRITTEN), 'A horn that is heard when the light cannot be seen.\n'],
  ['next to its sub-agents', (lite) => giveUp(lite, AT_WORK), OPENING],
  ['in the turn after the opening', (lite) => lite.showMoment(GAVE_UP), OPENING],
]
for (const [what, page, result] of GIVEN_UP)
  for (const language of ['zh', 'en'] as const)
    test(`a round that Gemini has given up ${what} is not done, whatever was written by then (${language})`, async () => {
      await withOutside({ language }, async (world) => {
        const { lite, call, slot } = world
        const orch = byHand(world)
        const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' })
        page(lite)
        assert.deepEqual([(await orch.pollOnce(id))?.status, (await orch.pollOnce(id))?.status], ['running', 'failed'])
        const reply = await call('status', { task_id: id })
        assert.deepEqual([reply.reason, reply.result, slot('web-1').status], ['no_reply', result, 'idle'])
        assert.deepEqual([reply.attention.code, reply.attention.phase, reply.attention.retry_safe], ['no_reply', 'after_send', false])
      })
    })

const HAS_ENDED: Record<string, (lite: FakeEgoLite) => void> = {
  'it is written': (lite) => lite.showMoment(WRITTEN),
  'the report is written': (lite) => lite.showMoment('research, the report is written'),
  ...Object.fromEntries(STOPPED.map((moment) => [moment, (lite: FakeEgoLite) => lite.showMoment(moment)])),
  'it was stopped before its first word': (lite) => lite.showMoment(...WITHOUT_A_WORD[STOPPED[0]]),
  ...Object.fromEntries(GIVEN_UP.map(([what, page]) => [`Gemini has given up ${what}`, page])),
}
for (const [what, page] of Object.entries(HAS_ENDED))
  test(`a cancel does not doubt that Gemini has stopped if the page says how it ended, although nobody has read that yet (${what})`, async () => {
    await withOutside({}, async (world) => {
      const { lite, call, slot } = world
      const orch = byHand(world)
      const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' })
      page(lite)
      await orch.cancel(id)
      const { status, reason, error, attention } = await call('status', { task_id: id })
      assert.deepEqual([status, reason, error, attention], ['cancelled', 'user_cancelled', undefined, undefined])
      assert.equal(slot('web-1').status, 'idle')
    })
  })

test('a cancel right after the task was stopped in the browser waits until the page says so', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot, task } = world
    const orch = byHand(world)
    lite.answersAtOnce = false
    const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web', mode: 'web_task' })
    lite.clock += lite.namedAfter
    await orch.pollOnce(id)
    // There is nothing of it on the page meanwhile.
    lite.stop()
    await orch.cancel(id)
    assert.deepEqual([task(id).status, task(id).error, slot('web-1').status], ['cancelled', null, 'idle'])
  })
})

test('a cancel holds the slot if the page says nothing about how the reply ended, and there is no Stop button', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot } = world
    const orch = byHand(world)
    const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' })
    lite.showMoment(WRITTEN, 'message-actions')
    await orch.cancel(id)
    assert.equal(slot('web-1').status, 'error')
  })
})

test('a cancel holds the slot if the work has gone to sub-agents by the time Stop is pressed', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot } = world
    const orch = byHand(world)
    const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' })
    lite.showMoment('research, the opening is being written')
    let pressed = 0
    lite.stop = () => {
      pressed += 1
      lite.showMoment(AT_WORK)
    }
    await orch.cancel(id)
    assert.deepEqual([pressed, slot('web-1').status], [1, 'error'])
  })
})

test('a cancel does not take an opening for the whole answer before the sub-agents can be seen', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot } = world
    const orch = byHand(world)
    const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' })
    const [mine] = lite.conversations
    lite.showMoment(AT_WORK)
    const { turns: later } = mine
    lite.showMoment(AT_WORK, 'remy-subagents-status-row')
    const { turns: first } = mine
    const since = lite.clock
    let early = 0
    Object.defineProperty(mine, 'turns', { get: () => (lite.clock > since ? later : ((early += 1), first)) })
    await orch.cancel(id)
    assert.ok(early > 0)
    assert.equal(slot('web-1').status, 'error')
  })
})

test('a page on which nothing has a name does not say that the reply has ended, however often it is read', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot, task } = world
    const orch = byHand(world)
    const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' })
    const [mine] = lite.conversations
    mine.turns = [new El('div', {}, mine.asked), new El('div', {}, [HALF.trim()])]
    for (let look = 0; look < 6; look += 1) assert.equal((await orch.pollOnce(id))?.status, 'running')
    assert.equal(readFileSync(task(id).resultPath, 'utf8'), HALF)
    await orch.cancel(id)
    assert.equal(slot('web-1').status, 'error')
  })
})

const ANSWER = 'The answer 1 to its end.\n'
type Look = () => Promise<unknown>
/** How a round may go, after it was sent. */
const ROUNDS: Record<string, (world: Outside, look: Look, cancel: Look) => Promise<unknown>> = {
  finished: async (_, look) => (await look(), look()),
  'given up': async ({ lite }, look) => {
    lite.showMoment(AT_WORK)
    await look()
    lite.showMoment(GAVE_UP)
    return (await look(), look())
  },
  stopped: async ({ lite }, look) => (lite.showMoment(STOPPED[0]), await look(), look()),
  'stopped before its first word': async ({ lite }, look) => (lite.showMoment(...WITHOUT_A_WORD[STOPPED[0]]), await look(), look()),
  cancelled: async ({ lite }, look, cancel) => (lite.showMoment(STOPPED[0], 'response-info-line'), await look(), lite.showMoment(WRITTEN), cancel()),
  'not sent': async () => {},
}
const QUOTED: Array<[rounds: string[], answer: string, isFinished: boolean]> = [
  // What is quoted is not always from the last round, and only how its own round ended counts for it.
  [['finished', 'given up'], ANSWER, true],
  [['finished', 'given up', 'given up'], ANSWER, true],
  [['finished', 'not sent'], ANSWER, true],
  [['finished', 'stopped before its first word'], ANSWER, true],
  [['finished', 'stopped'], HALF, false],
  [['finished', 'cancelled'], HALF, false],
  [['stopped', 'given up'], HALF, false],
  [['stopped', 'not sent', 'not sent'], HALF, false],
  [['stopped', 'finished'], ANSWER, true],
  [['given up', 'given up'], OPENING, false],
]

/** Lets a task go through these rounds and returns what the next one is sent with. */
async function askAfter(world: Outside, rounds: string[], before = (_id: string) => {}): Promise<string> {
  const { lite } = world
  const orch = byHand(world)
  const { opening } = lite
  let id = ''
  for (const round of rounds) {
    lite.opening = round === 'not sent' ? { ...opening, fails: 'net::ERR_FAILED' } : opening
    if (id) await orch.startFollowup({ taskId: id, text: 'more' })
    else ({ id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' }))
    await ROUNDS[round](world, () => orch.pollOnce(id), () => orch.cancel(id))
  }
  lite.opening = opening
  before(id)
  await orch.startFollowup({ taskId: id, text: 'once more' })
  return lite.conversations.at(-1)!.asked[0]
}

for (const [rounds, answer, isFinished] of QUOTED)
  test(`a follow-up quotes ${isFinished ? 'an answer' : 'what was written by then'} after rounds that were ${rounds.join(', ')}`, async () => {
    await withOutside({}, async (world) => {
      const asked = await askAfter(world, rounds)
      const others = [ANSWER, HALF, OPENING].filter((one) => one !== answer && asked.includes(one.trim()))
      assert.deepEqual([asked.includes(answer.trim()), others], [true, []], asked)
      assert.deepEqual([asked.includes('已确认结论'), asked.includes('没有写完')], [isFinished, !isFinished], asked)
    })
  })

test('a follow-up does not call an answer confirmed if an earlier version has not noted how its round ended', async () => {
  await withOutside({}, async (world) => {
    const { stateDir, task } = world
    const asked = await askAfter(world, ['finished', 'not sent'], (id) => {
      const { followups, ...rest } = task(id)
      const old = followups.map(({ id, text, briefPath, resultPath, createdAt }) => ({ id, text, briefPath, resultPath, createdAt }))
      saveTask({ ...rest, followups: old }, stateDir)
    })
    assert.ok(asked.includes(ANSWER.trim()) && !asked.includes('已确认结论') && asked.includes('没有写完'), asked)
  })
})

test('what Gemini says of itself when it gives up also fits an answer that it has begun', () => {
  assert.equal(reasonText('zh').webNoReply, 'Gemini 没有写完这一轮就放弃了')
  assert.equal(reasonText('en').webNoReply, 'Gemini gave up before it had finished this answer')
})
