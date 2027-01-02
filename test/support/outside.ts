// Runs the bridge as it is installed: its commands, its MCP server, its pollers and its drivers are the real ones, and
// only `ego-browser` and `orca` are not. Those are child processes as well, and what they talk to is in the test.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createMcpHandler } from '../../src/cli/mcp-server.ts'
import { loadConfig, saveConfig } from '../../src/core/config.ts'
import type { BridgeLanguage } from '../../src/core/i18n.ts'
import { withLock } from '../../src/core/lock.ts'
import { BridgeOrchestrator } from '../../src/core/orchestrator.ts'
import { resolveEgoBrowserBin, resolveOrcaBin } from '../../src/core/paths.ts'
import { ensureSlots, loadSlots, loadTask } from '../../src/core/store.ts'
import { GeminiAppDriver } from '../../src/drivers/gemini-app-driver.ts'
import { GeminiWebDriver } from '../../src/drivers/gemini-web-driver.ts'
import { FakeEgoLite } from './fake-ego-lite.ts'
import { FakeGeminiApp } from './fake-gemini-app.ts'
import { withStateSandbox } from './sandbox.ts'
import { askServer, runQuietly } from './surfaces.ts'
import './on-macos.ts'

/** What `orca computer … --json` prints. */
async function computer(app: FakeGeminiApp, [command, ...args]: string[]): Promise<object> {
  const option = (name: string) => args[args.indexOf(`--${name}`) + 1]
  const index = Number(option('element-index'))
  // The window goes on while nobody looks.
  app.clock = Date.now()
  if (command === 'get-app-state') {
    return { ok: true, result: { snapshot: { treeText: (await app.getAppState()).snapshot.treeText } } }
  }
  const done =
    command === 'click'
      ? await app.click('', index)
      : command === 'set-value'
        ? await app.setValue('', index, option('value'))
        : await app.launchAppBackground()
  return 'error' in done && done.error ? { ok: false, error: { message: done.error } } : { ok: true, result: {} }
}

export async function withOutside(
  { language = 'zh' as BridgeLanguage }: { language?: BridgeLanguage },
  run: (world: ReturnType<typeof createWorld>) => Promise<void>,
): Promise<void> {
  await withStateSandbox(async (stateDir) => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'gb-out-'))
    const bin = path.join(home, '.local', 'bin')
    mkdirSync(bin, { recursive: true })
    const fake = fileURLToPath(new URL('fake-command.ts', import.meta.url))
    for (const name of ['ego-browser', 'orca']) {
      writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${fake}" ${name} "$@"\n`)
      chmodSync(path.join(bin, name), 0o755)
    }
    const env = { HOME: home, ORCA_CLI_COMMAND: path.join(bin, 'orca'), GEMINI_BRIDGE_SKIP_CALLER_LOOKUP: '1' }
    const previous = Object.keys(env).map((key) => [key, process.env[key]] as const)
    Object.assign(process.env, env)

    const world = createWorld(stateDir, language)
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      let asked = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk) => (asked += chunk))
      // A command that was killed is not there to be told.
      socket.on('error', () => {})
      socket.on('end', async () => {
        const { name, args, input } = JSON.parse(asked) as { name: string; args: string[]; input: string }
        const answer = name === 'orca' ? computer(world.app, args.slice(1)).then((reply) => [JSON.stringify(reply)]) : world.lite.run(input)
        socket.end(
          JSON.stringify(await answer.then((lines) => ({ stdout: `${lines.join('\n')}\n` }), (err) => ({ stderr: String(err), code: 1 }))),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(path.join(home, 'app.sock'), resolve))
    try {
      assert.deepEqual([resolveEgoBrowserBin(), resolveOrcaBin()], [path.join(bin, 'ego-browser'), path.join(bin, 'orca')])
      await run(world)
    } finally {
      server.close()
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(home, { recursive: true, force: true })
    }
  })
}

function createWorld(stateDir: string, language: BridgeLanguage) {
  const projectDir = path.join(realpathSync.native(stateDir), 'project')
  mkdirSync(projectDir)
  saveConfig({ language, maxAppSlots: 1, maxWebSlots: 1, queueTimeoutSec: 0.01, pollIntervalMs: 250 }, stateDir)
  ensureSlots(loadConfig(stateDir), stateDir)
  const orch = new BridgeOrchestrator({
    appDriver: new GeminiAppDriver({ language: () => language }),
    webDriver: new GeminiWebDriver({ language: () => language }),
  })
  const server = createMcpHandler({ orchestrator: orch })
  const call = (name: string, args: object) => askServer(server, 'tools/call', { name, arguments: args })
  return {
    stateDir,
    projectDir,
    lite: new FakeEgoLite(),
    app: new FakeGeminiApp(),
    /** Asks the MCP server, which can go on with something else meanwhile. */
    call: async (name: string, args: object) => JSON.parse(await call(name, args)),
    /** Runs a command to its end. Only one at a time: what it prints is caught on its way out of this process. */
    cli: async (t: TestContext, ...argv: string[]) => {
      const { code, text } = await runQuietly(t, [...argv, '--json'])
      // `wait` is back as soon as the task is saved. Its slot is saved next, under the same lock.
      await withLock('slots', () => {}, { stateDir })
      return { code, ...JSON.parse(text) }
    },
    say: async (t: TestContext, ...argv: string[]) => (await runQuietly(t, argv)).text,
    task: (id: string) => loadTask(id, stateDir)!,
    slot: (id: string) => loadSlots(stateDir).find((slot) => slot.id === id)!,
  }
}
export type Outside = ReturnType<typeof createWorld>

/** Every look at the page is made by the test. What the bridge waits for takes no time. */
export function byHand({ lite, stateDir }: Outside): BridgeOrchestrator {
  const sleep = async (ms: number) => void (lite.clock += ms)
  return new BridgeOrchestrator({
    stateDir,
    appDriver: {} as never,
    webDriver: new GeminiWebDriver({
      runner: { runScript: async (script) => ({ ok: true, stdout: (await lite.run(script)).join('\n'), stderr: '' }) },
      sleep,
    }),
    now: () => lite.clock,
    sleep,
  })
}
