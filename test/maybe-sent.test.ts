import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli/gemini-bridge.ts'
import { createMcpHandler } from '../src/cli/mcp-server.ts'
import { loadConfig, saveConfig } from '../src/core/config.ts'
import type { BridgeLanguage } from '../src/core/i18n.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { getEventsPath } from '../src/core/paths.ts'
import { loadSlots } from '../src/core/store.ts'
import { GeminiAppDriver } from '../src/drivers/gemini-app-driver.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { FakeGeminiApp } from './support/fake-gemini-app.ts'
import { withFakeHome, withStateSandbox } from './support/sandbox.ts'
import './support/on-macos.ts'

const NO_OUTPUT = { zh: 'ego-browser 返回无法解析', en: 'The reply of ego-browser could not be read' }
const configured = () => loadConfig().language
const maybeSent = (language: BridgeLanguage, cause: string) =>
  language === 'en'
    ? `This may already have been sent. Check Gemini first, and do not send it again right away. Cause: ${cause}`
    : `可能已经发出，请先到 Gemini 里看一眼，不要直接重派。原因：${cause}`

/** The browser script dies without a word, after or before it pressed Send. */
const cutsIn = (language: BridgeLanguage) =>
  [
    { cut: 'clicked', reason: 'maybe_sent', error: maybeSent(language, NO_OUTPUT[language]) },
    { cut: 'before_fill', reason: 'dispatch_failed', error: NO_OUTPUT[language] },
  ] as const

async function withKilledBrowser(language: BridgeLanguage, cut: string, run: (stateDir: string) => Promise<void>) {
  await withFakeHome(() =>
    withStateSandbox(async (stateDir) => {
      saveConfig({ language, maxWebSlots: 2, queueTimeoutSec: 1, egoServerName: `${cut}.killed` }, stateDir)
      await run(stateDir)
    }),
  )
}

/** A web task that is done, so that it can be asked again. */
async function finishedWebTask(stateDir: string): Promise<string> {
  const webDriver = new GeminiWebDriver()
  webDriver.dispatch = async () => ({ ok: true, done: true, responseText: 'first answer' })
  const appDriver = new GeminiAppDriver({ computer: new FakeGeminiApp(), stateDir })
  const task = await new BridgeOrchestrator({ stateDir, appDriver, webDriver }).startTask({
    briefText: '纯文本任务',
    target: 'web',
  })
  assert.equal(task.status, 'done')
  return task.id
}

