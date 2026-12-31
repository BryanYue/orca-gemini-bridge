// Without ego-browser the error has to say what to install, and a task that never reached Gemini is an
// ordinary failure: not maybe_sent, and its slot is free again.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { loadConfig, saveConfig } from '../src/core/config.ts'
import type { BridgeLanguage } from '../src/core/i18n.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { resolveEgoBrowserBin } from '../src/core/paths.ts'
import { loadSlots } from '../src/core/store.ts'
import { GeminiAppDriver } from '../src/drivers/gemini-app-driver.ts'
import { DefaultEgoRunner, GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { FakeGeminiApp } from './support/fake-gemini-app.ts'
import { withStateSandbox } from './support/sandbox.ts'
import './support/on-macos.ts'

const MISSING: Record<BridgeLanguage, string> = {
  zh: '未找到 ego-browser。安装并启动 ego lite 浏览器后，登录 https://gemini.google.com/app。再运行 orca-gemini-bridge doctor 查看详情。',
  en: 'ego-browser was not found. Install and launch ego lite browser, then sign in to https://gemini.google.com/app. Run orca-gemini-bridge doctor for details.',
}

/** HOME and PATH of our own, so that no ego-browser on this machine can be started by accident. */
async function withHomeAndPath(run: (home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(path.join(os.tmpdir(), 'gb-noego-'))
  const previous = { HOME: process.env.HOME, PATH: process.env.PATH }
  Object.assign(process.env, { HOME: home, PATH: home })
  try {
    assert.equal(resolveEgoBrowserBin(), 'ego-browser', 'an ego-browser outside HOME and PATH would be run')
    await run(home)
  } finally {
    Object.assign(process.env, previous)
    rmSync(home, { recursive: true, force: true })
  }
}

async function inBridge(language: BridgeLanguage, run: (stateDir: string, home: string) => Promise<void>): Promise<void> {
  await withHomeAndPath((home) =>
    withStateSandbox(async (stateDir) => {
      saveConfig({ language, maxWebSlots: 1, queueTimeoutSec: 1 }, stateDir)
      await run(stateDir, home)
    }),
  )
}

const realWebDriver = () => new GeminiWebDriver({ language: () => loadConfig().language })

const bridge = (stateDir: string, webDriver: GeminiWebDriver) =>
  new BridgeOrchestrator({
    stateDir,
    webDriver,
    appDriver: new GeminiAppDriver({ computer: new FakeGeminiApp(), stateDir }),
    sleep: async () => {},
  })

const webSlot = (stateDir: string) => {
  const { status, currentTaskId, lastError } = loadSlots(stateDir).find((slot) => slot.id === 'web-1')!
  return { status, currentTaskId, lastError }
}
const FREE = { status: 'idle', currentTaskId: null, lastError: null }
const request = { briefText: '纯文本任务', target: 'web' } as const

/** A web task that got as far as `done` or `running` while ego-browser was still there. */
async function sentTask(stateDir: string, done: boolean): Promise<{ id: string; webDriver: GeminiWebDriver }> {
  const webDriver = realWebDriver()
  webDriver.dispatch = async () => ({ ok: true, done, responseText: done ? 'first answer' : undefined })
  const task = await bridge(stateDir, webDriver).startTask(request)
  assert.equal(task.status, done ? 'done' : 'running')
  return { id: task.id, webDriver }
}

for (const language of ['zh', 'en'] as const) {
  test(`dispatch without ego-browser fails as not sent and frees the slot (${language})`, async () => {
    await inBridge(language, async (stateDir) => {
      const task = await bridge(stateDir, realWebDriver()).startTask(request)
      assert.deepEqual(
        [task.status, task.reason, task.maybeSent, task.notSent, task.error],
        ['failed', 'dispatch_failed', false, true, MISSING[language]],
      )
      assert.deepEqual(webSlot(stateDir), FREE)
    })
  })

  test(`follow-up without ego-browser fails as not sent and frees the slot (${language})`, async () => {
    await inBridge(language, async (stateDir) => {
      const { id } = await sentTask(stateDir, true)
      const task = await bridge(stateDir, realWebDriver()).startFollowup({ taskId: id, text: '再补一条' })
      assert.deepEqual(
        [task.status, task.reason, task.maybeSent, task.notSent, task.error],
        ['failed', 'dispatch_failed', false, true, MISSING[language]],
      )
      assert.deepEqual(webSlot(stateDir), FREE)
    })
  })

  test(`polling without ego-browser ends the task with the same words (${language})`, async () => {
    await inBridge(language, async (stateDir) => {
      const { id, webDriver } = await sentTask(stateDir, false)
      const task = await bridge(stateDir, webDriver).pollUntilSettled(id)
      assert.deepEqual([task.status, task.reason, task.error], ['failed', 'web_unreachable', MISSING[language]])
      assert.deepEqual(webSlot(stateDir), FREE)
    })
  })
}

// The task was sent, so a stop that cannot run is not a stop: the slot stays held, as before.
test('cancel without ego-browser does not claim that Gemini stopped', async () => {
  await inBridge('zh', async (stateDir) => {
    const { id, webDriver } = await sentTask(stateDir, false)
    const task = await bridge(stateDir, webDriver).cancel(id)
    assert.equal(task.status, 'cancelled')
    assert.match(task.error!, /未能确认停止/)
    assert.equal(webSlot(stateDir).status, 'error')
  })
})

test('a start-up error other than a missing program is passed on as it was', async () => {
  await withHomeAndPath(async (home) => {
    const bin = path.join(home, '.local', 'bin', 'ego-browser')
    mkdirSync(path.dirname(bin), { recursive: true })
    writeFileSync(bin, 'not executable', { mode: 0o600 })
    const result = await new DefaultEgoRunner().runScript('', '', 5000)
    assert.equal(result.ok, false)
    assert.match(result.stderr, /EACCES/)
    assert.doesNotMatch(result.stderr, /ego lite/)
  })
})
