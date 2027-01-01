// A round that is cancelled before Send was pressed is not sent any more. Commands, drivers and scripts are the real
// ones: see outside.ts.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { t as texts, type BridgeLanguage } from '../src/core/i18n.ts'
import { withLock } from '../src/core/lock.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { reasonText } from '../src/core/reasons.ts'
import type { TargetKind, TaskRecord } from '../src/core/types.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { withOutside, type Outside } from './support/outside.ts'

const SECRET = 'never mind this one'
const TARGETS = ['web', 'app'] as const
const ROUNDS = ['first round', 'follow-up'] as const
type Round = (typeof ROUNDS)[number]

interface Sending {
  id: string
  /** What the cancel said, and what the dispatch said. */
  cancelled: Record<string, any>
  sent: Record<string, any>
}

/** What Gemini has been sent, conversation by conversation. */
const asked = ({ lite, app }: Outside, target: TargetKind) =>
  target === 'web' ? lite.conversations.map((one) => one.asked) : app.conversations.map((one) => one.sent)

/** What the user would find in the input box. Gemini.app shows a hint there if it is empty. */
async function draft({ lite, app }: Outside, target: TargetKind): Promise<string> {
  if (target === 'web') return lite.spaces.flatMap((space) => space.tabs).map((tab) => tab.input.textContent).join()
  const { treeText } = (await app.getAppState()).snapshot
  return treeText.match(/text entry area \(settable\) (?:接下来做什么？|分配任务)(.*)$/m)![1].trim()
}

const args = ({ projectDir }: Outside, target: TargetKind) => (target === 'web' ? {} : { dir: projectDir })

/** The answer of a first round, from which a follow-up goes on. */
async function firstRound(world: Outside, t: TestContext, target: TargetKind): Promise<TaskRecord> {
  const { call, cli, task, app } = world
  const { task_id: id } = await call('dispatch', { target, brief: 'the first', background: true, ...args(world, target) })
  if (target === 'app') {
    writeFileSync(task(id).resultPath, 'The answer 1 to its end.\nDONE\n')
    app.conversations[0].state = 'idle'
  }
  assert.equal((await cli(t, 'wait', '--task-id', id, '--wait-seconds', '30')).status, 'done')
  return task(id)
}

/** Sends a round, and cancels it from another command once `hook` has been reached. Waits until both are done. */
async function cancelAt(
  world: Outside,
  t: TestContext,
  target: TargetKind,
  before: TaskRecord | null,
  hook: (reached: () => Promise<void>) => void,
  cancel = (id: string): Promise<any> => world.cli(t, 'cancel', '--task-id', id),
): Promise<Sending> {
  const { call, slot, task } = world
  let id = ''
  let cancelling: Promise<any> | undefined
  hook(async () => {
    if (cancelling) return
    id = slot(`${target}-1`).currentTaskId!
    cancelling = cancel(id)
    while (task(id).status !== 'cancelled') await setTimeout(5)
  })
  const sent = await (before
    ? call('followup', { task_id: before.id, text: SECRET, background: true })
    : call('dispatch', { target, brief: SECRET, background: true, ...args(world, target) }))
  assert.ok(cancelling, 'the hook was not reached')
  return { id, sent, cancelled: await cancelling }
}

/** The text is in the input box, and next the bridge would press Send. */
const onceWritten =
  ({ lite, app }: Outside, target: TargetKind) =>
  (reached: () => Promise<void>) => {
    if (target === 'web') return void (lite.onFilled = reached)
    const { setValue } = app
    app.setValue = async (...args) => {
      const done = await setValue.apply(app, args)
      if (args[2]) await reached()
      return done
    }
  }

for (const target of TARGETS)
  for (const round of ROUNDS)
    test(`cancelled before Send is pressed: it is not sent, and nothing is left of it (${target}, ${round})`, async (t) => {
      await withOutside({}, async (world) => {
        const { cli, call, slot, task } = world
        const before = round === 'follow-up' ? await firstRound(world, t, target) : null
        const askedBefore = structuredClone(asked(world, target))
        const { id, cancelled, sent } = await cancelAt(world, t, target, before, onceWritten(world, target))

        assert.deepEqual(asked(world, target), askedBefore)
        assert.equal(await draft(world, target), '')
        assert.equal(task(id).notSent, true)
        const { status, currentTaskId, lastError } = slot(`${target}-1`)
        assert.deepEqual([status, currentTaskId, lastError], ['idle', null, null])
        for (const reply of [cancelled, sent, await cli(t, 'status', '--task-id', id), await call('status', { task_id: id })]) {
          assert.deepEqual(
            [reply.status, reply.reason, reply.message, reply.error, reply.attention],
            ['cancelled', 'user_cancelled', texts('zh').nothingSent, undefined, undefined],
          )
        }
        if (!before) return

        // The rounds before are as they were, and the next one goes on from there.
        const { followups, convTitle } = task(id)
        assert.equal(readFileSync(followups[0].resultPath, 'utf8'), readFileSync(before.resultPath, 'utf8'))
        assert.equal(convTitle, before.convTitle)
        const next = await call('followup', { task_id: id, text: 'once more', background: true })
        assert.deepEqual([next.status, next.attention], ['running', undefined])
        const all = asked(world, target)
        const last = target === 'web' ? all.at(-1)!.at(-1)! : all[0].at(-1)!
        assert.deepEqual(all.map((one) => one.length), target === 'web' ? [1, 1] : [2])
        if (target === 'web') assert.ok(last.includes('once more') && last.includes('The answer 1 to its end.'), last)
        await cli(t, 'cancel', '--task-id', id)
      })
    })

