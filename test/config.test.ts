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

/**
 * Runs the real plugin worker against a minimal host, so settings reach config.json the way Orca sends them.
 * `settings` is what Orca stores: pass the same object again to restart the plugin.
 */
async function withWorker(
  settings: Record<string, unknown>,
  run: (worker: {
    changeSetting: (key: string, value: unknown) => Promise<void>
    request: (name: string, input?: unknown) => Promise<unknown>
    /** The settings the worker itself has written, in order. */
    written: string[]
    logs: string[]
  }) => Promise<void>,
  refused: string[] = [],
): Promise<void> {
  const requests = new Map<string, (input?: unknown) => Promise<unknown>>()
  const written: string[] = []
  const logs: string[] = []
  let onSettingsChange: (change: { key: string }) => void = () => {}
  // The worker posts its state once after the start and once after each settings change.
  let due = 1
  let posted = 0
  let wake = () => {}
  const settled = async () => {
    while (posted < due) await new Promise<void>((resolve) => (wake = resolve))
  }
  const change = (key: string, value: unknown) => {
    settings[key] = value
    due += 1
    onSettingsChange({ key })
  }
  const disposable = { dispose() {} }
  const orca = {
    log: (message: string) => logs.push(message),
    settings: {
      get: async (key?: string) => (key ? settings[key] : { ...settings }),
      // Orca reports the worker's own writes back to it, before set() resolves.
      set: async (key: string, value: unknown) => {
        if (refused.includes(key)) throw new Error('refused')
        written.push(key)
        change(key, value)
      },
      onDidChange: (listener: typeof onSettingsChange) => {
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
        posted += 1
        wake()
      },
    },
    commands: { register: () => disposable },
    host: { call: async () => ({}) },
  }

  activateWorker(orca as unknown as Parameters<typeof activateWorker>[0])
  try {
    await settled()
    await run({
      changeSetting: async (key, value) => {
        change(key, value)
        await settled()
      },
      request: async (name, input) => requests.get(name)!(input),
      written,
      logs,
    })
  } finally {
    await deactivate()
  }
}

/** What someone chose on the command line. The plugin still has PLUGIN_SETTINGS or its own older values. */
const CLI_CHOICES: Partial<BridgeConfig> = {
  language: 'en',
  defaultPermission: 'ask',
  modelMenuKeywords: 'fast=2.5 Flash',
  defaultThinkingLevel: 'high',
}
const STALE_SETTINGS = {
  ...PLUGIN_SETTINGS,
  language: 'zh',
  defaultPermission: 'full_access',
  modelMenuKeywords: '',
  defaultThinkingLevel: 'medium',
}

test('the plugin starts without touching config.json and brings its own settings in line with it', async () => {
  await withStateSandbox(async (stateDir) => {
    saveConfig({ ...PLUGIN_SETTINGS, ...CLI_CHOICES, ...FUTURE_KEYS }, stateDir)
    const before = readFileSync(configPath(stateDir), 'utf8')
    const settings: Record<string, unknown> = { ...STALE_SETTINGS }

    await withWorker(settings, async (worker) => {
      assert.equal(readFileSync(configPath(stateDir), 'utf8'), before)
      assert.deepEqual(settings, { ...PLUGIN_SETTINGS, ...CLI_CHOICES })
      assert.deepEqual([...worker.written].sort(), Object.keys(CLI_CHOICES).sort())
    })
    await withWorker(settings, async (worker) => {
      assert.equal(readFileSync(configPath(stateDir), 'utf8'), before)
      assert.deepEqual(settings, { ...PLUGIN_SETTINGS, ...CLI_CHOICES })
      assert.deepEqual(worker.written, [])
    })
  })
})

test('without a readable config.json the plugin writes one from its settings', async () => {
  for (const broken of [null, '', '{"language":"en"']) {
    await withStateSandbox(async (stateDir) => {
      if (broken !== null) writeConfigText(stateDir, broken)
      await withWorker({ ...STALE_SETTINGS, notOurs: 1 }, async (worker) => {
        const { updatedAt, ...config } = readConfigFile(stateDir)
        const { updatedAt: _default, ...defaults } = DEFAULT_CONFIG
        assert.deepEqual(config, { ...defaults, ...STALE_SETTINGS })
        assert.ok(Number(updatedAt) > 0)
        assert.deepEqual(worker.written, [])
      })
    })
  }
})

test('a change on the settings page reaches config.json alone', async () => {
  await withStateSandbox(async (stateDir) => {
    saveConfig({ ...PLUGIN_SETTINGS, ...CLI_CHOICES, ...FUTURE_KEYS }, stateDir)
    await withWorker({ ...STALE_SETTINGS }, async (worker) => {
      // The command line changes something else meanwhile; the settings page does not know yet.
      const { updatedAt: _before, ...config } = saveConfig({ modelMenuKeywords: 'pro=2.5 Pro' }, stateDir)
      await worker.changeSetting('maxWebSlots', 3)
      const { updatedAt: _after, ...changed } = readConfigFile(stateDir)
      assert.deepEqual(changed, { ...config, maxWebSlots: 3 })
    })
  })
})

test('a setting Orca refuses at startup is logged, and nothing else is held up', async () => {
  await withStateSandbox(async (stateDir) => {
    saveConfig({ ...PLUGIN_SETTINGS, ...CLI_CHOICES }, stateDir)
    const before = readFileSync(configPath(stateDir), 'utf8')
    for (const refused of [['language'], Object.keys(PLUGIN_SETTINGS)]) {
      const settings: Record<string, unknown> = { ...STALE_SETTINGS }
      await withWorker(
        settings,
        async (worker) => {
          assert.equal(readFileSync(configPath(stateDir), 'utf8'), before)
          assert.equal(settings.language, 'zh')
          assert.equal(settings.defaultPermission, refused.includes('defaultPermission') ? 'full_access' : 'ask')
          assert.match(worker.logs.join('\n'), /language.*refused/)
          const state = (await worker.request('bridge.getState')) as { config: BridgeConfig }
          assert.equal(state.config.language, 'en')
          assert.equal(state.config.defaultPermission, 'ask')
        },
        refused,
      )
    }
  })
})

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
      assert.equal(readConfigFile(stateDir).maxAppSlots, 3)

      await worker.changeSetting('maxAppSlots', 6)
      assert.deepEqual(unknownPart(readConfigFile(stateDir)), FUTURE_KEYS)
      assert.equal(readConfigFile(stateDir).maxAppSlots, 6)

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
    await withWorker({ ...PLUGIN_SETTINGS }, async (worker) => {
      check(loadConfig(stateDir))
      await worker.changeSetting('maxAppSlots', 6)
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
