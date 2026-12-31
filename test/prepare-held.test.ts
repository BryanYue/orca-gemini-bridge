import assert from 'node:assert/strict'
import { test } from 'node:test'
import { saveConfig } from '../src/core/config.ts'
import { loadSlots } from '../src/core/store.ts'
import type { SlotRecord } from '../src/core/types.ts'
import { createEnv, earlier, unrelated, type Env } from './support/app-env.ts'
import type { FakeConversation } from './support/fake-gemini-app.ts'

/** A conversation the user has set up for slot `index`. */
const pin = (index: number): FakeConversation => earlier(`pin-${index}`, { title: `Bridge Slot ${index}`, sent: ['挂载目录'] })

const slot = (env: Env, index: number): SlotRecord => loadSlots(env.stateDir).find((s) => s.id === `app-${index}`)!

/** Gemini goes on whatever is pressed, so the stop is never confirmed. */
async function cancelInVain(env: Env, taskId: string, name: string): Promise<void> {
  env.app.onStop = () => {
    env.app.conversation(name).state = 'running'
  }
  assert.match((await env.orch.cancel(taskId)).error ?? '', /未能确认停止|^Could not confirm that/)
  env.app.onStop = null
}

/** The bridge presses 提交 and gets no answer, so the message may have been sent. */
function loseTheAnswer(env: Env): void {
  const click = env.app.click
  env.app.click = async (app, index) => {
    const sent = env.app.log.length
    const res = await click.call(env.app, app, index)
    return env.app.log.slice(sent).some((entry) => entry.startsWith('send:')) ? { ok: false, error: 'no answer' } : res
  }
}

test('prepare-slots does not free a slot whose task may still run, so no other task gets into its conversation', async () => {
  const env = createEnv('ask', [pin(1), ...unrelated(3)])
  try {
    await env.orch.prepareAppSlots({ mountDir: env.projectDir })
    const task = await env.start()
    assert.deepEqual([task.status, env.app.log.at(-1)], ['running', 'send:pin-1'])
    await cancelInVain(env, task.id, 'pin-1')
    const held = slot(env, 1)
    assert.equal(held.status, 'error')

    env.app.log.length = 0
    assert.deepEqual(await env.orch.prepareAppSlots({ mountDir: env.projectDir }), [held])
    assert.deepEqual(slot(env, 1), held)
    await assert.rejects(env.start(), { code: 'busy' })
    // Nor does it open a new chat when the conversation is out of view.
    env.app.conversations.unshift(...unrelated(30).map((c) => ({ ...c, name: `later-${c.name}` })))
    assert.deepEqual(await env.orch.prepareAppSlots({ mountDir: env.projectDir }), [held])
    assert.deepEqual(env.app.log, [])

    env.app.raise(env.app.conversation('pin-1'))
    env.app.conversation('pin-1').state = 'idle'
    assert.equal((await env.orch.releaseSlot('app-1')).status, 'idle')
    const [released] = await env.orch.prepareAppSlots({ mountDir: env.projectDir })
    assert.deepEqual([released.status, released.convTitle], ['idle', 'Bridge Slot 1'])
    assert.equal((await env.start()).status, 'running')
  } finally {
    env.cleanup()
  }
})

for (const [language, later] of [['zh', 'en'], ['en', 'zh']] as const) test(`prepare-slots tells the slots a task left in error from the one it failed to prepare itself (${language}, then ${later})`, async () => {
  const env = createEnv('ask', [pin(1), pin(2), pin(3), pin(5), ...unrelated(1)])
  try {
    saveConfig({ maxAppSlots: 5, language }, env.stateDir)
    await assert.rejects(env.orch.prepareAppSlots({ mountDir: env.projectDir }), { code: 'prepare_slot_failed' })
    const unconfirmed = await env.start()
    await cancelInVain(env, unconfirmed.id, 'pin-1')
    const click = env.app.click
    loseTheAnswer(env)
    assert.equal((await env.start()).reason, 'maybe_sent')
    env.app.click = click
    const running = await env.start()
    const before = [1, 2, 3, 4, 5].map((index) => slot(env, index))
    assert.deepEqual(before.map((s) => [s.status, s.currentTaskId]), [
      ['error', null],
      ['error', null],
      ['busy', running.id],
      ['error', null],
      ['idle', null],
    ])

    // The user has set up the missing conversation and changed the language meanwhile.
    saveConfig({ language: later }, env.stateDir)
    env.app.conversations.unshift(pin(4))
    env.app.log.length = 0
    const result = await env.orch.prepareAppSlots({ mountDir: env.projectDir })
    assert.deepEqual(result.map((s) => [s.status, s.convTitle]), [
      ['error', 'Bridge Slot 1'],
      ['error', 'Bridge Slot 2'],
      ['busy', 'Bridge Slot 3'],
      ['idle', 'Bridge Slot 4'],
      ['idle', 'Bridge Slot 5'],
    ])
    assert.deepEqual(result, [1, 2, 3, 4, 5].map((index) => slot(env, index)))
    assert.deepEqual(result.slice(0, 3), before.slice(0, 3))
    assert.deepEqual(env.app.log, [])
  } finally {
    env.cleanup()
  }
})

test('prepare-slots leaves a slot alone that came to be in doubt while its conversation was looked for', async () => {
  const env = createEnv('ask', [pin(1), ...unrelated(3)])
  try {
    await env.orch.prepareAppSlots({ mountDir: env.projectDir })
    const prepareSlot = env.driver.prepareSlot.bind(env.driver)
    let held: SlotRecord | undefined
    env.driver.prepareSlot = async (index, mountDir) => {
      const res = await prepareSlot(index, mountDir)
      const task = await env.start()
      await cancelInVain(env, task.id, 'pin-1')
      held = slot(env, 1)
      return res
    }
    assert.deepEqual(await env.orch.prepareAppSlots({ mountDir: env.projectDir }), [held])
    assert.equal(held?.status, 'error')
  } finally {
    env.cleanup()
  }
})
