// In Task mode Gemini may write an opening, leave the work to sub-agents for a minute or more, and write its report only
// then, in another turn. Meanwhile there is no Stop button. What the page shows is from recordings of the real one, see
// showMoment(). Commands, pollers and scripts are the real ones: see outside.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { reasonText } from '../src/core/reasons.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { El } from './support/fake-gemini-tab.ts'
import { withOutside, type Outside } from './support/outside.ts'

const AT_WORK = 'research, the sub-agents are at work'
const THEY_ARE_DONE = 'research, the sub-agents are done'
const GAVE_UP = 'research, the turn after the opening has failed'
const OPENING = 'I have split this up by country. Three agents are on their way.\n'
const REPORT = '# Lighthouses in three countries\n\nNorway leaves most of them to volunteers.\n\nJapan and Chile pay keepers.\n'

/** Every look at the page is made by the test, and is not waited for. */
const byHand = ({ lite, stateDir }: Outside, now = Date.now) =>
  new BridgeOrchestrator({
    stateDir,
    now,
    sleep: async () => {},
    appDriver: {} as never,
    webDriver: new GeminiWebDriver({
      runner: { runScript: async (script) => ({ ok: true, stdout: (await lite.run(script)).join('\n'), stderr: '' }) },
      sleep: async () => {},
    }),
  })

test('a research is done when its report is written, and not before', async (t) => {
  await withOutside({}, async (world) => {
    const { lite, cli, slot, task } = world
    let looks = 0
    const { run } = lite
    lite.run = (script) => run.call(lite, script).finally(() => (looks += 1))
    lite.answersAtOnce = false
    const { task_id: id } = await cli(t, 'dispatch', '--target', 'web', '--mode', 'web_task', '--brief-text', 'Lighthouses', '--background')
    for (const moment of [
      'research, the opening is being written',
      AT_WORK,
      THEY_ARE_DONE,
      'research, the page has begun the next turn by itself',
      'research, the report is being written',
    ]) {
      lite.showMoment(moment)
      const enough = looks + 6
      while (looks < enough && task(id).status === 'running') await new Promise((resolve) => setTimeout(resolve, 20))
      assert.deepEqual([task(id).status, slot('web-1').status, slot('web-1').currentTaskId], ['running', 'busy', id], moment)
    }
    lite.showMoment('research, the report is written')
    const { status, result } = await cli(t, 'wait', '--task-id', id, '--wait-seconds', '30')
    assert.deepEqual([status, result, slot('web-1').status], ['done', REPORT, 'idle'])
  })
})

/** Who looks at the page: one poller, or another one each time, as when the one before is gone. */
const LOOKERS = {
  'one poller': (world: Outside) => {
    const orch = byHand(world)
    return (id: string) => orch.pollOnce(id)
  },
  'a new poller each time': (world: Outside) => (id: string) => byHand(world).pollOnce(id),
}

// In this order, as recorded twice on 2027-01-02. The toolbar was there 98 and 134 ms before the row was, which is time
// for one look, but not for two.
const ROW = 'remy-subagents-status-row'
const TOOLBAR = 'message-actions'
const HANDING_OVER: Array<[what: string, stop: boolean, notYet: string[]]> = [
  ['the opening is complete, and Stop is still there', true, [TOOLBAR, ROW]],
  ['Stop is gone', false, [TOOLBAR, ROW]],
  ['the toolbar is there', false, [ROW]],
  ['the row of the sub-agents is there', false, []],
]
for (const [who, looker] of Object.entries(LOOKERS))
  test(`an opening is not the answer, although its toolbar is there before the sub-agents are (${who})`, async () => {
    await withOutside({}, async (world) => {
      const { lite, slot } = world
      const { id } = await byHand(world).startTask({ briefText: 'Lighthouses', target: 'web', mode: 'web_task' })
      const pollOnce = looker(world)
      const look = async () => (await pollOnce(id))?.status
      // The second time as when the page is opened again.
      for (const [what, stop, notYet] of [...HANDING_OVER, ...HANDING_OVER.slice(2)]) {
        lite.showMoment(AT_WORK, ...notYet)
        lite.conversations[0].writing = stop
        assert.equal(await look(), 'running', what)
      }
      lite.showMoment('research, the report is written')
      assert.deepEqual([await look(), await look(), slot('web-1').status], ['running', 'done', 'idle'])
    })
  })

