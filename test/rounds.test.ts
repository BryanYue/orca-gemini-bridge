// A task goes through rounds: the first, then its follow-ups. Whatever still happens to a round that was cancelled or
// ran out of time must not send anything, and must not reach into the round after it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { loadSlots, loadTasks, saveSlots, saveTask } from '../src/core/store.ts'
import { createBridge } from './support/bridge.ts'
import { withFakeGit } from './support/git-repo.ts'
import { withStateSandbox } from './support/sandbox.ts'
import { runQuietly } from './support/surfaces.ts'

for (const round of ['first round', 'follow-up'])
  test(`nothing is sent after a cancel has returned, however long it takes to look at the working tree (${round})`, async () => {
    // Every git command takes a while, as in a large repository.
    await withFakeGit('sleep 0.3; exit 1', () =>
      withStateSandbox(async (stateDir) => {
        const bridge = createBridge(stateDir)
        bridge.gemini.stop = async () => true
        const dir = bridge.projectDir
        if (round === 'follow-up') {
          const { task_id } = JSON.parse(await bridge.call('dispatch', { brief: 'x', target: 'app', dir, background: true }))
          await bridge.orch.cancel(task_id)
        }
        let cancelled = false
        const sends: string[] = []
        bridge.gemini.send = async () => {
          sends.push(cancelled ? 'after the cancel' : 'before')
          return { ok: true }
        }
        const sending =
          round === 'follow-up'
            ? bridge.call('followup', { task_id: loadTasks(stateDir)[0].id, text: 'more', background: true })
            : bridge.call('dispatch', { brief: 'x', target: 'app', dir, background: true })
        // The user cancels as soon as there is something to cancel, unless it has been sent by then.
        const underWay = () => loadTasks(stateDir).find((task) => task.status === 'queued' || task.status === 'running')
        while (!underWay()) await setTimeout(5)
        if (sends.length === 0) {
          assert.equal(JSON.parse(await bridge.call('cancel', { task_id: underWay()!.id })).status, 'cancelled')
          cancelled = true
        }
        const { status } = JSON.parse(await sending)
        assert.deepEqual([status, sends], cancelled ? ['cancelled', []] : ['running', ['before']])
        assert.equal(bridge.slot('app-1').status, cancelled ? 'idle' : 'busy')
      }),
    )
  })