test('cancelled while the page is still being opened: the text is not even written', async (t) => {
  await withOutside({}, async (world) => {
    const { lite, slot } = world
    const { cancelled } = await cancelAt(world, t, 'web', null, (reached) => (lite.onGoto = reached))
    assert.deepEqual([cancelled.message, lite.written, slot('web-1').status], [texts('zh').nothingSent, [], 'idle'])
  })
})

for (const round of ROUNDS)
  test(`cancelled while another task has the window of Gemini.app: nothing is done there (${round})`, async (t) => {
    await withOutside({}, async (world) => {
      const { app, call, cli, slot, task } = world
      const before = round === 'follow-up' ? await firstRound(world, t, 'app') : null
      const written = app.log.filter((entry) => entry.startsWith('write:')).length
      let sending!: Promise<any>
      let cancelling!: Promise<any>
      await withLock('gemini-app-ui', async () => {
        sending = before
          ? call('followup', { task_id: before.id, text: SECRET, background: true })
          : call('dispatch', { target: 'app', brief: SECRET, background: true, ...args(world, 'app') })
        let id: string | null = null
        while (!id || !['queued', 'running'].includes(task(id)?.status)) {
          await setTimeout(5)
          id = slot('app-1').currentTaskId
        }
        cancelling = cli(t, 'cancel', '--task-id', id)
        while (task(id).status !== 'cancelled') await setTimeout(5)
      })
      // Whichever of the two gets the window first. The cancel cannot tell if it is the one.
      assert.equal((await cancelling).status, 'cancelled')
      const { task_id: id } = await sending
      assert.equal(app.log.filter((entry) => entry.startsWith('write:')).length, written)
      assert.deepEqual([task(id).notSent, task(id).error, slot('app-1').status], [true, null, 'idle'])
    })
  })

for (const target of TARGETS)
  for (const language of ['zh', 'en'] as BridgeLanguage[])
    for (const isLeft of [false, true])
      test(`the command says that nothing was sent${isLeft ? ', and that the text is still there' : ''} (${target}, ${language})`, async (t) => {
        await withOutside({ language }, async (world) => {
          const { lite, app, say, slot, call } = world
          if (isLeft) {
            lite.keepsText = true
            const { setValue } = app
            app.setValue = async (...args) => (args[2] ? setValue.apply(app, args) : { ok: true })
          }
          const { id, cancelled } = await cancelAt(world, t, target, null, onceWritten(world, target), async (id) =>
            say(t, 'cancel', '--task-id', id),
          )
          const left = reasonText(language).textLeft[target]
          const said =
            language === 'zh'
              ? `已中止任务 ${id}，这次没有发给 Gemini${isLeft ? `。${left}` : ''}\n`
              : `Cancelled task ${id}. Nothing reached Gemini${isLeft ? `. ${left}` : ''}\n`
          assert.equal(String(cancelled), said)
          assert.equal((await draft(world, target)) !== '', isLeft)
          const { message, error, attention } = await call('status', { task_id: id })
          assert.deepEqual(
            [message, error, attention, slot(`${target}-1`).status],
            [texts(language).nothingSent, isLeft ? left : undefined, undefined, 'idle'],
          )
        })
      })

test('cancelled when Send is being pressed already: it is stopped, as before', async (t) => {
  await withOutside({}, async (world) => {
    const { lite, slot, task } = world
    lite.answersAtOnce = false
    const { id, sent } = await cancelAt(world, t, 'web', null, (reached) => (lite.onPress = reached))
    assert.deepEqual(asked(world, 'web').map((one) => one.length), [1])
    assert.deepEqual([lite.conversations[0].writing, slot('web-1').status], [false, 'idle'])
    assert.deepEqual([sent.status, sent.message, sent.error, task(id).notSent], ['cancelled', undefined, undefined, undefined])
  })
})

test('a cancel that the dispatch does not answer in time says that it is not known, and the dispatch corrects it', async () => {
  await withOutside({}, async ({ stateDir, lite, slot, task }) => {
    let waited = 0
    const orch = new BridgeOrchestrator({
      stateDir,
      appDriver: {} as never,
      webDriver: new GeminiWebDriver({
        runner: { runScript: async (script) => ({ ok: true, stdout: (await lite.run(script)).join('\n'), stderr: '' }) },
        sleep: async (ms) => void (waited += ms),
      }),
    })
    // What the tab shows is the task before, so there is nothing to tell from it.
    const first = await orch.startTask({ briefText: 'the first', target: 'web' })
    assert.equal((await orch.pollUntilSettled(first.id, 1)).status, 'done')
    lite.onFilled = async () => {
      const cancelled = await orch.cancel(slot('web-1').currentTaskId!)
      assert.deepEqual([cancelled.error, slot('web-1').status], [reasonText('zh').stopUnconfirmed.web, 'error'])
    }
    const { id } = await orch.startTask({ briefText: SECRET, target: 'web' })
    assert.equal(lite.conversations.length, 1)
    assert.deepEqual([task(id).status, task(id).notSent, task(id).error, slot('web-1').status], ['cancelled', true, null, 'idle'])
    // With the stop script, which takes 5 s at most by then, it is no longer than it was.
    assert.ok(waited > 5000 && waited <= 10_000, `${waited} ms`)
  })
})