// The steps name the sub-agents before the row does, which comes empty. Without the steps there is still the row.
for (const without of [[], ['spark-thinking-steps']])
  test(`an opening is not the answer once the row of the sub-agents is there, even without a word in it (${without[0] ? 'nothing else names them' : 'the steps name them'})`, async () => {
    await withOutside({}, async (world) => {
      const { lite, slot, task } = world
      const orch = byHand(world)
      const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web', mode: 'web_task' })
      for (const moment of ['research, the row of the sub-agents has come without a word', 'research, the turn after the sub-agents is empty']) {
        lite.showMoment(moment, ...without)
        for (let look = 0; look < 3; look += 1) assert.equal((await orch.pollOnce(id))?.status, 'running', moment)
        assert.equal(task(id).resultPreview, OPENING)
      }
      await orch.cancel(id)
      assert.equal(slot('web-1').status, 'error')
    })
  })

for (const language of ['zh', 'en'] as const)
  test(`a research whose next turn has failed is not done: there is no report, and the user is told so (${language})`, async (t) => {
    await withOutside({ language }, async (world) => {
      const { lite, cli, slot, task } = world
      lite.answersAtOnce = false
      const { task_id: id } = await cli(t, 'dispatch', '--target', 'web', '--mode', 'web_task', '--brief-text', 'Lighthouses', '--background')
      lite.showMoment(AT_WORK)
      while (!task(id).resultPreview) await new Promise((resolve) => setTimeout(resolve, 20))
      lite.showMoment(GAVE_UP)
      const { code, status, reason, error, result, attention } = await cli(t, 'wait', '--task-id', id, '--wait-seconds', '30')
      assert.deepEqual([code, status, reason, error], [1, 'failed', 'no_reply', reasonText(language).webNoReply])
      assert.deepEqual([attention.code, attention.phase, attention.retry_safe], ['no_reply', 'after_send', false])
      // The opening is kept, and is not passed off as the result.
      assert.equal(result, OPENING)
      assert.ok(attention.next_steps.some((step: string) => step.includes('result.md')), JSON.stringify(attention))

      assert.deepEqual([slot('web-1').status, slot('web-1').currentTaskId], ['idle', null])
      lite.answersAtOnce = true
      assert.equal((await cli(t, 'dispatch', '--target', 'web', '--brief-text', 'Fog signals', '--wait-seconds', '30')).status, 'done')
    })
  })

for (const [who, looker] of Object.entries(LOOKERS))
  test(`a turn has failed when two looks in a row say so (${who})`, async () => {
    await withOutside({}, async (world) => {
      const { lite, slot } = world
      const { id } = await byHand(world).startTask({ briefText: 'Lighthouses', target: 'web', mode: 'web_task' })
      const pollOnce = looker(world)
      const look = async () => (await pollOnce(id))?.status
      lite.showMoment(GAVE_UP)
      assert.equal(await look(), 'running')
      // The user has Gemini try again.
      lite.showMoment('research, the page has begun the next turn by itself')
      assert.equal(await look(), 'running')
      lite.showMoment(GAVE_UP)
      assert.deepEqual([await look(), slot('web-1').status], ['running', 'busy'])
      assert.deepEqual([await look(), slot('web-1').status], ['failed', 'idle'])
    })
  })

for (const [who, looker] of Object.entries(LOOKERS))
  test(`looks that read nothing end a task only if they come one after the other (${who})`, async () => {
    await withOutside({}, async (world) => {
      const { lite } = world
      lite.answersAtOnce = false
      const { id } = await byHand(world).startTask({ briefText: 'Lighthouses', target: 'web' })
      const pollOnce = looker(world)
      const look = async () => (await pollOnce(id))?.status
      const { run } = lite
      let isAway = false
      lite.run = async (script) => (isAway ? [] : run.call(lite, script))
      for (const away of [true, true, false, true, true]) {
        isAway = away
        assert.equal(await look(), 'running')
      }
      assert.equal(await look(), 'failed')
    })
  })

// A research was seen to have an empty turn of which Gemini did not say that it had failed. The report came in the next.
test('a turn without a word has not failed unless Gemini says so', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot } = world
    const orch = byHand(world)
    const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web', mode: 'web_task' })
    lite.showMoment('research, the turn after the sub-agents is empty')
    for (let look = 0; look < 6; look += 1) assert.equal((await orch.pollOnce(id))?.status, 'running')
    lite.showMoment('research, the report is written')
    await orch.pollOnce(id)
    assert.deepEqual([(await orch.pollOnce(id))?.status, slot('web-1').status], ['done', 'idle'])
  })
})