for (const language of ['zh', 'en'] as const) {
  test(`command line, ${language}: a send that was cut off says to look in Gemini first`, async (t) => {
    const written = { stdout: '', stderr: '' }
    for (const name of ['stdout', 'stderr'] as const) {
      // The test runner reports over stdout in binary frames; only the CLI writes strings.
      const passThrough = process[name].write.bind(process[name])
      t.mock.method(process[name], 'write', (chunk: string | Uint8Array, ...rest: []) => {
        if (typeof chunk !== 'string') return passThrough(chunk, ...rest)
        written[name] += chunk
        return true
      })
    }
    const cli = async (...argv: string[]) => {
      written.stdout = written.stderr = ''
      return { code: await runCli(argv), ...written }
    }
    for (const { cut, reason, error } of cutsIn(language)) {
      await withKilledBrowser(language, cut, async (stateDir) => {
        const asked = await finishedWebTask(stateDir)
        const dispatched = await cli('dispatch', '--target', 'web', '--brief-text', '纯文本任务', '--json')
        const { task_id: id, ...sent } = JSON.parse(dispatched.stdout)
        assert.deepEqual([dispatched.code, sent.reason, sent.error], [1, reason, error])

        const followup = await cli('followup', '--task-id', asked, '--text', '再补一条')
        assert.equal(followup.code, 1)
        assert.ok(followup.stderr.startsWith(`${error}\n`), followup.stderr)

        for (const taskId of [id, asked]) {
          const json = JSON.parse((await cli('status', '--task-id', taskId, '--json')).stdout)
          assert.deepEqual([json.reason, json.error], [reason, error])
          const text = await cli('status', '--task-id', taskId)
          assert.ok(text.stdout.includes(`\n${error}\n`), text.stdout)
        }
      })
    }
  })

  test(`MCP, ${language}: a send that was cut off says to look in Gemini first`, async () => {
    for (const { cut, reason, error } of cutsIn(language)) {
      await withKilledBrowser(language, cut, async (stateDir) => {
        const orchestrator = new BridgeOrchestrator({
          stateDir,
          appDriver: new GeminiAppDriver({ computer: new FakeGeminiApp(), stateDir }),
          webDriver: new GeminiWebDriver({ language: configured }),
        })
        const handle = createMcpHandler({ orchestrator, stateDir, spawnPoller: () => assert.fail('nothing to poll') })
        const call = async (name: string, args: Record<string, unknown>) => {
          const res = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
          return JSON.parse((res?.result as { content: Array<{ text: string }> }).content[0].text)
        }
        const asked = await finishedWebTask(stateDir)
        for (const sent of [
          await call('dispatch', { brief: '纯文本任务', target: 'web' }),
          await call('followup', { task_id: asked, text: '再补一条' }),
        ]) {
          assert.deepEqual([sent.status, sent.reason, sent.error], ['failed', reason, error])
          const later = await call('status', { task_id: sent.task_id })
          assert.deepEqual([later.reason, later.error], [reason, error])
        }
      })
    }
  })

  test(`Gemini.app, ${language}: the same words as for the web`, async () => {
    for (const [press, causes] of [
      [
        { ok: false, error: 'timed out' },
        { zh: '发送点击返回异常：timed out', en: 'Pressing Send returned an error: timed out' },
      ],
      [
        { ok: true },
        {
          zh: '已点击发送，但没有看到输入框清空或停止按钮',
          en: 'Send was pressed, but the input box was not cleared and no Stop button appeared',
        },
      ],
    ] as const) {
      const cause = causes[language]
      for (const isFollowup of [false, true]) {
        await withStateSandbox(async (stateDir) => {
          saveConfig({ language, maxAppSlots: 1, maxWebSlots: 1 }, stateDir)
          const projectDir = path.join(stateDir, 'project')
          mkdirSync(projectDir)
          const app = new FakeGeminiApp()
          app.nextTitle = '整理项目待办'
          const orch = new BridgeOrchestrator({
            stateDir,
            sleep: async () => {},
            appDriver: new GeminiAppDriver({ computer: app, sleep: app.sleep, stateDir, language: configured }),
            webDriver: new GeminiWebDriver(),
          })
          const start = () => orch.startTask({ briefText: '任务', projectDir, target: 'app' })
          const first = isFollowup ? await start() : null
          if (first) {
            writeFileSync(first.resultPath, 'ok\nDONE\n')
            assert.equal((await orch.pollOnce(first.id))?.status, 'done')
            app.open!.state = 'idle'
          }

          // From here on pressing Send changes nothing on screen.
          const [click, setValue] = [app.click.bind(app), app.setValue.bind(app)]
          let typed = false
          app.setValue = async (...args) => {
            typed = true
            return setValue(...args)
          }
          app.click = async (...args) => (typed ? press : click(...args))

          const task = first ? await orch.startFollowup({ taskId: first.id, text: '再补一条' }) : await start()
          assert.deepEqual([task.status, task.reason, task.error], ['failed', 'maybe_sent', maybeSent(language, cause)])
          const slot = loadSlots(stateDir).find((s) => s.id === 'app-1')
          assert.deepEqual([slot?.status, slot?.lastError], ['error', task.error])
          if (!isFollowup) assert.ok(readFileSync(getEventsPath(stateDir), 'utf8').includes(task.error!))
        })
      }
    }
  })
}
