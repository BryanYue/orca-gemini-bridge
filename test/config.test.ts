import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createMcpHandler } from '../src/cli/mcp-server.ts'
import { DEFAULT_CONFIG, loadConfig, normalizeConfig, saveConfig } from '../src/core/config.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import type { BridgeConfig } from '../src/core/types.ts'
import activateWorker, { deactivate } from '../src/worker.ts'
import { withStateSandbox } from './support/sandbox.ts'

const CLI_SOURCE = fileURLToPath(new URL('../src/cli/gemini-bridge.ts', import.meta.url))

/** What a newer version might have written. Every key and string says "future" so leaks are easy to spot. */
const FUTURE_KEYS = {
  futureFlag: false,
  futureZero: 0,
  futureNull: null,
  futureList: [1, 'future-two', null, { futureThree: [null, { futureDeep: true }, []] }],
  futureTree: { futureA: { futureB: { futureC: ['future-x', null, 0, ''] } }, futureEmpty: {} },
}

const PLUGIN_SETTINGS: Record<string, unknown> = {
  language: 'en',
  defaultPermission: 'ask',
  defaultModel: 'auto',
  defaultThinkingLevel: 'medium',
  modelMenuKeywords: '',
  maxAppSlots: 4,
  maxWebSlots: 5,
  approvalTimeoutMin: 0,
  webEnabled: true,
  webAllowOverflow: true,
  egoServerName: '',
  systemNotifications: false,
}

const configPath = (stateDir: string) => path.join(stateDir, 'config.json')

function writeConfigText(stateDir: string, text: string): void {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(configPath(stateDir), text, 'utf8')
}

function readConfigFile(stateDir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(configPath(stateDir), 'utf8')) as Record<string, unknown>
}

function unknownPart(config: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).filter(([key]) => !Object.hasOwn(DEFAULT_CONFIG, key)))
}

/** Runs the real plugin worker against a minimal host, so settings reach config.json the way Orca sends them. */
async function withWorker(
  settings: Record<string, unknown>,
  run: (worker: {
    changeSetting: (key: string, value: unknown) => Promise<void>
    changeAllSettings: (values: Record<string, unknown>) => Promise<void>
    request: (name: string, input?: unknown) => Promise<unknown>
  }) => Promise<void>,
): Promise<void> {
  const requests = new Map<string, (input?: unknown) => Promise<unknown>>()
  const waiting: Array<() => void> = []
  let onSettingsChange: (change: unknown) => void = () => {}
  const disposable = { dispose() {} }
  const orca = {
    log() {},
    settings: {
      get: async (key?: string) => (key ? settings[key] : { ...settings }),
      set: async (key: string, value: unknown) => {
        settings[key] = value
      },
      onDidChange: (listener: (change: unknown) => void) => {
        onSettingsChange = listener
        return disposable
      },
    },
    panels: {
      handle: (name: string, handler: (input?: unknown) => Promise<unknown>) => {
        requests.set(name, handler)
        return disposable
      },
      post: () => {
        for (const resolve of waiting.splice(0)) resolve()
      },
    },
    commands: { register: () => disposable },
    host: { call: async () => ({}) },
  }
  // The worker posts its state once a settings sync has reached the disk.
  const synced = () => new Promise<void>((resolve) => waiting.push(resolve))

  const activated = synced()
  activateWorker(orca as unknown as Parameters<typeof activateWorker>[0])
  try {
    await activated
    await run({
      changeSetting: async (key, value) => {
        settings[key] = value
        const done = synced()
        onSettingsChange({ key })
        await done
      },
      changeAllSettings: async (values) => {
        Object.assign(settings, values)
        const done = synced()
        onSettingsChange(undefined)
        await done
      },
      request: async (name, input) => requests.get(name)!(input),
    })
  } finally {
    await deactivate()
  }
}

test('unknown config keys survive load, save and plugin settings sync with their values unchanged', async () => {
  await withStateSandbox(async (stateDir) => {
    writeConfigText(stateDir, JSON.stringify({ ...FUTURE_KEYS, maxAppSlots: 2 }))

    assert.deepEqual(unknownPart(loadConfig(stateDir)), FUTURE_KEYS)
    assert.equal(loadConfig(stateDir).maxAppSlots, 2)

    const saved = saveConfig({ maxAppSlots: 3 }, stateDir)
    assert.deepEqual(unknownPart(saved), FUTURE_KEYS)
    assert.deepEqual(unknownPart(readConfigFile(stateDir)), FUTURE_KEYS)
    assert.equal(readConfigFile(stateDir).maxAppSlots, 3)

    await withWorker({ ...PLUGIN_SETTINGS }, async (worker) => {
      assert.deepEqual(unknownPart(readConfigFile(stateDir)), FUTURE_KEYS)
      assert.equal(readConfigFile(stateDir).maxAppSlots, 4)

      await worker.changeSetting('maxAppSlots', 6)
      assert.deepEqual(unknownPart(readConfigFile(stateDir)), FUTURE_KEYS)
      assert.equal(readConfigFile(stateDir).maxAppSlots, 6)

      await worker.changeAllSettings({ maxAppSlots: 7, language: 'zh' })
      assert.deepEqual(unknownPart(readConfigFile(stateDir)), FUTURE_KEYS)
      assert.equal(readConfigFile(stateDir).maxAppSlots, 7)

      await worker.request('bridge.setPermission', { permission: 'safe_auto' })
      assert.deepEqual(unknownPart(readConfigFile(stateDir)), FUTURE_KEYS)
      assert.equal(readConfigFile(stateDir).defaultPermission, 'safe_auto')
    })
  })
})

