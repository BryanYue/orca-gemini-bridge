import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inspectCommands } from '../src/core/command-check.ts'
import { DEFAULT_CONFIG } from '../src/core/config.ts'
import { runDoctor } from '../src/core/doctor.ts'
import { t } from '../src/core/i18n.ts'
import { snapshotToView } from '../src/worker.ts'
import { buildSnapshot, saveSlots } from '../src/core/store.ts'
import type { BridgeConfig, SlotRecord } from '../src/core/types.ts'
// @ts-expect-error plain .mjs helper, shared with the CLI child processes
import { furnishHome, installWorld } from './support/doctor-world.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(REPO_ROOT, 'src', 'cli', 'gemini-bridge.ts')
const WORLD_HELPER = pathToFileURL(path.join(REPO_ROOT, 'test', 'support', 'doctor-world.mjs')).href
const VERSION = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version as string

interface World {
  platform: NodeJS.Platform
  app: boolean
  folders: string[]
  orca: boolean
  ego: boolean
  alias?: string
  appVersion?: string
}

const MAC: World = { platform: 'darwin', app: true, folders: ['/tmp/connected'], orca: true, ego: true }

function temp(): string {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gb-doctor-')))
}

/** In-process: a HOME, a state dir and a PATH of our own, with the machine played by the world. */
let current: World = MAC
const ambientPlatform = process.platform
function inWorld<T>(world: World, run: (dirs: { home: string; stateDir: string }) => T): T {
  const root = temp()
  const home = path.join(root, 'home')
  const stateDir = path.join(root, 'state')
  mkdirSync(home)
  const previous = { HOME: process.env.HOME, PATH: process.env.PATH, ORCA_CLI_COMMAND: process.env.ORCA_CLI_COMMAND }
  Object.assign(process.env, { HOME: home, PATH: path.join(home, 'bin'), ORCA_CLI_COMMAND: 'orca' })
  try {
    current = world
    furnishHome(world, home)
    return run({ home, stateDir })
  } finally {
    current = { ...MAC, platform: ambientPlatform }
    Object.assign(process.env, previous)
    rmSync(root, { recursive: true, force: true })
  }
}
current = { ...MAC, platform: ambientPlatform }
installWorld(() => current)

const config = (patch: Partial<BridgeConfig> = {}): BridgeConfig => ({ ...DEFAULT_CONFIG, ...patch })

test('each carrier is judged on its own; either one makes the whole check pass', () => {
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    for (const app of [true, false]) {
      for (const folders of [['/tmp/connected'], []]) {
        for (const orca of [true, false]) {
          for (const ego of [true, false]) {
            for (const webEnabled of [true, false]) {
              const world: World = { platform, app, folders, orca, ego }
              const cell = JSON.stringify({ ...world, webEnabled })
              const report = inWorld(world, ({ stateDir }) =>
                runDoctor({ stateDir, config: config({ webEnabled }) }),
              )
              const webUsable = platform !== 'linux' && webEnabled && ego
              const appUsable = platform === 'darwin' && app && orca && folders.length > 0
              const { web, app: appCarrier } = report.carriers!
              assert.equal(web!.usable, webUsable, cell)
              assert.equal(web!.readySlots, webUsable ? 5 : 0, cell)
              assert.equal(appCarrier!.usable, appUsable, cell)
              assert.equal(appCarrier!.readySlots, appUsable ? 5 : 0, cell)
              assert.equal(report.ok, webUsable || appUsable, cell)
              assert.equal(web!.reasonCode === null, webUsable, cell)
              assert.equal(appCarrier!.reasonCode === null, appUsable, cell)
              assert.equal(web!.reason === null, webUsable, cell)
              const slots = report.items.find((item) => item.id === 'slots')!
              assert.match(slots.detail, new RegExp(`网页版 ${webUsable ? 5 : 0}/5`), cell)
              assert.equal(slots.status, report.ok ? 'ok' : 'warn', cell)
            }
          }
        }
      }
    }
  }
})

