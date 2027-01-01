// In Task mode Gemini may write an opening, leave the work to sub-agents for a minute or more, and write its report only
// then, in another turn. Meanwhile there is no Stop button. What the page shows is from recordings of the real one, see
// showMoment(). Commands, pollers and scripts are the real ones: see outside.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { reasonText } from '../src/core/reasons.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { withOutside, type Outside } from './support/outside.ts'

const AT_WORK = 'research, the sub-agents are at work'
const THEY_ARE_DONE = 'research, the sub-agents are done'
const GAVE_UP = 'research, the turn after the opening has failed'
const OPENING = 'I have split this up by country. Three agents are on their way.\n'
const REPORT = '# Lighthouses in three countries\n\nNorway leaves most of them to volunteers.\n\nJapan and Chile pay keepers.\n'

/** Every look at the page is made by the test, and is not waited for. */
const byHand = ({ lite, stateDir }: Outside) =>
  new BridgeOrchestrator({
    stateDir,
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

test('a turn has failed when two looks in a row say so', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot } = world
    const orch = byHand(world)
    const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web', mode: 'web_task' })
    const look = async () => (await orch.pollOnce(id))?.status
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

// A research was seen to have an empty turn of which Gemini did not say that it had failed. The report came in the next.
test('a turn without a word has not failed unless Gemini says so', async () => {
  await withOutside({}, async (world) => {
    const { lite, slot } = world
    const orch = byHand(world)
    const { id } = await orch.startTask({ briefText: 'Lighthouses', target: 'web', mode: 'web_task' })
    lite.showMoment(GAVE_UP, 'user-notice')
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
