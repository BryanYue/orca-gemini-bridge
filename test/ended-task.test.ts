// What the command line says about a task that is over: that it is over, and nothing it said while it went on.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cliText } from '../src/cli/text.ts'
import { createBridge, runJson } from './support/bridge.ts'
import { withStateSandbox } from './support/sandbox.ts'
import { runQuietly } from './support/surfaces.ts'

for (const language of ['zh', 'en'] as const) {
  test(`a task that was not approved in time no longer says that it waits for approval (${language})`, async (tc) => {
    await withStateSandbox(async (stateDir) => {
      const bridge = createBridge(stateDir, { language })
      const { id } = await bridge.start('app')
      bridge.gemini.asks = true
      await bridge.orch.pollOnce(id)
      const waits = cliText(language).waitingForApproval(bridge.task(id).approvalPrompt!)
      const said = async (command: string) => (await runQuietly(tc, [command, '--task-id', id])).text
      for (const command of ['status', 'wait']) assert.ok((await said(command)).includes(waits), command)

      await bridge.orch.pollUntilSettled(id, 1)
      assert.deepEqual([bridge.task(id).status, bridge.task(id).reason], ['failed', 'approval_timeout'])
      for (const command of ['status', 'wait']) {
        const text = await said(command)
        assert.ok(text.includes(bridge.task(id).error!) && !text.includes(waits), text)
      }
    })
  })

  test(`cancelling a task that is over says so, and what became of it (${language})`, async (tc) => {
    await withStateSandbox(async (stateDir) => {
      const bridge = createBridge(stateDir, { language, maxWebSlots: 3 })
      bridge.gemini.stop = async () => true
      const cancel = (id: string) => runQuietly(tc, ['cancel', '--task-id', id])

      const { id: cancelled } = await bridge.start('web')
      await bridge.call('cancel', { task_id: cancelled })
      bridge.gemini.send = async () => ({ ok: true, done: true, responseText: 'the answer' })
      const { id: done } = await bridge.start('web')
      bridge.gemini.send = async () => ({ ok: false, needsLogin: true, notSent: true, error: 'signed out' })
      const { id: failed } = await bridge.start('web')

      for (const [id, status] of Object.entries({ [cancelled]: 'cancelled', [done]: 'done', [failed]: 'failed' })) {
        const before = bridge.task(id)
        const { code, text } = await cancel(id)
        const [line] = text.split('\n')
        assert.ok(line.includes(id) && line.includes(status), line)
        assert.notEqual(line, cliText(language).cancelled(id))
        assert.equal(code, 0)
        const { attention } = await runJson(tc, 'status', '--task-id', id)
        for (const step of attention?.next_steps ?? []) assert.ok(text.includes(step), text)
        // Scripts read this one, and it stays as it was.
        assert.equal((await runJson(tc, 'cancel', '--task-id', id)).status, status)
        assert.deepEqual(bridge.task(id), before)
      }

      // One that is still going is cancelled, and that is what it says.
      bridge.gemini.send = async () => ({ ok: true })
      const { id: running } = await bridge.start('web')
      tc.mock.method(Object.getPrototypeOf(bridge.orch), 'cancel', async () => ({ ...bridge.task(running), status: 'cancelled' }))
      assert.equal((await cancel(running)).text.trim(), cliText(language).cancelled(running))
    })
  })
}