test('reasons name what is missing, and a found ego-browser is never reported as signed in', () => {
  const run = (world: World, patch: Partial<BridgeConfig> = {}) =>
    inWorld(world, ({ stateDir }) => runDoctor({ stateDir, config: config(patch) }).carriers!)
  assert.equal(run({ ...MAC, platform: 'linux' }).web!.reasonCode, 'linux_unsupported')
  assert.match(run({ ...MAC, platform: 'linux' }).web!.reason!, /Linux 暂不支持/)
  assert.equal(run({ ...MAC, platform: 'linux' }).app!.reasonCode, 'not_macos')
  assert.equal(run({ ...MAC, ego: false }).web!.reasonCode, 'no_ego_browser')
  assert.equal(run(MAC, { webEnabled: false }).web!.reasonCode, 'web_disabled')
  assert.equal(run({ ...MAC, app: false }).app!.reasonCode, 'not_installed')
  assert.equal(run({ ...MAC, orca: false }).app!.reasonCode, 'orca_computer_unavailable')
  assert.equal(run({ ...MAC, folders: [] }).app!.reasonCode, 'no_connected_folder')
  assert.match(run(MAC).web!.note!, /无法检查.*登录/)
  assert.match(run(MAC, { language: 'en' }).web!.note!, /cannot check.*signed in/i)
  assert.match(run({ ...MAC, platform: 'win32' }).web!.note!, /实验性、未验证/)
  assert.equal(run({ ...MAC, ego: false }).web!.note, null)
})

test('doctor and a failed dispatch describe a missing ego-browser in the same words', () => {
  for (const language of ['zh', 'en'] as const) {
    const report = inWorld({ ...MAC, ego: false }, ({ stateDir }) => runDoctor({ stateDir, config: config({ language }) }))
    const dispatched = t(language).egoBrowserMissing
    assert.ok(dispatched.includes(report.carriers!.web!.reason!), dispatched)
    assert.ok(dispatched.includes(report.items.find((item) => item.id === 'ego_browser')!.steps[0]), dispatched)
  }
})

function slot(target: 'app' | 'web', index: number, status: SlotRecord['status']): SlotRecord {
  return {
    id: `${target}-${index}`,
    target,
    index,
    status,
    convTitle: null,
    convId: null,
    mountDir: null,
    taskSpaceName: null,
    currentTaskId: null,
    leasePid: null,
    leaseStartedAt: null,
    lastError: null,
    updatedAt: 1,
  }
}

test('slots in error are not ready, on both sides alike', () => {
  const run = (slots: SlotRecord[]) =>
    inWorld(MAC, ({ stateDir }) => {
      saveSlots(slots, stateDir)
      return runDoctor({ stateDir, config: config() })
    })

  const some = run([slot('app', 1, 'error'), slot('app', 2, 'busy'), slot('web', 1, 'error'), slot('web', 2, 'idle')])
  assert.deepEqual([some.carriers!.app!.readySlots, some.carriers!.web!.readySlots], [4, 4])

  const all = run([1, 2, 3, 4, 5].flatMap((i) => [slot('app', i, 'error'), slot('web', i, 'error')]))
  assert.deepEqual([all.carriers!.app!.readySlots, all.carriers!.web!.readySlots], [0, 0])
  assert.deepEqual(
    [all.carriers!.app!.reasonCode, all.carriers!.web!.reasonCode],
    ['all_slots_error', 'all_slots_error'],
  )
  assert.equal(all.ok, false)

  // A leftover beyond the configured limit does not count either way.
  const beyond = run([slot('app', 9, 'error'), slot('web', 9, 'error')])
  assert.deepEqual([beyond.carriers!.app!.readySlots, beyond.carriers!.web!.readySlots], [5, 5])
})

/** The CLI from source, in a child that sees the world through doctor-world.mjs. */
function cli(world: World, args: string[], options: { root?: string; env?: Record<string, string> } = {}) {
  const root = options.root ?? temp()
  const home = path.join(root, 'home')
  mkdirSync(home, { recursive: true })
  furnishHome(world, home)
  const result = spawnSync(process.execPath, ['--import', WORLD_HELPER, CLI, ...args], {
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: path.join(root, 'bin'),
      GEMINI_BRIDGE_STATE_DIR: path.join(root, 'state'),
      ORCA_CLI_COMMAND: 'orca',
      GB_WORLD: JSON.stringify(world),
      ...options.env,
    },
    encoding: 'utf8',
    timeout: 20_000,
  })
  return { ...result, root, home, stateDir: path.join(root, 'state') }
}

