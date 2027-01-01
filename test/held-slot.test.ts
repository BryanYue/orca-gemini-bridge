// A round that ends while Gemini may still be at work leaves its slot in `error` until the user releases it. What the
// task then says to do next, and what a refused follow-up says, has to lead out of there: this does what they say.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { t } from '../src/core/i18n.ts'
import { bindPollerPidLocked, buildSnapshot, loadSlots, reapDeadLeasesLocked, saveSlots, saveTask } from '../src/core/store.ts'
import type { TargetKind, TaskRecord } from '../src/core/types.ts'
import { snapshotToView, toTaskView } from '../src/worker.ts'
import { createBridge, runJson, type Bridge } from './support/bridge.ts'
import { withStateSandbox } from './support/sandbox.ts'
import { runQuietly } from './support/surfaces.ts'

const LANGUAGES = ['zh', 'en'] as const
/** No process has this pid, so it stands for a poller that died. */
const DEAD_PID = 2 ** 31 - 2

type Attention = { code: string; phase: string; retry_safe: boolean; next_steps: string[] }
type Reply = { code: string; error: string; attention: Attention }

const timeOut = ({ orch }: Bridge, task: TaskRecord) => orch.pollUntilSettled(task.id, 1)
const loseThePoller = async (bridge: Bridge, task: TaskRecord, over: Partial<TaskRecord> = {}) => {
  const { stateDir } = bridge
  saveTask({ ...bridge.task(task.id), workerPid: DEAD_PID, ...over }, stateDir)
  saveSlots(loadSlots(stateDir).map((slot) => ({ ...slot, leasePid: slot.leasePid && DEAD_PID })), stateDir)
  await reapDeadLeasesLocked(stateDir)
}

type Ending = [name: string, target: TargetKind, code: string, end: (bridge: Bridge, task: TaskRecord) => Promise<unknown>]
const OUT_OF_TIME: Ending[] = [
  ['ran out of time', 'web', 'timed_out', timeOut],
  ['ran out of time', 'app', 'timed_out', timeOut],
  ['was not approved in time', 'app', 'timed_out', async ({ orch, gemini }, task) => {
    gemini.asks = true
    await orch.pollOnce(task.id)
    gemini.clock += 11 * 60_000
    await orch.pollOnce(task.id)
    gemini.asks = false
  }],
]
const ENDINGS: Ending[] = [
  ...OUT_OF_TIME,
  ['lost its poller', 'web', 'tracking_lost', loseThePoller],
  ['lost its poller', 'app', 'tracking_lost', loseThePoller],
  ['got no poller', 'web', 'tracking_lost', ({ stateDir }, task) => bindPollerPidLocked(task.id, task.slotId, null, stateDir)],
  // Stopping takes seconds, and the record says how the round ended before it begins.
  ['lost its poller while it was being stopped', 'web', 'timed_out', (bridge, task) =>
    loseThePoller(bridge, task, { status: 'failed', reason: 'timeout', error: 'too long' })],
  ['was cancelled by a process that died', 'web', 'stop_unconfirmed', (bridge, task) =>
    loseThePoller(bridge, task, { status: 'cancelled', reason: 'user_cancelled' })],
]

