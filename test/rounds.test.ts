// A task goes through rounds: the first, then its follow-ups. Whatever still happens to a round that was cancelled or
// ran out of time must not send anything, and must not reach into the round after it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { saveConfig } from '../src/core/config.ts'
import { t } from '../src/core/i18n.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { loadSlots, loadTasks, saveSlots, saveTask } from '../src/core/store.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { createBridge } from './support/bridge.ts'
import { withFakeGit } from './support/git-repo.ts'
import { withOutside } from './support/outside.ts'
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

const until = async (isSo: () => boolean) => {
  while (!isSo()) await setTimeout(5)
}

for (const round of ['first round', 'follow-up'])
  for (const progress of ['is still loading', 'has been sent'])
    test(`a dispatch that was cancelled and comes back late leaves a follow-up alone that ${progress} (${round})`, async (tc) => {
      await withOutside({}, async ({ stateDir, lite, call, cli, slot, task }) => {
        saveConfig({ maxWebSlots: 2 }, stateDir)
        let id = ''
        if (round === 'follow-up') {
          id = (await call('dispatch', { target: 'web', brief: 'the first', background: true })).task_id
          assert.equal((await cli(tc, 'wait', '--task-id', id, '--wait-seconds', '30')).status, 'done')
        }
        const sentBefore = lite.conversations.length
        lite.answersAtOnce = false
        // From here on a page goes on loading until the test lets it.
        const load: Array<() => void> = []
        lite.onGoto = () => new Promise<void>((resolve) => void load.push(resolve))

        const sending = id
          ? call('followup', { task_id: id, text: 'the late one', background: true })
          : call('dispatch', { target: 'web', brief: 'the late one', background: true })
        await until(() => load.length === 1)
        id = slot('web-1').currentTaskId!
        const cancelling = cli(tc, 'cancel', '--task-id', id)
        await until(() => task(id).status === 'cancelled')
        const following = call('followup', { task_id: id, text: 'the next one', background: true })
        await until(() => load.length === 2)
        if (progress === 'has been sent') {
          load[1]()
          assert.equal((await following).status, 'running')
        }

        const state = () => {
          const { status, resultPath, reason, error, notSent, workerPid } = task(id)
          const { status: slotStatus, currentTaskId, leasePid } = slot('web-2')
          return { status, resultPath, reason, error, notSent, workerPid, slotStatus, currentTaskId, leasePid }
        }
        const before = state()
        assert.deepEqual([before.status, before.slotStatus, before.currentTaskId], ['running', 'busy', id])
        load[0]()
        const late = await sending
        // Whoever sent the late one must not look after the next one as well: it would be looked at while it is loading.
        assert.deepEqual(state(), before)
        assert.deepEqual([late.status, late.message, late.attention], ['cancelled', t('zh').nothingSent, undefined])
        assert.equal((await cancelling).status, 'cancelled')
        assert.deepEqual([slot('web-1').status, slot('web-1').currentTaskId, slot('web-1').lastError], ['idle', null, null])

        load[1]()
        const next = await following
        assert.deepEqual([next.status, next.attention], ['running', undefined])
        const sent = lite.conversations.slice(sentBefore)
        assert.deepEqual(sent.map(({ asked }) => asked.map((words) => words.includes('the next one'))), [[true]])
        sent[0].writing = false
        const done = await cli(tc, 'wait', '--task-id', id, '--wait-seconds', '30')
        assert.deepEqual([done.code, done.status, done.attention], [0, 'done', undefined])
        assert.deepEqual([slot('web-1').status, slot('web-2').status], ['idle', 'idle'])
      })
    })

test('a dispatch that comes back after the cancel has given up gives its slot back, and leaves the follow-up alone', async () => {
  await withOutside({}, async ({ stateDir, lite, slot, task }) => {
    saveConfig({ maxWebSlots: 2 }, stateDir)
    lite.answersAtOnce = false
    const orch = new BridgeOrchestrator({
      stateDir,
      appDriver: {} as never,
      webDriver: new GeminiWebDriver({
        runner: { runScript: async (script) => ({ ok: true, stdout: (await lite.run(script)).join('\n'), stderr: '' }) },
        sleep: async () => {},
      }),
    })
    const seen: unknown[] = []
    lite.onGoto = async () => {
      lite.onGoto = async () => {}
      const { id } = await orch.cancel(slot('web-1').currentTaskId!)
      seen.push(slot('web-1').status)
      await orch.startFollowup({ taskId: id, text: 'the next one' })
      seen.push(task(id), slot('web-2'))
    }
    const { id, status, notSent } = await orch.startTask({ briefText: 'the late one', target: 'web' })
    assert.deepEqual([status, notSent], ['cancelled', true])
    assert.deepEqual(seen, ['error', task(id), slot('web-2')])
    assert.deepEqual([task(id).status, slot('web-2').status, slot('web-1').status], ['running', 'busy', 'idle'])
  })
})