test('--target checks one side, decides by it alone and leaves the saved full check byte for byte', () => {
  const root = temp()
  try {
    const world: World = { ...MAC, app: false }
    const full = cli(world, ['doctor', '--json'], { root })
    assert.equal(full.status, 0, full.stdout + full.stderr)
    const cacheFile = path.join(full.stateDir, 'doctor.json')
    const cache = readFileSync(cacheFile)

    const web = cli(world, ['doctor', '--target', 'web', '--json'], { root })
    assert.equal(web.status, 0, web.stdout)
    const webReport = JSON.parse(web.stdout)
    assert.equal(webReport.target, 'web')
    assert.equal(webReport.carriers.web.usable, true)
    assert.equal(webReport.carriers.app, null)
    assert.deepEqual(
      webReport.items.map((item: { id: string }) => item.id),
      ['mcp_binary', 'commands', 'ego_browser', 'slots', 'host_profiles'],
    )
    for (const key of ['geminiInstalled', 'orcaComputerAvailable', 'connectedFolders', 'activeUserAlias']) {
      assert.equal(key in webReport, false, `${key} belongs to the side that was not checked`)
    }

    const app = cli(world, ['doctor', '--target=app', '--json'], { root })
    assert.equal(app.status, 1, app.stdout)
    const appReport = JSON.parse(app.stdout)
    assert.equal(appReport.ok, false)
    assert.equal(appReport.carriers.web, null)
    assert.equal(appReport.carriers.app.reasonCode, 'not_installed')
    assert.equal('egoBrowserPath' in appReport, false)
    assert.doesNotMatch(appReport.items.find((item: { id: string }) => item.id === 'slots').detail, /网页版/)

    const text = cli(world, ['doctor', '--target', 'web'], { root })
    assert.match(text.stdout, /Gemini\.app：本次未检查/)
    assert.deepEqual(readFileSync(cacheFile), cache)

    for (const bad of [['--target', 'auto'], ['--target', 'ios'], ['--target'], ['--redact=no']]) {
      const res = cli(world, ['doctor', ...bad, '--json'], { root })
      assert.equal(res.status, 2, `${bad.join(' ')}: ${res.stdout}`)
      assert.equal(JSON.parse(res.stdout).code, 'invalid_params')
    }
    assert.deepEqual(readFileSync(cacheFile), cache)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const SECRETS = [
  'zhangwei.work',
  'zhang.wei@example.com',
  '张伟',
  'zhangwei',
  '我的 项目',
  '绝密 client-acme',
  'zhangwei-ego-instance',
  'acme-private-fork',
]

test('--redact prints only known-safe fields, in both languages, and saves nothing', () => {
  for (const language of ['zh', 'en']) {
    const root = path.join(temp(), '张伟 的 目录')
    try {
      const home = path.join(root, 'home')
      mkdirSync(path.join(root, 'state'), { recursive: true })
      mkdirSync(path.join(root, 'bin'), { recursive: true })
      writeFileSync(
        path.join(root, 'state', 'config.json'),
        JSON.stringify({ language, egoServerName: 'zhangwei-ego-instance', note: 'zhang.wei@example.com' }),
      )
      // A third party's package under the plugin's command and its old name, with a name that identifies someone.
      const foreign = path.join(root, 'npm', 'node_modules', '@zhangwei', 'acme-private-fork')
      mkdirSync(path.join(foreign, 'bin'), { recursive: true })
      writeFileSync(
        path.join(foreign, 'package.json'),
        JSON.stringify({
          name: '@zhangwei/acme-private-fork',
          version: '9.9.9-zhangwei',
          bin: { 'gemini-bridge-mcp': 'bin/x', 'orca-gemini-bridge-mcp': 'bin/x' },
        }),
      )
      writeFileSync(path.join(foreign, 'bin', 'x'), '')
      for (const name of ['gemini-bridge-mcp', 'orca-gemini-bridge-mcp']) {
        symlinkSync(path.join(foreign, 'bin', 'x'), path.join(root, 'bin', name))
      }
      symlinkSync(path.join(root, '我的 项目', 'gone'), path.join(root, 'bin', 'gemini-bridge'))

      const world: World = {
        ...MAC,
        alias: 'zhangwei.work',
        folders: [path.join(home, '我的 项目', '绝密 client-acme')],
        appVersion: '1.2 (zhangwei)',
      }
      const env = { USER: '张伟', LOGNAME: 'zhangwei' }
      for (const extra of [[], ['--target', 'web'], ['--target', 'app']]) {
        for (const json of [[], ['--json']]) {
          const res = cli(world, ['doctor', '--redact', ...extra, ...json], { root, env })
          const label = `${language} ${extra.join(' ')} ${json.join(' ')}`
          assert.equal(res.status, 0, `${label}: ${res.stdout}${res.stderr}`)
          const out = res.stdout + res.stderr
          for (const secret of [...SECRETS, root, home, os.tmpdir(), '/']) {
            if (secret === '/') continue
            assert.equal(out.includes(secret), false, `${label} leaks ${secret}:\n${out}`)
          }
          assert.doesNotMatch(out, /(^|[\s"'(])\/[A-Za-z]/m, `${label} prints a path:\n${out}`)
          assert.match(out, new RegExp(VERSION.replaceAll('.', '\\.')), label)
          assert.match(out, new RegExp(`node\\D+${process.versions.node.split('.')[0]}\\.`, 'i'), label)
          if (json.length) {
            const report = JSON.parse(res.stdout)
            assert.equal(report.redacted, true)
            assert.equal(report.platform, 'darwin')
            for (const name of ['gemini-bridge-mcp', 'orca-gemini-bridge-mcp']) {
              assert.equal(report.commands.find((c: { name: string }) => c.name === name).state, 'foreign')
            }
          }
        }
      }
      assert.deepEqual(readdirSync(path.join(root, 'state')), ['config.json'])

      // The same home unredacted does carry them: the search above can find what it looks for.
      const full = cli(world, ['doctor', '--json'], { root, env })
      for (const secret of ['zhangwei.work', '绝密 client-acme', 'acme-private-fork', home]) {
        assert.ok(full.stdout.includes(secret), `full output should carry ${secret}`)
      }
    } finally {
      rmSync(path.dirname(root), { recursive: true, force: true })
    }
  }
})

/** A directory that looks like an installed or checked-out package with the given commands. */
function fakePackage(root: string, name: string, version: string, commands: string[]) {
  mkdirSync(path.join(root, 'bin'), { recursive: true })
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name, version, bin: Object.fromEntries(commands.map((c) => [c, `bin/${c}`])) }),
  )
  for (const command of commands) {
    writeFileSync(path.join(root, 'bin', command), '#!/bin/sh\nexit 1\n')
    chmodSync(path.join(root, 'bin', command), 0o755)
  }
}

const ALL_COMMANDS = ['orca-gemini-bridge', 'orca-gemini-bridge-mcp', 'gemini-bridge', 'gemini-bridge-mcp']

function commandCase(build: (dirs: { root: string; current: string; bin: (name: string) => string; link: (name: string, target: string) => void }) => string[]) {
  const root = temp()
  try {
    const current = path.join(root, 'current')
    fakePackage(current, 'orca-gemini-bridge', '0.2.0', ALL_COMMANDS)
    const bin = (name: string) => {
      const dir = path.join(root, name)
      mkdirSync(dir, { recursive: true })
      return dir
    }
    const link = (name: string, target: string) => symlinkSync(target, path.join(bin('local'), name))
    const dirs = build({ root, current, bin, link })
    const found = inspectCommands({ pathEnv: dirs.join(path.delimiter), runningRoot: current, runningVersion: '0.2.0' })
    return Object.fromEntries(found.map((command) => [command.name, command]))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const states = (found: ReturnType<typeof commandCase>) =>
  Object.fromEntries(Object.entries(found).map(([name, c]) => [name, c.brokenLinks.length ? `${c.state}+broken` : c.state]))

test('command check: a correct install', () => {
  const found = commandCase(({ current, bin, link }) => {
    for (const name of ALL_COMMANDS) link(name, path.join(current, 'bin', name))
    return [bin('local')]
  })
  assert.deepEqual(states(found), Object.fromEntries(ALL_COMMANDS.map((name) => [name, 'ok'])))
})

test('command check: a third party package with the same command ahead on PATH', () => {
  const found = commandCase(({ root, current, bin, link }) => {
    const other = path.join(root, 'npm', 'lib', 'node_modules', 'gemini-bridge-mcp')
    fakePackage(other, 'gemini-bridge-mcp', '0.0.1', ['gemini-bridge-mcp'])
    mkdirSync(bin('npm-bin'), { recursive: true })
    symlinkSync(path.join(other, 'bin', 'gemini-bridge-mcp'), path.join(bin('npm-bin'), 'gemini-bridge-mcp'))
    for (const name of ALL_COMMANDS) link(name, path.join(current, 'bin', name))
    return [bin('npm-bin'), bin('local')]
  })
  assert.equal(found['gemini-bridge-mcp'].state, 'foreign')
  assert.equal(found['gemini-bridge-mcp'].packageName, 'gemini-bridge-mcp')
  assert.equal(found['orca-gemini-bridge'].state, 'ok')
})

test('command check: an old link to a file that no longer exists', () => {
  const found = commandCase(({ root, current, bin, link }) => {
    link('gemini-bridge-mcp', path.join(root, 'deleted', 'bin', 'gemini-bridge-mcp'))
    fakePackage(path.join(root, 'npm'), 'orca-gemini-bridge', '0.2.0', ALL_COMMANDS)
    return [bin('local'), path.join(root, 'npm', 'bin')]
  })
  assert.equal(found['gemini-bridge-mcp'].brokenLinks.length, 1)
  assert.equal(found['gemini-bridge-mcp'].state, 'ok', 'the shell skips a dangling link and runs the next one')
  assert.equal(found['gemini-bridge'].brokenLinks.length, 0)
})

test('command check: old links into another checkout', () => {
  const found = commandCase(({ root, current, bin, link }) => {
    const old = path.join(root, 'old-checkout')
    fakePackage(old, 'orca-gemini-bridge', '0.1.3', ['gemini-bridge', 'gemini-bridge-mcp'])
    link('gemini-bridge', path.join(old, 'bin', 'gemini-bridge'))
    link('gemini-bridge-mcp', path.join(old, 'bin', 'gemini-bridge-mcp'))
    return [bin('local'), path.join(current, 'bin')]
  })
  assert.deepEqual(states(found), {
    'orca-gemini-bridge': 'ok',
    'orca-gemini-bridge-mcp': 'ok',
    'gemini-bridge': 'other_copy',
    'gemini-bridge-mcp': 'other_copy',
  })
  assert.equal(found['gemini-bridge-mcp'].version, '0.1.3')
})

test('command check: one other checkout for every name is fine only at the running version', () => {
  const at = (version: string) =>
    commandCase(({ root, bin, link }) => {
      const other = path.join(root, 'checkout')
      fakePackage(other, 'orca-gemini-bridge', version, ALL_COMMANDS)
      for (const name of ALL_COMMANDS) link(name, path.join(other, 'bin', name))
      return [bin('local')]
    })
  // The Orca plugin runs its own copy while PATH holds the user's install: same version, no warning.
  assert.deepEqual([...new Set(Object.values(states(at('0.2.0'))))], ['ok'])
  assert.deepEqual([...new Set(Object.values(states(at('0.1.3'))))], ['other_copy'])
})

test('command check: two copies of the same version are still reported as a split install', () => {
  const found = commandCase(({ root, current, bin, link }) => {
    const other = path.join(root, 'other-checkout')
    fakePackage(other, 'orca-gemini-bridge', '0.2.0', ALL_COMMANDS)
    link('gemini-bridge-mcp', path.join(other, 'bin', 'gemini-bridge-mcp'))
    return [bin('local'), path.join(current, 'bin')]
  })
  assert.equal(found['gemini-bridge-mcp'].state, 'other_copy')
  assert.equal(found['orca-gemini-bridge-mcp'].state, 'ok')
})

test('command check: only the new names, and none of the four', () => {
  const onlyNew = commandCase(({ current, bin, link }) => {
    for (const name of ALL_COMMANDS.slice(0, 2)) link(name, path.join(current, 'bin', name))
    return [bin('local')]
  })
  assert.deepEqual(states(onlyNew), {
    'orca-gemini-bridge': 'ok',
    'orca-gemini-bridge-mcp': 'ok',
    'gemini-bridge': 'missing',
    'gemini-bridge-mcp': 'missing',
  })
  const none = commandCase(({ bin }) => [bin('empty')])
  assert.deepEqual([...new Set(Object.values(states(none)))], ['missing'])
})

test('command check: npm shims name their package, injected npm directories are ignored, nothing runs', () => {
  const found = commandCase(({ root, bin }) => {
    // What npm writes on Windows: a text shim beside node_modules instead of a link.
    const prefix = bin('prefix')
    fakePackage(path.join(prefix, 'node_modules', 'orca-gemini-bridge'), 'orca-gemini-bridge', '0.2.0', ALL_COMMANDS)
    writeFileSync(
      path.join(prefix, 'gemini-bridge-mcp'),
      '#!/bin/sh\nexec node "$basedir/node_modules/orca-gemini-bridge/bin/gemini-bridge-mcp" "$@"\n',
    )
    writeFileSync(path.join(bin('local'), 'gemini-bridge'), `#!/bin/sh\ntouch "${path.join(root, 'ran')}"\n`)
    // npx and npm run put their own directory first; the user's shell does not see it.
    const injected = path.join(root, '_npx', 'abc', 'node_modules', '.bin')
    mkdirSync(injected, { recursive: true })
    writeFileSync(path.join(injected, 'gemini-bridge-mcp'), '')
    return [injected, bin('local'), prefix]
  })
  assert.equal(found['gemini-bridge-mcp'].state, 'ok')
  assert.equal(found['gemini-bridge-mcp'].version, '0.2.0')
  assert.equal(found['gemini-bridge'].state, 'unknown')
})

test('a missing plugin command is reported as such, whatever old name or unreachable copy is around', () => {
  const link = (dir: string, name: string) => {
    mkdirSync(dir, { recursive: true })
    symlinkSync(path.join(REPO_ROOT, 'bin', 'gemini-bridge-mcp'), path.join(dir, name))
  }
  const cases: Record<string, (home: string) => void> = {
    'nothing installed': () => {},
    'only the old name': (home) => link(path.join(home, 'bin'), 'gemini-bridge-mcp'),
    // Orca starts the command from PATH, so a copy outside it does not help.
    'new name off PATH': (home) => link(path.join(home, '.local', 'bin'), 'orca-gemini-bridge-mcp'),
  }
  for (const [label, arrange] of Object.entries(cases)) {
    for (const language of ['zh', 'en'] as const) {
      const report = inWorld(MAC, ({ home, stateDir }) => {
        arrange(home)
        return runDoctor({ stateDir, config: config({ language }) })
      })
      const entry = report.items.find((i) => i.id === 'mcp_binary')!
      const text = [entry.label, entry.detail, ...entry.steps].join('\n')
      assert.equal(entry.status, 'fail', `${label}: ${text}`)
      assert.match(entry.detail, language === 'en' ? /The Orca plugin starts its own MCP/ : /Orca 插件.*启动自己的 MCP/)
      assert.match(text, /npm install -g orca-gemini-bridge$/m)
      assert.match(text, language === 'en' ? /not affected.*setup-agent/ : /setup-agent.*不受影响/)
      assert.doesNotMatch(text, /(?<!orca-)gemini-bridge-mcp|install\.mjs/)
      assert.equal(/[\u4e00-\u9fff]/.test(text), language === 'zh', text)

      const commands = report.items.find((i) => i.id === 'commands')!
      assert.equal(commands.status, 'warn', label)
      assert.match(commands.steps.join('\n'), /orca-gemini-bridge-mcp.*npm install -g orca-gemini-bridge\b(?!-)/)
      // Setting up an agent on its own works without this command, so the check as a whole still passes.
      assert.equal(report.ok, true, label)
    }
  }
})

test('the commands item warns, and says the plugin starts orca-gemini-bridge-mcp', () => {
  const item = (link: (home: string) => void, language: 'zh' | 'en' = 'zh') =>
    inWorld(MAC, ({ home, stateDir }) => {
      mkdirSync(path.join(home, 'bin'), { recursive: true })
      link(home)
      return runDoctor({ stateDir, config: config({ language }) }).items.find((i) => i.id === 'commands')!
    })
  const healthy = item((home) => {
    for (const name of ALL_COMMANDS) symlinkSync(path.join(REPO_ROOT, 'bin', 'gemini-bridge'), path.join(home, 'bin', name))
  })
  assert.equal(healthy.status, 'ok', healthy.detail)
  assert.deepEqual(healthy.steps, [])
  // Somebody else's program under the plugin's command name is not reported as our entry point.
  const hijacked = inWorld(MAC, ({ home, stateDir }) => {
    mkdirSync(path.join(home, 'bin'), { recursive: true })
    writeFileSync(path.join(home, 'bin', 'orca-gemini-bridge-mcp'), '#!/bin/sh\n')
    return runDoctor({ stateDir, config: config() }).items.find((i) => i.id === 'mcp_binary')!
  })
  assert.equal(hijacked.status, 'warn', hijacked.detail)
  for (const language of ['zh', 'en'] as const) {
    const none = item(() => {}, language)
    assert.equal(none.status, 'warn')
    assert.match(none.steps.join('\n'), /orca-gemini-bridge-mcp/)
    assert.doesNotMatch(none.steps.join('\n'), /(npx|npm install( -g)?) gemini-bridge(-mcp)?\b/)
  }
})

test('host profile advice names the setup-agent command', () => {
  inWorld(MAC, ({ home, stateDir }) => {
    writeFileSync(path.join(home, '.claude.json'), '{}')
    const item = runDoctor({ stateDir, config: config() }).items.find((i) => i.id === 'host_profiles')!
    assert.match(item.steps.join('\n'), /orca-gemini-bridge setup-agent --agent all/)
  })
})

test('help, unknown commands and read-only previews create no state directory', () => {
  const readOnly = [
    [],
    ['help'],
    ['--help'],
    ['-h'],
    ['no-such-command'],
    ['no-such-command', '--json'],
    ['config'],
    ['config', '--json'],
    ['prune', '--dry-run'],
    ['prune', '--dry-run', '--json'],
    ['doctor', '--redact'],
    ['doctor', '--redact', '--json'],
    ['doctor', '--target', 'web'],
    ['doctor', '--target', 'nope'],
  ]
  for (const args of readOnly) {
    const res = cli(MAC, args)
    assert.equal(existsSync(res.stateDir), false, `${args.join(' ')} created the state directory`)
    rmSync(res.root, { recursive: true, force: true })
  }
  // And without GEMINI_BRIDGE_STATE_DIR, under HOME.
  for (const args of [['--help'], ['prune', '--dry-run'], ['doctor', '--redact']]) {
    const res = cli(MAC, args, { env: { GEMINI_BRIDGE_STATE_DIR: '' } })
    assert.equal(existsSync(path.join(res.home, '.local', 'state')), false, args.join(' '))
    rmSync(res.root, { recursive: true, force: true })
  }
  // Commands that write still do.
  for (const args of [['config', '--set-language', 'en'], ['doctor']]) {
    const res = cli(MAC, args)
    assert.equal(existsSync(res.stateDir), true, args.join(' '))
    rmSync(res.root, { recursive: true, force: true })
  }
})

test('the panel shows a saved check only in the language it was made in', () => {
  const root = temp()
  try {
    const run = (...args: string[]) => {
      const { status, stdout, stderr, stateDir } = cli(MAC, args, { root })
      assert.equal(status, 0, stdout + stderr)
      return { stdout, shown: snapshotToView(buildSnapshot(stateDir)).doctor }
    }
    const chinese = run('doctor').shown!
    assert.ok(chinese.items.length > 0)
    assert.equal(run('config', '--set-language', 'en').shown, null)
    const english = run('doctor', '--json')
    assert.deepEqual(english.shown!.items, JSON.parse(english.stdout).items)
    assert.notDeepEqual(english.shown!.items, chinese.items)
    // The panel needs to know the language; scripts did not ask for it.
    assert.equal('language' in JSON.parse(english.stdout), false)
    assert.equal(run('config', '--set-language', 'zh').shown, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a doctor.json from before 0.3.0 still loads, and the panel asks for a new check', () => {
  const root = temp()
  try {
    const old = {
      checkedAt: 1,
      ok: false,
      items: [{ id: 'gemini_app', label: 'Gemini.app', status: 'fail', detail: 'x', steps: [] }],
      connectedFolders: ['/tmp/connected'],
      activeUserAlias: null,
      geminiInstalled: false,
      geminiRunning: false,
      geminiVersion: null,
      orcaComputerAvailable: true,
      orcaComputerBackground: true,
      egoBrowserPath: null,
    }
    writeFileSync(path.join(root, 'doctor.json'), JSON.stringify(old))
    const snapshot = buildSnapshot(root)
    assert.deepEqual(snapshot.doctor, old)
    // It does not say which language it is in.
    assert.equal(snapshotToView(snapshot).doctor, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
