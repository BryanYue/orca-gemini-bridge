import { mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { createMcpHandler } from '../../src/cli/mcp-server.ts'
import { loadConfig, saveConfig } from '../../src/core/config.ts'
import type { BridgeLanguage } from '../../src/core/i18n.ts'
import { BridgeOrchestrator } from '../../src/core/orchestrator.ts'
import { ensureSlots, loadSlots, loadTask, saveSlots } from '../../src/core/store.ts'
import type { TargetKind } from '../../src/core/types.ts'
import type { WebDispatchOutput, WebPollOutput } from '../../src/drivers/driver.ts'
import { askServer, runQuietly } from './surfaces.ts'
import './on-macos.ts'

/** One slot on each side, a project, and a Gemini that does what `gemini` says. Everything else is real. */
export function createBridge(stateDir: string, { language = 'zh' as BridgeLanguage, maxWebSlots = 1 } = {}) {
  const projectDir = path.join(realpathSync.native(stateDir), 'project')
  mkdirSync(projectDir)
  saveConfig({ language, maxAppSlots: 1, maxWebSlots, queueTimeoutSec: 0.01, approvalTimeoutMin: 10 }, stateDir)
  const slots = ensureSlots(loadConfig(stateDir), stateDir)
  // As `prepare-slots` leaves it. Any other App slot is free again when its poller dies.
  Object.assign(slots.find((slot) => slot.id === 'app-1')!, { status: 'idle', convTitle: 'Bridge Slot 1', mountDir: projectDir })
  saveSlots(slots, stateDir)
  const gemini = {
    clock: Date.now(),
    asks: false,
    send: async (_prompt: string): Promise<WebDispatchOutput> => ({ ok: true }),
    look: async (): Promise<WebPollOutput> => ({ reachable: true, busy: true, done: false }),
    stop: async () => false,
  }
  const orch = new BridgeOrchestrator({
    stateDir,
    now: () => gemini.clock,
    sleep: async (ms) => void (gemini.clock += ms),
    appDriver: {
      dispatch: async ({ prompt }) => {
        const { ok } = await gemini.send(prompt)
        return { ok }
      },
      poll: async () => ({ reachable: true, busy: !gemini.asks, needsApproval: gemini.asks }),
      stopTask: () => gemini.stop(),
      focusWindow: async () => ({ ok: true }),
    },
    webDriver: {
      dispatch: ({ prompt }) => gemini.send(prompt),
      poll: () => gemini.look(),
      stopTask: () => gemini.stop(),
    },
  })
  const server = createMcpHandler({ orchestrator: orch, stateDir, spawnPoller: () => process.pid })
  return {
    stateDir,
    projectDir,
    gemini,
    orch,
    start: (target: TargetKind) => orch.startTask({ briefText: 'x', target, projectDir: target === 'app' ? projectDir : null }),
    call: (name: string, args: object) => askServer(server, 'tools/call', { name, arguments: args }),
    task: (id: string) => loadTask(id, stateDir)!,
    slot: (id: string) => loadSlots(stateDir).find((slot) => slot.id === id)!,
  }
}
export type Bridge = ReturnType<typeof createBridge>

/** What a command prints with --json. */
export const runJson = async (tc: TestContext, ...argv: string[]) => JSON.parse((await runQuietly(tc, [...argv, '--json'])).text)