/** The commands the steps give, as one would type them after `orca-gemini-bridge`. */
const commandsIn = (steps: string[]) =>
  steps.flatMap((step) => [...step.matchAll(/`orca-gemini-bridge ([^`]+)`/g)].map((found) => found[1].split(' ')))

/**
 * A Web chat that is still being written opens as an empty one in any other tab. So a Web task first names the tab it
 * was sent from, as ego lite does, and only then Gemini, for when that tab is gone. Gemini.app never speaks of it.
 */
function assertLooksInOwnTab(steps: string[], target: TargetKind, space: string) {
  const all = steps.join('\n')
  const [ownTab, gemini] = [all.indexOf('ego lite'), all.search(/到 Gemini 里|in Gemini/)]
  if (target === 'app') return assert.equal(ownTab, -1, all)
  assert.ok(ownTab >= 0 && ownTab < gemini && all.includes(space), all)
  for (const step of steps) assert.ok((step.match(/。|\.(?= |$)/g) ?? []).length <= 2, `more than two sentences: ${step}`)
}

for (const language of LANGUAGES)
  for (const [name, target, code, end] of ENDINGS)
    test(`a task that ${name}: what it says leads to a follow-up that is taken (${target}, ${language})`, async (tc) => {
      await withStateSandbox(async (stateDir) => {
        const bridge = createBridge(stateDir, { language })
        const task = await bridge.start(target)
        await end(bridge, task)
        const { id, slotId } = task
        const release = ['slots', '--release', slotId!]
        assert.equal(bridge.slot(slotId!).status, 'error')

        const { attention } = (await runJson(tc, 'status', '--task-id', id)) as Reply
        assert.deepEqual([attention?.code, attention?.phase, attention?.retry_safe], [code, 'after_send', false])
        const steps = attention.next_steps
        assert.deepEqual(commandsIn(steps), [release])
        // Only a task that ran out of time offers a follow-up, and that comes after the release.
        const [released, followedUp] = [/--release/, /追问|follow up/].map((what) => steps.findIndex((step) => what.test(step)))
        assert.ok(code === 'timed_out' ? followedUp > released : followedUp === -1, steps.join('\n'))
        assertLooksInOwnTab(steps, target, 'gemini-bridge-web-1')

        // The same in every place.
        const plain = (await runQuietly(tc, ['status', '--task-id', id])).text
        for (const step of steps) assert.ok(plain.includes(`\n  - ${step}\n`), plain)
        assert.deepEqual(JSON.parse(await bridge.call('status', { task_id: id })).attention, attention)
        assert.deepEqual(toTaskView(bridge.task(id), undefined, language).attention, attention)

        // Whoever follows up at once is told the way, and not to wait for a task that is not there.
        const refused = (await runJson(tc, 'followup', '--task-id', id, '--text', 'more')) as Reply
        assert.equal(refused.code, 'busy')
        assert.deepEqual([refused.attention.code, refused.attention.phase, refused.attention.retry_safe], ['busy', 'before_send', true])
        const way = refused.attention.next_steps
        assert.deepEqual(commandsIn(way), [release])
        assertLooksInOwnTab(way, target, 'gemini-bridge-web-1')
        for (const step of t(language).nextSteps.busy({ unsent: true })) assert.ok(!way.includes(step), step)
        const said = [
          (await runQuietly(tc, ['followup', '--task-id', id, '--text', 'more'])).text,
          await bridge.call('followup', { task_id: id, text: 'more' }),
        ]
        for (const text of said) for (const step of way) assert.ok(`${text}\n`.includes(`\n  - ${step}\n`), text)

        assert.equal((await runQuietly(tc, commandsIn(way)[0])).code, 0)
        const taken = JSON.parse(await bridge.call('followup', { task_id: id, text: 'more', background: true }))
        assert.deepEqual([taken.status, taken.slot_id, taken.attention], ['running', slotId, undefined])
        assert.equal('slotHeld' in bridge.task(id), false)
      })
    })

for (const language of LANGUAGES)
  for (const [name, target, code, end] of OUT_OF_TIME)
    test(`a task that ${name} and was seen to stop sends nobody to look whether it stopped (${target}, ${language})`, async (tc) => {
      await withStateSandbox(async (stateDir) => {
        const bridge = createBridge(stateDir, { language })
        bridge.gemini.stop = async () => true
        const task = await bridge.start(target)
        await end(bridge, task)
        const { id, slotId } = task
        assert.equal(bridge.slot(slotId!).status, 'idle')

        const { attention } = (await runJson(tc, 'status', '--task-id', id)) as Reply
        assert.deepEqual([attention.code, attention.phase, attention.retry_safe], [code, 'after_send', false])
        // Where the answer is and how to go on. It is the last thing that a task nobody saw stop says, too.
        const unseen = t(language).nextSteps.timed_out({ unsent: false, target, space: task.taskSpaceName, heldSlot: slotId })
        assert.deepEqual(attention.next_steps, unseen.slice(-1))
        assert.match(attention.next_steps[0], /result\.md/)
        assert.match(attention.next_steps[0], /追问|follow up/)
        assert.equal(unseen.length, 3)
        assert.ok(unseen.slice(0, -1).every((step) => !/result\.md/.test(step)), unseen.join('\n'))

        // The same in every place.
        const plain = (await runQuietly(tc, ['status', '--task-id', id])).text
        for (const step of unseen) assert.equal(plain.includes(step), step === unseen.at(-1), plain)
        assert.deepEqual(JSON.parse(await bridge.call('status', { task_id: id })).attention, attention)
        assert.deepEqual(toTaskView(bridge.task(id), undefined, language).attention, attention)

        const taken = JSON.parse(await bridge.call('followup', { task_id: id, text: 'more', background: true }))
        assert.deepEqual([taken.status, taken.slot_id, taken.attention], ['running', slotId, undefined])
        assert.equal('slotHeld' in bridge.task(id), false)
      })
    })

for (const language of LANGUAGES)
  test(`a slot in use is waited for (${language})`, async (tc) => {
    await withStateSandbox(async (stateDir) => {
      const bridge = createBridge(stateDir, { language })
      bridge.gemini.stop = async () => true
      const task = await bridge.start('web')
      await timeOut(bridge, task)
      await bridge.start('web')
      const refused = (await runJson(tc, 'followup', '--task-id', task.id, '--text', 'more')) as Reply
      assert.equal(refused.code, 'busy')
      assert.deepEqual(refused.attention.next_steps, [t(language).nothingSent, ...t(language).nextSteps.busy({ unsent: true })])
      assert.deepEqual(commandsIn(refused.attention.next_steps), [])
    })
  })

test('a slot is not held for a task that was seen to stop, also if its process died before it gave the slot back', async () => {
  await withStateSandbox(async (stateDir) => {
    const bridge = createBridge(stateDir)
    bridge.gemini.stop = async () => true
    const task = await bridge.start('web')
    const held = loadSlots(stateDir)
    await timeOut(bridge, task)
    saveSlots(held, stateDir)
    await loseThePoller(bridge, task)
    assert.equal(bridge.slot('web-1').status, 'idle')
    assert.equal(toTaskView(bridge.task(task.id)).attention!.next_steps.length, 1)
  })
})

for (const language of LANGUAGES)
  for (const [name, target, , end] of OUT_OF_TIME)
    test(`a task that ${name} says what to do once it is known whether Gemini has stopped (${target}, ${language})`, async (tc) => {
      await withStateSandbox(async (stateDir) => {
        const bridge = createBridge(stateDir, { language })
        const task = await bridge.start(target)
        const status = ['status', '--task-id', task.id]
        // What the places say while it is being stopped.
        let waited = { code: -1, text: '' }
        let shown = ''
        const said: Attention[] = []
        bridge.gemini.stop = async () => {
          waited = await runQuietly(tc, ['wait', '--task-id', task.id, '--wait-seconds', '0.01'])
          shown = (await runQuietly(tc, status)).text
          said.push(
            (await runJson(tc, ...status)).attention,
            (await runJson(tc, 'status', '--all')).tasks[0].attention,
            JSON.parse(await bridge.call('status', { task_id: task.id, wait_seconds: 0.01 })).attention,
            snapshotToView(buildSnapshot(stateDir)).tasks[0].attention!,
          )
          return false
        }
        await end(bridge, task)
        const known = t(language).nextSteps.timed_out({ unsent: false, target, space: task.taskSpaceName, heldSlot: task.slotId })
        assert.equal(said.length, 4)
        for (const attention of said) assert.deepEqual(attention, said[0])
        assert.deepEqual([said[0].code, said[0].phase, said[0].retry_safe], ['timed_out', 'after_send', false])
        const [step, ...more] = said[0].next_steps
        assert.deepEqual(more, [])
        assert.match(step, /还在确认.*再查一次状态|Still checking.*again in a moment/)
        assert.equal(waited.code, 1)
        for (const text of [waited.text, shown]) {
          assert.ok(text.includes(`\n  - ${step}\n`), text)
          for (const other of known) assert.ok(!text.includes(other), text)
        }
        assert.deepEqual(((await runJson(tc, ...status)) as Reply).attention.next_steps, known)
      })
    })

for (const stopped of [true, false])
  test(`wait tells how stopping a task that ran out of time went: ${stopped ? 'it stopped' : 'nobody can tell'}`, async (tc) => {
    await withStateSandbox(async (stateDir) => {
      const bridge = createBridge(stateDir, { language: 'en' })
      const task = await bridge.start('web')
      const wait = ['wait', '--task-id', task.id]
      let waited: Promise<Reply> | undefined
      bridge.gemini.stop = async () => {
        assert.equal(bridge.task(task.id).status, 'failed')
        // It has ended, so whoever does not wait any longer is told that.
        assert.equal((await runQuietly(tc, [...wait, '--wait-seconds', '0.01'])).code, 1)
        waited = runJson(tc, ...wait)
        await setTimeout(50)
        return stopped
      }
      await timeOut(bridge, task)
      const told = (await waited)!
      assert.equal(told.error, bridge.task(task.id).error)
      assert.deepEqual(commandsIn(told.attention.next_steps), stopped ? [] : [['slots', '--release', 'web-1']])
    })
  })

test('a follow-up that threw: the task speaks of its slot only while that waits for the user', async () => {
  for (const released of [true, false])
    await withStateSandbox(async (stateDir) => {
      const bridge = createBridge(stateDir, { language: 'en', maxWebSlots: 2 })
      const task = await bridge.start('web')
      await timeOut(bridge, task)
      if (released) await bridge.orch.releaseSlot('web-1')
      bridge.gemini.send = async () => {
        throw new Error('boom')
      }
      await assert.rejects(bridge.orch.startFollowup({ taskId: task.id, text: 'more' }), /boom/)
      assert.equal(bridge.slot('web-1').status, released ? 'idle' : 'error')
      const { attention } = toTaskView(bridge.task(task.id))
      assert.deepEqual(commandsIn(attention!.next_steps), released ? [] : [['slots', '--release', 'web-1']])
    })
})

for (const language of LANGUAGES)
  test(`nobody sends a message again because they cannot see it in Gemini yet (${language})`, async () => {
    await withStateSandbox(async (stateDir) => {
      const bridge = createBridge(stateDir, { language, maxWebSlots: 2 })
      const task = await bridge.start('web')
      await timeOut(bridge, task)
      // web-1 waits for the user, so this goes out in web-2, whether it is seen to or not.
      for (const send of [
        async () => ({ ok: false, maybeSent: true }),
        async () => { throw new Error('boom') },
      ]) {
        bridge.gemini.send = send
        await bridge.orch.startFollowup({ taskId: task.id, text: 'more' }).catch(() => {})
        const { slotId, status } = bridge.task(task.id)
        const { attention } = toTaskView(bridge.task(task.id))
        assert.equal(status, 'failed')
        assertLooksInOwnTab(attention!.next_steps, 'web', `gemini-bridge-${slotId}`)
        await bridge.orch.releaseSlot('web-2')
      }

      const steps = (over: Partial<TaskRecord>) =>
        toTaskView({ ...bridge.task(task.id), status: 'failed', reason: 'maybe_sent', ...over }).attention!.next_steps
      const later = /几分钟|few minutes/
      assert.ok(steps({}).some((step) => later.test(step)))
      const app = steps({ target: 'app', slotId: 'app-1', taskSpaceName: null })
      assertLooksInOwnTab(app, 'app', '')
      assert.ok(!app.some((step) => later.test(step)), app.join('\n'))
      // A record without the name still says where.
      const unnamed = steps({ taskSpaceName: null })
      assertLooksInOwnTab(unnamed, 'web', '')
      assert.ok(!unnamed.join().includes('null'), unnamed.join('\n'))
    })
  })

test('replies carry the steps and not the field they come from', async (tc) => {
  await withStateSandbox(async (stateDir) => {
    const bridge = createBridge(stateDir, { language: 'en' })
    const task = await bridge.start('web')
    await timeOut(bridge, task)
    assert.equal(bridge.task(task.id).slotHeld, true)
    for (const reply of [
      await runJson(tc, 'status', '--task-id', task.id),
      (await runJson(tc, 'status', '--all')).tasks[0],
      JSON.parse(await bridge.call('status', { task_id: task.id })),
      JSON.parse(await bridge.call('status', { all: true })).tasks[0],
      toTaskView(bridge.task(task.id)),
    ]) {
      assert.equal('slotHeld' in reply, false)
      assert.equal(commandsIn(reply.attention.next_steps).length, 1)
    }
  })
})
