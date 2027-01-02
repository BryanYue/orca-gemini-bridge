import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import { saveConfig } from '../src/core/config.ts'
import { t } from '../src/core/i18n.ts'
import { saveTask } from '../src/core/store.ts'
import type { TaskRecord } from '../src/core/types.ts'
import * as panel from '../src/panel.tsx'
import type { BridgeStateView } from '../src/protocol.ts'
import * as workerMain from '../src/worker.ts'
import { withStateSandbox } from './support/sandbox.ts'

const HAN = /[\u3400-\u9fff]/

const record = (id: string, over: Partial<TaskRecord>): TaskRecord => ({
  id: `20270101-000000-${id}`,
  title: id,
  target: 'web',
  mode: 'readonly_text',
  webMode: 'chat',
  status: 'failed',
  projectDir: null,
  mountDir: null,
  slotId: 'web-1',
  convId: null,
  convTitle: null,
  taskSpaceName: null,
  briefPath: 'brief.md',
  resultPath: '/nope/result.md',
  model: 'auto',
  thinkingLevel: 'medium',
  workType: null,
  permissionRequested: null,
  permissionEffective: 'ask',
  permissionClamped: false,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  startedAt: Date.now(),
  finishedAt: Date.now(),
  approvalRequiredAt: null,
  approvalPrompt: null,
  approvalReason: null,
  error: null,
  reason: null,
  maybeSent: false,
  workerPid: null,
  followups: [],
  resultPreview: '',
  overflowedFromApp: false,
  routedReason: '',
  ...over,
})

interface Node {
  props?: Record<string, unknown>
  children?: unknown
}

/** The innermost element that shows exactly `text`. */
function elementShowing(tree: unknown, text: string): Node | null {
  if (Array.isArray(tree)) {
    for (const one of tree) {
      const found = elementShowing(one, text)
      if (found) return found
    }
    return null
  }
  if (!tree || typeof tree !== 'object') return null
  for (const value of Object.values(tree)) {
    const found = elementShowing(value, text)
    if (found) return found
  }
  return Object.values(tree).some((value) => value === text || (Array.isArray(value) && value.length === 1 && value[0] === text))
    ? (tree as Node)
    : null
}

test('the panel shows what to do next above the stored error, in the language it is set to', async () => {
  await withStateSandbox(async (stateDir) => {
    saveConfig({ language: 'en' }, stateDir)
    const stored = '任务执行超过 45 分钟，已停止并返回当前进度'
    saveTask(record('aaaaaa', { reason: 'timeout', error: stored, slotHeld: true }), stateDir)
    saveTask(record('bbbbbb', { status: 'done' }), stateDir)
    saveTask(record('dddddd', { status: 'cancelled', reason: 'stopped_in_browser', resultPreview: 'A horn' }), stateDir)
    saveTask(
      record('cccccc', {
        target: 'app',
        slotId: 'app-1',
        status: 'needs_approval',
        finishedAt: null,
        approvalRequiredAt: Date.now(),
        approvalPrompt: 'Terminal: npm test',
        workerPid: process.pid,
      }),
      stateDir,
    )

    const worker = await mountWorker(workerMain, { host: mockHost({ settings: { language: 'en' } }) })
    const english = (await worker.request('bridge.refresh')) as BridgeStateView
    const { state: chinese } = (await worker.request('bridge.setLanguage', { language: 'zh' })) as { state: BridgeStateView }
    await worker.deactivate()

    for (const [language, state] of [
      ['en', english],
      ['zh', chinese],
    ] as const) {
      const of = (id: string) => state.tasks.find((task) => task.title === id)!
      assert.equal(of('aaaaaa').attention?.code, 'timed_out')
      assert.equal(of('cccccc').attention?.code, 'approval_needed')
      assert.equal('attention' in of('bbbbbb'), false)
      assert.equal(of('aaaaaa').error, stored)
      const steps = of('aaaaaa').attention!.next_steps
      assert.equal(HAN.test(steps.join()), language === 'zh')
      assert.ok(steps.some((step) => step.includes('slots --release web-1')), steps.join())
      assert.equal('slotHeld' in of('aaaaaa'), false)

      const view = await mount(panel, {
        host: mockHost({ requests: { 'bridge.getState': () => state, 'bridge.refresh': () => state } }),
      })
      assert.deepEqual(view.errors, [])
      const shown = JSON.stringify(view.tree())
      const order = [t(language).execErrorTitle, ...steps, stored].map((text) => shown.indexOf(JSON.stringify(text)))
      assert.ok(order.every((at) => at >= 0), JSON.stringify(order))
      assert.deepEqual(order, [...order].sort((a, b) => a - b))
      const muted = (text: string) => JSON.stringify(elementShowing(view.tree(), text)).includes('"muted":true')
      assert.equal(muted(stored), true)
      assert.equal(muted(steps[0]), false)
      // There is nothing to do about a task that was stopped in the browser, but its result is not whole.
      assert.equal('attention' in of('dddddd'), false)
      assert.equal(muted(t(language).stoppedInBrowser(true)), true)
      // The approval card already says this, with a button.
      for (const step of of('cccccc').attention!.next_steps) assert.ok(!shown.includes(JSON.stringify(step)), step)
      await view.unmount()
    }
  })
})
