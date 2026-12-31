import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig, saveConfig } from '../../src/core/config.ts'
import { BridgeOrchestrator } from '../../src/core/orchestrator.ts'
import { loadSlots } from '../../src/core/store.ts'
import type { PermissionLevel, TaskRecord } from '../../src/core/types.ts'
import { GeminiAppDriver } from '../../src/drivers/gemini-app-driver.ts'
import { FakeGeminiApp, type FakeConversation } from './fake-gemini-app.ts'
import './on-macos.ts'

export const TITLE = '整理项目待办'
/** The conversation the bridge opens for the first task. */
export const MINE = 'new-1'

const sent = (taskId: string) => `读 .gemini-bridge/${taskId}/brief.md 照做（工作目录 /Users/dev/demo-app）。`

export const earlier = (name: string, patch: Partial<FakeConversation> = {}): FakeConversation => ({
  name,
  title: TITLE,
  sent: [sent(`20260101-080000-${name}`)],
  state: 'idle',
  folder: 'project',
  ...patch,
})

export const unrelated = (count: number): FakeConversation[] =>
  Array.from({ length: count }, (_, i) => ({
    name: `chat-${i}`,
    title: `闲聊 ${i}`,
    sent: ['晚饭吃什么'],
    state: 'idle' as const,
  }))

export function createEnv(permission: PermissionLevel, conversations: FakeConversation[], sharedStateDir?: string) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-title-'))
  const stateDir = sharedStateDir ?? path.join(tmp, 'state')
  const projectDir = path.join(tmp, 'project')
  mkdirSync(projectDir, { recursive: true })
  saveConfig({ defaultPermission: permission, maxAppSlots: 1, maxWebSlots: 1, queueTimeoutSec: 1 }, stateDir)
  const app = new FakeGeminiApp()
  app.conversations = conversations
  app.nextTitle = TITLE
  /** A bridge process of its own, with nothing but the state directory and the window in common with the others. */
  const startProcess = () => {
    const driver = new GeminiAppDriver({
      computer: app,
      sleep: app.sleep,
      stateDir,
      language: () => loadConfig(stateDir).language,
    })
    const orch = new BridgeOrchestrator({
      stateDir,
      now: () => app.clock,
      sleep: app.sleep,
      appDriver: driver,
      webDriver: {
        dispatch: async () => assert.fail('no web dispatch expected'),
        poll: async () => assert.fail('no web poll expected'),
        stopTask: async () => assert.fail('no web stop expected'),
      },
    })
    return { driver, orch }
  }
  const { driver, orch } = startProcess()
  return {
    app,
    driver,
    orch,
    startProcess,
    stateDir,
    projectDir,
    slot: () => loadSlots(stateDir).find((s) => s.id === 'app-1')!,
    async start(): Promise<TaskRecord> {
      const task = await orch.startTask({ briefText: '任务', projectDir, target: 'app' })
      return task
    },
    async finish(task: TaskRecord): Promise<void> {
      writeFileSync(task.resultPath, 'ok\nDONE\n', 'utf8')
      assert.equal((await orch.pollOnce(task.id))?.status, 'done')
      app.conversation(MINE).state = 'idle'
    },
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

export type Env = ReturnType<typeof createEnv>