for (const later of ['follow-up', 'other task'])
  test(`a cancel that is still waiting for the dispatch does not stop the ${later} that has the slot by then`, async () => {
    await withOutside({}, async ({ stateDir, lite, slot, task }) => {
      lite.answersAtOnce = false
      let isOver = false
      const orch = new BridgeOrchestrator({
        stateDir,
        appDriver: {} as never,
        webDriver: new GeminiWebDriver({
          runner: { runScript: async (script) => ({ ok: true, stdout: (await lite.run(script)).join('\n'), stderr: '' }) },
          // The cancel waits until the other one has been sent, and then to the end of its time.
          sleep: () => until(() => isOver),
        }),
      })
      const load: Array<() => void> = []
      lite.onGoto = () => new Promise<void>((resolve) => void load.push(resolve))
      const sending = orch.startTask({ briefText: 'the late one', target: 'web' })
      await until(() => load.length === 1)
      const id = slot('web-1').currentTaskId!
      const cancelling = orch.cancel(id)
      await until(() => task(id).status === 'cancelled')
      await orch.releaseSlot('web-1')
      lite.onGoto = async () => {}
      const next = await (later === 'follow-up'
        ? orch.startFollowup({ taskId: id, text: 'the next one' })
        : orch.startTask({ briefText: 'the next one', target: 'web' }))
      assert.deepEqual([next.status, next.slotId, lite.conversations[0].writing], ['running', 'web-1', true])
      const before = [task(next.id), slot('web-1')]

      isOver = true
      const cancelled = await cancelling
      assert.deepEqual([cancelled.status, cancelled.error, lite.conversations[0].writing], ['cancelled', null, true])
      load[0]()
      const late = await sending
      assert.deepEqual([late.status, late.notSent, lite.conversations.map(({ writing }) => writing)], ['cancelled', true, [true]])
      assert.deepEqual([task(next.id), slot('web-1')], before)
    })
  })

for (const target of ['web', 'app'] as const)
  for (const round of ['first round', 'follow-up'])
    for (const [how, result, stopped, left] of [
      ['it did not send', { ok: false, notSent: true }, false, 'idle'],
      ['it sent, and that was seen to stop', { ok: true }, true, 'idle'],
      ['it sent, and that was not seen to stop', { ok: true }, false, 'error'],
      ['it threw', null, false, 'error'],
    ] as const)
      test(`whatever a late dispatch brings, the follow-up keeps its record and its slot: ${how} (${target}, ${round})`, async (tc) => {
        await withStateSandbox(async (stateDir) => {
          const bridge = createBridge(stateDir, { maxWebSlots: 2 })
          const { gemini, projectDir, slot, task } = bridge
          const ask = async (name: string, args: object) => JSON.parse(await bridge.call(name, args))
          // On the Web the follow-up goes to another slot. In Gemini.app there is only the one with the conversation.
          const [own, next] = target === 'web' ? ['web-1', 'web-2'] : ['app-1', 'app-1']
          let id = ''
          if (round === 'follow-up') {
            id = (await bridge.start(target)).id
            gemini.stop = async () => true
            await ask('cancel', { task_id: id })
          }
          let before: unknown
          let stops = 0
          gemini.stop = async () => false
          gemini.send = async () => {
            gemini.send = async () => ({ ok: true })
            id = slot(own).currentTaskId!
            await ask('cancel', { task_id: id })
            if (target === 'app') await runQuietly(tc, ['slots', '--release', own])
            await ask('followup', { task_id: id, text: 'more', background: true })
            before = structuredClone([task(id), slot(next)])
            gemini.stop = async () => {
              stops += 1
              return stopped
            }
            if (!result) throw new Error('thrown late')
            return result
          }
          const late = await (id
            ? bridge.call('followup', { task_id: id, text: 'the late one', background: true })
            : bridge.call('dispatch', { target, brief: 'the late one', background: true, ...(target === 'app' ? { dir: projectDir } : {}) }))
          assert.deepEqual([task(id).status, slot(next).status, slot(next).currentTaskId], ['running', 'busy', id])
          assert.deepEqual([task(id), slot(next)], before)
          if (result) assert.equal(JSON.parse(late).status, 'cancelled')
          else assert.ok(late.includes('thrown late'), late)
          if (target === 'web') assert.equal(slot(own).status, left)
          // Stop in Gemini.app is that of the conversation, which both are in.
          assert.equal(stops, target === 'web' && result?.ok ? 1 : 0)
        })
      })

test('a late dispatch leaves a follow-up alone that has only just taken another slot', async () => {
  await withStateSandbox(async (stateDir) => {
    const { gemini, slot, start, task } = createBridge(stateDir, { maxWebSlots: 2 })
    let before: unknown
    gemini.send = async () => {
      // What a cancel and a follow-up store first, in processes of their own. The later round has no result file yet.
      const id = slot('web-1').currentTaskId!
      saveTask({ ...task(id), status: 'running', slotId: 'web-2' }, stateDir)
      saveSlots(
        loadSlots(stateDir).map((one) => (one.id === 'web-2' ? { ...one, status: 'busy', currentTaskId: id, leasePid: process.pid } : one)),
        stateDir,
      )
      before = [task(id), slot('web-2')]
      return { ok: false, notSent: true }
    }
    const { id, status, notSent } = await start('web')
    assert.deepEqual([status, notSent], ['cancelled', true])
    assert.deepEqual([task(id), slot('web-2')], before)
    assert.deepEqual([slot('web-1').status, slot('web-1').currentTaskId], ['idle', null])
  })
})

for (const target of ['web', 'app'] as const)
  test(`a round that was cancelled stays cancelled if its dispatch throws after that (${target})`, async () => {
    await withStateSandbox(async (stateDir) => {
      const { orch, gemini, slot, task, start } = createBridge(stateDir)
      let before: unknown
      let id = ''
      gemini.stop = async () => true
      gemini.send = async () => {
        id = slot(`${target}-1`).currentTaskId!
        await orch.cancel(id)
        before = task(id)
        throw new Error('thrown late')
      }
      await assert.rejects(start(target), /thrown late/)
      assert.equal(task(id).status, 'cancelled')
      assert.deepEqual(task(id), before)
      assert.equal(slot(`${target}-1`).status, 'idle')
    })
  })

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