for (const ended of ['ran out of time', 'was cancelled'])
  for (const stopped of [true, false]) {
    const how = `${ended}, ${stopped ? 'stopped' : 'not seen to stop'}`

    test(`the end of a round leaves the slot to the follow-up that has it by then (${how})`, async (tc) => {
      await withStateSandbox(async (stateDir) => {
        const bridge = createBridge(stateDir)
        const { id } = await bridge.start('web')
        // Stopping takes seconds. The user does not wait for it.
        bridge.gemini.stop = async () => {
          assert.equal((await runQuietly(tc, ['slots', '--release', 'web-1'])).code, 0)
          const followup = JSON.parse(await bridge.call('followup', { task_id: id, text: 'more', background: true }))
          assert.deepEqual([followup.status, followup.slot_id], ['running', 'web-1'])
          return stopped
        }
        if (ended === 'was cancelled') await bridge.call('cancel', { task_id: id })
        else await bridge.orch.pollUntilSettled(id, 1)
        assert.deepEqual([bridge.slot('web-1').status, bridge.slot('web-1').currentTaskId], ['busy', id])

        bridge.gemini.look = async () => ({ reachable: true, busy: false, done: true, responseText: 'the new answer' })
        await bridge.orch.pollOnce(id)
        const { status, error, result } = JSON.parse(await bridge.call('status', { task_id: id }))
        assert.deepEqual([status, error, result?.trim()], ['done', undefined, 'the new answer'])
        assert.equal(bridge.slot('web-1').status, 'idle')
      })
    })

    test(`the end of a round leaves a slot alone that the user has released (${how})`, async (tc) => {
      await withStateSandbox(async (stateDir) => {
        const bridge = createBridge(stateDir)
        const { id } = await bridge.start('web')
        bridge.gemini.stop = async () => {
          assert.equal((await runQuietly(tc, ['slots', '--release', 'web-1'])).code, 0)
          return stopped
        }
        if (ended === 'was cancelled') await bridge.call('cancel', { task_id: id })
        else await bridge.orch.pollUntilSettled(id, 1)
        assert.equal(bridge.slot('web-1').status, 'idle')
      })
    })

    test(`the end of a round ends its own slot when the follow-up went to another one (${how})`, async () => {
      await withStateSandbox(async (stateDir) => {
        const bridge = createBridge(stateDir, { maxWebSlots: 2 })
        const { id } = await bridge.start('web')
        bridge.gemini.stop = async () => {
          const followup = JSON.parse(await bridge.call('followup', { task_id: id, text: 'more', background: true }))
          assert.deepEqual([followup.status, followup.slot_id], ['running', 'web-2'])
          return stopped
        }
        if (ended === 'was cancelled') await bridge.call('cancel', { task_id: id })
        else await bridge.orch.pollUntilSettled(id, 1)
        assert.deepEqual([bridge.slot('web-1').status, bridge.slot('web-2').status], [stopped ? 'idle' : 'error', 'busy'])
      })
    })

    test(`the end of a round leaves the slot to a follow-up that has only just taken it (${how})`, async (tc) => {
      await withStateSandbox(async (stateDir) => {
        const bridge = createBridge(stateDir)
        const { id } = await bridge.start('web')
        bridge.gemini.stop = async () => {
          assert.equal((await runQuietly(tc, ['slots', '--release', 'web-1'])).code, 0)
          // What a follow-up stores first, in a process of its own. It has no result file yet.
          saveTask({ ...bridge.task(id), status: 'running' }, stateDir)
          saveSlots(
            loadSlots(stateDir).map((slot) => (slot.id === 'web-1' ? { ...slot, status: 'busy', currentTaskId: id, leasePid: process.pid } : slot)),
            stateDir,
          )
          return stopped
        }
        if (ended === 'was cancelled') await bridge.call('cancel', { task_id: id })
        else await bridge.orch.pollUntilSettled(id, 1)
        assert.deepEqual([bridge.slot('web-1').status, bridge.slot('web-1').currentTaskId], ['busy', id])
      })
    })
  }

test('that a round was not seen to stop is not said of the round after it', async (tc) => {
  await withStateSandbox(async (stateDir) => {
    const bridge = createBridge(stateDir)
    const { id } = await bridge.start('web')
    // While the first is being stopped, the user follows up and cancels that too. The second one stops.
    bridge.gemini.stop = async () => {
      bridge.gemini.stop = async () => true
      assert.equal((await runQuietly(tc, ['slots', '--release', 'web-1'])).code, 0)
      await bridge.call('followup', { task_id: id, text: 'more', background: true })
      assert.equal(JSON.parse(await bridge.call('cancel', { task_id: id })).status, 'cancelled')
      return false
    }
    await bridge.call('cancel', { task_id: id })
    assert.deepEqual([bridge.task(id).status, bridge.task(id).error, bridge.slot('web-1').status], ['cancelled', null, 'idle'])
  })
})

test('a Web follow-up takes along the last answer there is, also after a round that brought none', async () => {
  await withStateSandbox(async (stateDir) => {
    const bridge = createBridge(stateDir)
    const prompts: string[] = []
    const signedOut = { ok: false, needsLogin: true, notSent: true, error: 'signed out' }
    const answers = [
      { ok: true, done: true, responseText: 'Redis or Memcached' },
      signedOut,
      signedOut,
      { ok: true, done: true, responseText: 'Take Redis' },
      signedOut,
      { ok: true, done: true, responseText: 'Yes' },
    ]
    bridge.gemini.send = async (prompt) => {
      prompts.push(prompt)
      return answers.shift()!
    }
    const { task_id } = JSON.parse(await bridge.call('dispatch', { brief: 'Name two caches', target: 'web' }))
    // Signed out three times, and each time the user signs in and sends the same again, as the next steps say.
    for (const text of ['Compare the two', 'Compare the two', 'Compare the two', 'Are you sure?', 'Are you sure?']) {
      await bridge.call('followup', { task_id, text })
    }
    const [first, second] = ['Redis or Memcached', 'Take Redis']
    const taken = prompts.slice(1).map((prompt) => [first, second].filter((answer) => prompt.includes(answer)))
    assert.deepEqual(taken, [[first], [first], [first], [second], [second]])
  })
})