test('a follow-up goes on from the last answer, not from the opening of a research that has failed', async () => {
  await withOutside({}, async (world) => {
    const { lite, task } = world
    const orch = byHand(world)
    const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' })
    for (let look = 0; look < 2; look += 1) await orch.pollOnce(id)
    assert.equal(task(id).status, 'done')

    await orch.startFollowup({ taskId: id, text: 'and the lighthouses' })
    lite.showMoment(AT_WORK)
    await orch.pollOnce(id)
    lite.showMoment(GAVE_UP)
    for (let look = 0; look < 2; look += 1) await orch.pollOnce(id)
    assert.deepEqual([task(id).status, task(id).resultPreview], ['failed', OPENING])

    await orch.startFollowup({ taskId: id, text: 'once more' })
    const [asked] = lite.conversations.at(-1)!.asked
    assert.ok(asked.includes('once more') && asked.includes('The answer 1 to its end.') && !asked.includes(OPENING.trim()), asked)
  })
})

const UNFINISHED = '没有写完的内容'
const CONFIRMED = '已确认结论'

test('a follow-up of a research that has failed gets its opening as such, if there is no answer before it', async () => {
  await withOutside({}, async (world) => {
    const { lite, task } = world
    const orch = byHand(world)
    const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web', mode: 'web_task' })
    lite.showMoment(AT_WORK)
    await orch.pollOnce(id)
    lite.showMoment(GAVE_UP)
    for (let look = 0; look < 2; look += 1) await orch.pollOnce(id)
    assert.equal(task(id).reason, 'no_reply')
    await orch.startFollowup({ taskId: id, text: 'once more' })
    const [asked] = lite.conversations.at(-1)!.asked
    assert.ok(asked.includes(OPENING.trim()) && asked.includes(UNFINISHED) && !asked.includes(CONFIRMED), asked)
  })
})

const TIPS = {
  zh: /有「停止」就点；没有，就等 Gemini 自己写完/,
  en: /press Stop if there is such a button, or else wait until Gemini has finished/,
}
for (const language of ['zh', 'en'] as const)
  for (const ending of ['a cancel', 'the time limit'] as const)
    test(`${ending} while the sub-agents are at work says to wait, as there is no Stop button (${language})`, async () => {
      await withOutside({ language }, async (world) => {
        const { lite, slot, call } = world
        let now = 0
        const orch = byHand(world, () => (now += 1000))
        const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web', mode: 'web_task' })
        lite.showMoment(AT_WORK)
        await orch.pollOnce(id)
        await (ending === 'a cancel' ? orch.cancel(id) : orch.pollUntilSettled(id, 1))
        const { status, result, attention } = await call('status', { task_id: id })
        assert.deepEqual([status, result, slot('web-1').status], [ending === 'a cancel' ? 'cancelled' : 'failed', OPENING, 'error'])
        assert.equal(attention.code, ending === 'a cancel' ? 'stop_unconfirmed' : 'timed_out')
        assert.match(attention.next_steps[0], TIPS[language])
        assert.match(attention.next_steps[1], /slots --release web-1/)

        // What there was by then is no conclusion, whatever Gemini has written since.
        lite.showMoment('research, the report is written')
        await orch.releaseSlot('web-1')
        await orch.startFollowup({ taskId: id, text: 'and which is the oldest?' })
        const [asked] = lite.conversations.at(-1)!.asked
        assert.ok(asked.includes(OPENING.trim()) && asked.includes(UNFINISHED) && !asked.includes(CONFIRMED), asked)

        // That one is answered, so the next goes on from a conclusion.
        for (let look = 0; look < 2; look += 1) await orch.pollOnce(id)
        await orch.startFollowup({ taskId: id, text: 'and the tallest?' })
        const [next] = lite.conversations.at(-1)!.asked
        assert.ok(next.includes('The answer 1 to its end.') && next.includes(CONFIRMED) && !next.includes(UNFINISHED), next)
      })
    })

test('an ordinary reply is done at the second look after it is written to its end', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot } = world
    const orch = byHand(world)
    const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' })
    const look = async () => (await orch.pollOnce(id))?.status
    lite.showMoment('a chat, Stop is gone and the last words are still to come')
    assert.deepEqual([await look(), await look(), await look()], ['running', 'running', 'running'])
    lite.showMoment('a chat, the reply is written')
    assert.deepEqual([await look(), await look(), slot('web-1').status], ['running', 'done', 'idle'])
  })
})

