import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { SERVER_INFO } from '../src/cli/mcp-server.ts'
import { PLUGIN_MCP_COMMAND } from '../src/core/command-check.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readJson = (file: string) => JSON.parse(readFileSync(path.join(REPO_ROOT, file), 'utf8'))

// Loaded ahead of the CLI: any child process, or any file access below HOME, ends the run.
const PROBE = `
import cp from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const stop = (what) => {
  process.stderr.write('probe: ' + what + '\\n')
  process.exit(97)
}
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  cp[name] = () => stop(name)
}
for (const name of ['existsSync', 'statSync', 'lstatSync', 'openSync', 'readFileSync', 'readdirSync', 'mkdirSync', 'writeFileSync']) {
  const real = fs[name]
  fs[name] = (target, ...rest) =>
    String(target).startsWith(process.env.HOME) ? stop(name + ' ' + target) : real(target, ...rest)
}
syncBuiltinESMExports()
`

/** Runs the CLI from source, so a stale dist/ cannot answer for it. */
function cliWithProbe(args: string[]) {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), 'gb-version-'))
  const home = path.join(sandbox, 'home')
  const probe = path.join(sandbox, 'probe.mjs')
  writeFileSync(probe, PROBE)
  try {
    const result = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(probe).href, path.join(REPO_ROOT, 'src', 'cli', 'gemini-bridge.ts'), ...args],
      { env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 20_000 },
    )
    return { ...result, leftInSandbox: readdirSync(sandbox) }
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

test('package.json offers the package-named bins beside the old names, on the same entry files', () => {
  const { name, bin } = readJson('package.json')
  assert.equal(name, 'orca-gemini-bridge')
  assert.deepEqual(bin, {
    'gemini-bridge': './bin/gemini-bridge',
    'gemini-bridge-mcp': './bin/gemini-bridge-mcp',
    'orca-gemini-bridge': './bin/gemini-bridge',
    'orca-gemini-bridge-mcp': './bin/gemini-bridge-mcp',
  })
})

test('the plugin manifest and doctor name one MCP command, and package.json ships it', () => {
  const [server, ...others] = readJson('orca-plugin.json').contributes.mcpServers
  assert.deepEqual(others, [])
  // The unprefixed name belongs to somebody else's npm package.
  assert.deepEqual(server, { name: 'gemini-bridge', command: 'orca-gemini-bridge-mcp', args: [] })
  assert.equal(PLUGIN_MCP_COMMAND, server.command)
  assert.equal(readJson('package.json').bin[server.command], './bin/gemini-bridge-mcp')
})

test('--version and -v print the package version without state, config or child processes', () => {
  const { version } = readJson('package.json')
  for (const flag of ['--version', '-v']) {
    const result = cliWithProbe([flag])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, `${version}\n`)
    assert.deepEqual(result.leftInSandbox, ['probe.mjs'])
  }
})

test('package.json, lockfile, plugin manifest, MCP server and --version carry one version', () => {
  const { version } = readJson('package.json')
  const lock = readJson('package-lock.json')
  assert.deepEqual(
    {
      lockfile: lock.version,
      lockfileRoot: lock.packages[''].version,
      manifest: readJson('orca-plugin.json').version,
      mcpServer: SERVER_INFO.version,
      cli: cliWithProbe(['--version']).stdout.trim(),
    },
    { lockfile: version, lockfileRoot: version, manifest: version, mcpServer: version, cli: version },
  )
})
