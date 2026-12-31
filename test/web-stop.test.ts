// Cancelling a Web task runs the real stop script against a made-up page. The slot is free again only if the page was
// seen to stop or was left; a page that could not be looked at has not stopped.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { createBridge } from './support/bridge.ts'
import { runStopScript, type FakeStopOptions } from './support/fake-gemini-page.ts'
import { withStateSandbox } from './support/sandbox.ts'

const HOME = 'https://gemini.google.com/app'

for (const [name, page, left, slot] of [
  ['it stops', { then: 'idle' }, false, 'idle'],
  ['it goes on', { then: 'busy' }, true, 'idle'],
  ['it goes on and cannot be left', { then: 'busy', leaves: false }, false, 'error'],
  ['it cannot be looked at', { then: 'lost' }, true, 'idle'],
  ['it cannot be looked at and cannot be left', { then: 'lost', leaves: false }, false, 'error'],
  ['it cannot be looked at and shows no conversation', { then: 'lost', url: HOME }, false, 'error'],
  ['it has no Stop button', { stopFound: false }, true, 'idle'],
  ['it has no Stop button and cannot be left', { stopFound: false, leaves: false }, false, 'error'],
] as Array<[string, FakeStopOptions, boolean, string]>)
  test(`after Stop was pressed on the page: ${name} → ${slot}`, async () => {
    await withStateSandbox(async (stateDir) => {
      const bridge = createBridge(stateDir)
      const { id } = await bridge.start('web')
      let ran: Awaited<ReturnType<typeof runStopScript>> | undefined
      const driver = new GeminiWebDriver({
        runner: {
          runScript: async (script) => {
            ran = await runStopScript(script, page)
            return { ok: true, stdout: ran.lines.join('\n'), stderr: '' }
          },
        },
      })
      bridge.gemini.stop = () => driver.stopTask(bridge.slot('web-1'), '')
      const cancelled = JSON.parse(await bridge.call('cancel', { task_id: id }))
      assert.deepEqual([ran!.left, bridge.slot('web-1').status], [left, slot])
      assert.equal(cancelled.attention?.code, slot === 'idle' ? undefined : 'stop_unconfirmed')
    })
  })