for (const mode of ['readonly_text', 'web_task'])
  test(`a reply that the user stops in the browser is cancelled, with what there is of it, and the slot is free (${mode})`, async (t) => {
    await withOutside({}, async ({ lite, cli, slot, task }) => {
      lite.answersAtOnce = false
      const { task_id: id } = await cli(t, 'dispatch', '--target', 'web', '--mode', mode, '--brief-text', 'Fog signals', '--background')
      while (!task(id).resultPreview) await new Promise((resolve) => setTimeout(resolve, 20))
      let looks = 0
      const { run } = lite
      lite.run = (script) => run.call(lite, script).finally(() => (looks += 1))
      lite.stop()
      if (mode === 'web_task') {
        while (looks < 4 && task(id).status === 'running') await new Promise((resolve) => setTimeout(resolve, 20))
        assert.deepEqual([task(id).status, task(id).resultPreview], ['running', 'The answer 1 so far.\n'], 'gone from the page')
        lite.clock += lite.goneFor
      }
      const { code, status, reason, result } = await cli(t, 'wait', '--task-id', id, '--wait-seconds', '10')
      assert.deepEqual([code, status, reason], [4, 'cancelled', 'stopped_in_browser'])
      assert.deepEqual([result, slot('web-1').status], ['The answer 1 so far.\n', 'idle'])
    })
  })

/** And where it says so. */
const STOPPED_AGAIN = 'a task, the user has stopped it and loaded the page again'
const STOPPED = {
  'a chat, the user has stopped the reply': 'response-info-line span',
  'a task, the user has stopped it': '[class="stopped-task-message"] span',
  [STOPPED_AGAIN]: 'remy-goal-status-footer div div',
}
// The page keeps some of its lines without a word in them, so that there is one does not yet say that it is in use.
for (const [moment, words] of Object.entries(STOPPED))
  test(`a reply has been stopped if the page says so, in whatever words, which are not in the result (${moment})`, async () => {
    await withOutside({}, async (world) => {
      const { lite, slot, task } = world
      const orch = byHand(world)
      const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web' })
      const look = async () => (await orch.pollOnce(id))?.status
      lite.showMoment(moment, words)
      assert.deepEqual([await look(), await look(), await look()], ['running', 'running', 'running'])
      lite.showMoment(moment)
      assert.deepEqual([await look(), await look(), slot('web-1').status], ['running', 'cancelled', 'idle'])
      assert.equal(task(id).resultPreview, 'A horn that is heard when the light\n')
    })
  })

const NOT_STOPPED: Record<string, (turns: El[]) => El[]> = {
  'its sub-agents are still there': (turns) => {
    turns.at(-1)!.append(new El(ROW))
    return turns
  },
  'the task is in another state': (turns) => {
    turns.at(-1)!.querySelector('remy-goal-status-footer div')!.setAttribute('class', 'animate-in status-working')
    return turns
  },
  'only a step of it is cancelled': (turns) => {
    const state = turns.at(-1)!.querySelector('remy-goal-status-footer div')!
    state.remove()
    turns.at(-1)!.querySelector('spark-thinking-steps')!.append(state)
    return turns
  },
  'it was the one before that was stopped': (turns) => [
    ...turns,
    ...[new El('user-query', {}, ['Go on.']), new El('model-response', {}, [new El('message-content', {}, ['It is'])])],
  ],
}
for (const [what, change] of Object.entries(NOT_STOPPED))
  test(`a reply without a toolbar has not been stopped if ${what}`, async () => {
    await withOutside({}, async (world) => {
      const { lite } = world
      const orch = byHand(world)
      const { id } = await orch.startTask({ briefText: 'Fog signals', target: 'web', mode: 'web_task' })
      lite.showMoment(STOPPED_AGAIN)
      const [mine] = lite.conversations
      mine.turns = change(mine.turns!)
      for (let look = 0; look < 4; look += 1) assert.equal((await orch.pollOnce(id))?.status, 'running')
    })
  })

for (const moment of [AT_WORK, THEY_ARE_DONE])
  test(`a cancel says that it has not seen Gemini stop, and holds the slot (${moment})`, async (t) => {
    await withOutside({}, async (world) => {
      const { lite, cli, slot } = world
      const { id } = await byHand(world).startTask({ briefText: 'Lighthouses', target: 'web', mode: 'web_task' })
      lite.showMoment(moment)
      const { status, attention } = await cli(t, 'cancel', '--task-id', id)
      assert.deepEqual([status, slot('web-1').status], ['cancelled', 'error'])
      assert.ok(attention.next_steps.some((step: string) => step.includes('slots --release web-1')), JSON.stringify(attention))
    })
  })
