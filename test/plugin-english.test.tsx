import { chmodSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import { saveConfig } from '../src/core/config.ts'
import { t } from '../src/core/i18n.ts'
import { saveDoctorCache, saveTask } from '../src/core/store.ts'
import type { DoctorReport, TaskRecord } from '../src/core/types.ts'
import * as panel from '../src/panel.tsx'
import type { BridgeStateView } from '../src/protocol.ts'
import * as workerMain from '../src/worker.ts'
import { withStateSandbox } from './support/sandbox.ts'

test('switching the language in the panel puts away a check made in the other one', async () => {
  await withStateSandbox(async (stateDir) => {
    saveConfig({ language: 'zh' }, stateDir)
    const items = [{ id: 'gemini_app', label: 'Gemini.app', status: 'fail', detail: '没有安装', steps: ['先安装'] }]
    saveDoctorCache({ language: 'zh', checkedAt: 1, ok: false, items, connectedFolders: [] } as unknown as DoctorReport, stateDir)
    const worker = await mountWorker(workerMain, { host: mockHost({ settings: { language: 'zh' } }) })
    const states = [(await worker.request('bridge.refresh')) as BridgeStateView]
    for (const language of ['en', 'zh'] as const) {
      states.push(((await worker.request('bridge.setLanguage', { language })) as { state: BridgeStateView }).state)
    }
    await worker.deactivate()
    const shown: boolean[][] = []
    for (const state of states) {
      const view = await mount(panel, {
        host: mockHost({ requests: { 'bridge.getState': () => state, 'bridge.refresh': () => state } }),
      })
      const { language } = state.config
      await view.select({ label: language === 'zh' ? 'Gemini Bridge 视图' : 'Gemini Bridge Views' }, 'safety')
      const text = JSON.stringify(view.tree())
      shown.push([text.includes('没有安装'), text.includes(t(language).doctorEmptyTitle)])
      assert.deepEqual(view.errors, [])
      await view.unmount()
    }
    // Back in Chinese, the check reads right again.
    assert.deepEqual(shown, [[true, false], [false, true], [true, false]])
  })
})

// An orca that answers every command with a refusal and no reason, so the worker words it.
for (const [language, panelText, chatText] of [
  ['zh', '无法打开面板', '无法打开 Bot 会话'],
  ['en', 'Could not open the panel', 'Could not open the bot chat'],
] as const) {
  test(`worker, ${language}: the panel and the bot chat that cannot be opened`, async () => {
    await withStateSandbox(async (stateDir) => {
      const orca = path.join(stateDir, 'orca')
      writeFileSync(
        orca,
        '#!/bin/sh\ncase "$1 $2" in "bot list") echo \'{"ok":true,"result":{"bots":[{"name":"my-bot"}]}}\';; *) echo \'{"ok":false}\';; esac\n',
      )
      chmodSync(orca, 0o755)
      const previous = process.env.ORCA_CLI_COMMAND
      process.env.ORCA_CLI_COMMAND = orca
      // Both calls are skipped while the timer is off.
      delete process.env.GEMINI_BRIDGE_DISABLE_TIMER
      saveConfig({ language }, stateDir)
      saveTask({
        id: '20270101-000000-abcdef',
        title: 'from a bot',
        target: 'web',
        status: 'done',
        projectDir: null,
        resultPath: path.join(stateDir, 'r.md'),
        // Recent: with the timer on, the worker prunes old records as it starts.
        createdAt: Date.now(),
        updatedAt: Date.now(),
        finishedAt: Date.now(),
        followups: [],
        caller: { sessionId: 's-1', repo: 'my-bot' },
      } as unknown as TaskRecord)
      const worker = await mountWorker(workerMain, { host: mockHost({ settings: { language } }) })
      try {
        const said = String(await worker.command('gemini-bridge.openPanel'))
        assert.ok(said.includes(panelText), said)
        await worker.request('bridge.focusCaller', { taskId: '20270101-000000-abcdef' })
        assert.ok(
          worker.logs.some((line) => line === `bot chats open skipped: ${chatText}`),
          worker.logs.join('\n'),
        )
      } finally {
        await worker.deactivate()
        if (previous === undefined) delete process.env.ORCA_CLI_COMMAND
        else process.env.ORCA_CLI_COMMAND = previous
      }
    })
  })
}
