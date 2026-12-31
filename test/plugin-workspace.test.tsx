import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import { saveConfig } from '../src/core/config.ts'
import { saveTask } from '../src/core/store.ts'
import * as panel from '../src/panel.tsx'
import type { BridgeStateView } from '../src/protocol.ts'
import * as workerMain from '../src/worker.ts'
import { withStateSandbox } from './support/sandbox.ts'
import { storedTask } from './support/task-record.ts'

const CHANGED = {
  zh: '任务期间，这个目录的 Git 工作区有改动。',
  en: 'The Git working tree changed while this task ran.',
} as const
const UNCHANGED = {
  zh: '任务期间，这个目录的 Git 工作区没有改动。',
  en: 'The Git working tree did not change while this task ran.',
} as const

for (const language of ['zh', 'en'] as const) {
  for (const changed of [true, false, null]) {
    test(`panel, ${language}: the card of a task whose working tree changed: ${changed}`, async () => {
      await withStateSandbox(async (stateDir) => {
        saveConfig({ language }, stateDir)
        saveTask(storedTask(stateDir, 'app', 'done', { workspace: { before: 'abc', changed } }), stateDir)

        const worker = await mountWorker(workerMain, { host: mockHost({ settings: { language } }) })
        const state = (await worker.request('bridge.refresh')) as BridgeStateView
        await worker.deactivate()

        const view = await mount(panel, {
          host: mockHost({ requests: { 'bridge.getState': () => state, 'bridge.refresh': () => state } }),
        })
        assert.deepEqual(view.errors, [])
        const shown = JSON.stringify(view.tree())
        assert.equal(shown.includes(`"${CHANGED[language]}"`), changed === true, shown.slice(0, 2000))
        assert.equal(shown.includes(`"${UNCHANGED[language]}"`), changed === false, shown.slice(0, 2000))
        await view.unmount()
      })
    })
  }
}
