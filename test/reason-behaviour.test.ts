// Two things used to hang on the Chinese wording of an error. They have to work the same in either language,
// and with what earlier versions left on disk.
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { loadConfig, saveConfig } from '../src/core/config.ts'
import { ensureSlots, loadSlots, saveSlots } from '../src/core/store.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { createEnv, earlier } from './support/app-env.ts'
import { runDispatchScript } from './support/fake-gemini-page.ts'
import { withStateSandbox } from './support/sandbox.ts'

for (const language of ['zh', 'en'] as const) {
  test(`a browser space that is gone ends the task at the first look, any other failure at the third (${language})`, async () => {
    await withStateSandbox(async (stateDir) => {
      saveConfig({ language }, stateDir)
      const slot = ensureSlots(loadConfig(stateDir), stateDir).find((s) => s.id === 'web-1')!
      const look = (print: (script: string) => Promise<string>) => {
        const driver = new GeminiWebDriver({
          language: () => language,
          runner: { runScript: async (script) => ({ ok: true, stdout: await print(script), stderr: '' }) },
        })
        return () => driver.poll(slot, path.join(stateDir, 'result.md'), '')
      }

      // The page helper has no task spaces, so this is what the real script says about a lost one.
      const gone = await look(async (script) => (await runDispatchScript(script, {})).lines.join('\n'))()
      assert.deepEqual([gone.reachable, gone.busy, gone.done, Boolean(gone.error)], [false, false, false, true])

      const failing = look(async () => '__GEMINI_BRIDGE_JSON__:{"reachable":false,"error":"boom"}')
      const waiting = { reachable: true, busy: true, done: false }
      assert.deepEqual([await failing(), await failing()], [waiting, waiting])
      assert.deepEqual(await failing(), { reachable: false, busy: false, done: false, error: 'boom' })
    })
  })
}

/** Word for word what 0.1.3 to 0.2.0 stored in a slot they left to the user. */
const EARLIER = {
  app: [
    '未能确认停止 Gemini.app 任务，请检查对话后手动释放槽位',
    '可能已经发出，请先到 Gemini 里看一眼，不要直接重派。原因：已点击发送，但没有看到输入框清空或停止按钮',
    'This may already have been sent. Check Gemini first, and do not send it again right away. Cause: 发送点击返回异常：timed out',
  ],
  web: [
    '未能确认停止 Gemini 网页版任务，请检查浏览器后手动释放槽位',
    '可能已经发出，请先到 Gemini 里看一眼，不要直接重派。原因：ego-browser 执行超时',
  ],
}

const pinned = () => [earlier('pin-1', { title: 'Bridge Slot 1', sent: ['挂载目录'] })]

for (const language of ['zh', 'en'] as const) {
  for (const target of ['app', 'web'] as const) {
    test(`a slot an earlier version left to the user is not taken (${target}, ${language})`, async () => {
      for (const lastError of EARLIER[target]) {
        const env = createEnv('ask', pinned())
        try {
          saveConfig({ language }, env.stateDir)
          const slots = ensureSlots(loadConfig(env.stateDir), env.stateDir)
          const held = slots.find((s) => s.id === `${target}-1`)!
          Object.assign(held, { status: 'error', lastError })
          saveSlots(slots, env.stateDir)

          await env.orch.prepareAppSlots({ mountDir: env.projectDir })
          const start = { briefText: 'task', target, projectDir: target === 'app' ? env.projectDir : null }
          await assert.rejects(env.orch.startTask(start), { code: 'busy' })
          assert.deepEqual(loadSlots(env.stateDir).find((s) => s.id === held.id), held, lastError)
          assert.equal((await env.orch.releaseSlot(held.id)).status, 'idle')
        } finally {
          env.cleanup()
        }
      }
    })
  }

  test(`a slot left to the user in ${language} is not taken after a change of language`, async () => {
    for (const later of ['zh', 'en'] as const) {
      const env = createEnv('ask', pinned())
      try {
        saveConfig({ language }, env.stateDir)
        await env.orch.prepareAppSlots({ mountDir: env.projectDir })
        const task = await env.start()
        // Gemini goes on whatever is pressed, so the stop is never confirmed.
        env.app.onStop = () => {
          env.app.conversation('pin-1').state = 'running'
        }
        assert.equal((await env.orch.cancel(task.id)).status, 'cancelled')
        const held = env.slot()
        assert.equal(held.status, 'error')

        saveConfig({ language: later }, env.stateDir)
        assert.deepEqual(await env.orch.prepareAppSlots({ mountDir: env.projectDir }), [held])
        await assert.rejects(env.start(), { code: 'busy' })
        assert.deepEqual(env.slot(), held)
      } finally {
        env.cleanup()
      }
    }
  })
}
