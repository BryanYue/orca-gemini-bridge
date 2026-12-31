import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import { saveConfig } from '../src/core/config.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import type { AppDriver } from '../src/drivers/driver.ts'
import * as panel from '../src/panel.tsx'
import type { BridgeStateView } from '../src/protocol.ts'
import * as workerMain from '../src/worker.ts'
import { withStateSandbox } from './support/sandbox.ts'

const CAUSE = 'ego-browser 返回无法解析'

for (const [language, maybeSent, text] of [
  ['zh', true, `可能已经发出，请先到 Gemini 里看一眼，不要直接重派。原因：${CAUSE}`],
  [
    'en',
    true,
    `This may already have been sent. Check Gemini first, and do not send it again right away. Cause: ${CAUSE}`,
  ],
  ['zh', false, CAUSE],
  ['en', false, CAUSE],
] as const) {
  test(`panel, ${language}: a failed send that ${maybeSent ? 'may have' : 'has not'} gone out reads "${text}"`, async () => {
    await withStateSandbox(async (stateDir) => {
      saveConfig({ language }, stateDir)
      const orch = new BridgeOrchestrator({
        stateDir,
        appDriver: {} as AppDriver,
        webDriver: {
          dispatch: async () => ({ ok: false, maybeSent, error: CAUSE }),
          poll: async () => assert.fail('nothing to poll'),
          stopTask: async () => assert.fail('nothing to stop'),
        },
      })
      await orch.startTask({ briefText: '纯文本任务', target: 'web' })

      const worker = await mountWorker(workerMain, { host: mockHost({ settings: { language } }) })
      const state = (await worker.request('bridge.refresh')) as BridgeStateView
      await worker.deactivate()
      assert.equal(state.tasks[0].error, text)

      const view = await mount(panel, {
        host: mockHost({ requests: { 'bridge.getState': () => state, 'bridge.refresh': () => state } }),
      })
      assert.deepEqual(view.errors, [])
      const shown = JSON.stringify(view.tree())
      assert.ok(shown.includes(`"${text}"`), shown.slice(0, 2000))
      await view.unmount()
    })
  })
}