test('known config keys keep their validation and defaults when unknown keys are present', () => {
  const invalid = {
    language: 'fr',
    defaultPermission: 'root',
    defaultModel: 'gpt',
    defaultThinkingLevel: 'max',
    modelMenuKeywords: 7,
    maxAppSlots: 'many',
    maxWebSlots: 99,
    approvalTimeoutMin: -5,
    queueTimeoutSec: 0,
    pollIntervalMs: 1,
    webEnabled: 'false',
    webAllowOverflow: 0,
    egoServerName: null,
    systemNotifications: 'yes',
    updatedAt: 42,
  }
  const expected: BridgeConfig = {
    ...DEFAULT_CONFIG,
    maxWebSlots: 10,
    approvalTimeoutMin: 0,
    queueTimeoutSec: 1,
    pollIntervalMs: 250,
    updatedAt: 42,
  }
  assert.deepEqual(normalizeConfig(invalid), expected)
  assert.deepEqual(normalizeConfig({ ...invalid, ...FUTURE_KEYS }), { ...expected, ...FUTURE_KEYS })
  assert.deepEqual(normalizeConfig({ updatedAt: 42 }), { ...DEFAULT_CONFIG, updatedAt: 42 })

  const base: BridgeConfig = { ...DEFAULT_CONFIG, defaultPermission: 'safe_auto', maxAppSlots: 2, webEnabled: false }
  assert.deepEqual(normalizeConfig(invalid, base), {
    ...expected,
    defaultPermission: 'safe_auto',
    maxAppSlots: 2,
    webEnabled: false,
  })

  for (const notAnObject of [null, undefined, 'text', 3, ['a', 'b']]) {
    const { updatedAt, ...rest } = normalizeConfig(notAnObject)
    const { updatedAt: _default, ...defaults } = DEFAULT_CONFIG
    assert.deepEqual(rest, defaults)
    assert.ok(updatedAt > 0)
  }
})

test('a __proto__ key in config.json stays data and never reaches a prototype', async () => {
  await withStateSandbox(async (stateDir) => {
    const hostile = '{"polluted":true,"defaultPermission":"full_access","webEnabled":false}'
    writeConfigText(
      stateDir,
      `{"__proto__":${hostile},"constructor":{"prototype":${hostile}},` +
        `"futureTree":{"__proto__":${hostile}},"maxAppSlots":2}`,
    )
    const check = (config: object) => {
      assert.equal(Object.getPrototypeOf(config), Object.prototype)
      assert.equal((config as Record<string, unknown>).polluted, undefined)
      assert.equal((config as BridgeConfig).defaultPermission, 'ask')
      assert.equal((config as BridgeConfig).webEnabled, true)
      assert.equal(({} as Record<string, unknown>).polluted, undefined)
    }
    check(loadConfig(stateDir))
    check(saveConfig({ maxAppSlots: 3 }, stateDir))
    await withWorker({ ...PLUGIN_SETTINGS }, async () => {
      check(loadConfig(stateDir))
    })
    assert.match(readFileSync(configPath(stateDir), 'utf8'), /"__proto__": \{\s+"polluted": true/)
  })
})

test('unknown config keys do not show up in CLI, MCP or panel output', async () => {
  await withStateSandbox(async (stateDir) => {
    writeConfigText(stateDir, JSON.stringify({ ...FUTURE_KEYS, maxAppSlots: 2 }))
    const cli = (...args: string[]) => {
      const res = spawnSync(process.execPath, [CLI_SOURCE, ...args], { encoding: 'utf8', timeout: 15_000 })
      assert.equal(res.status, 0, res.stderr)
      return res.stdout
    }
    const outputs: Record<string, string> = {
      'config --json': cli('config', '--json'),
      'config --set --json': cli('config', '--set-app-slots', '3', '--json'),
      'config text': cli('config'),
      'status --all --json': cli('status', '--all', '--json'),
      'slots --json': cli('slots', '--json'),
    }
    assert.deepEqual(Object.keys(JSON.parse(outputs['config --json'])), Object.keys(DEFAULT_CONFIG))
    assert.equal(JSON.parse(outputs['config --set --json']).maxAppSlots, 3)

    const unused = async () => assert.fail('no driver call expected')
    const handle = createMcpHandler({
      stateDir,
      orchestrator: new BridgeOrchestrator({
        stateDir,
        appDriver: { dispatch: unused, poll: unused, stopTask: unused, focusWindow: unused },
        webDriver: { dispatch: unused, poll: unused, stopTask: unused },
      }),
    })
    const status = await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'status', arguments: { all: true } },
    })
    outputs['MCP status'] = JSON.stringify(status)
    await withWorker({ ...PLUGIN_SETTINGS }, async (worker) => {
      outputs['panel state'] = JSON.stringify(await worker.request('bridge.getState'))
    })

    for (const [name, text] of Object.entries(outputs)) {
      assert.ok(text.length > 0, name)
      assert.doesNotMatch(text, /future/i, name)
    }
    assert.deepEqual(unknownPart(readConfigFile(stateDir)), FUTURE_KEYS)
  })
})
