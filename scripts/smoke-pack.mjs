#!/usr/bin/env node
// Packs the real tarball, installs it offline into an empty temp prefix and drives the installed
// bins from outside the repository. CI and local runs share one command: `npm run smoke:pack`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGE_NAME = 'orca-gemini-bridge'
// Listed by hand on purpose: a bin dropped from package.json must fail here, not shrink the check.
const BINS = ['gemini-bridge', 'gemini-bridge-mcp']
const MCP_TOOL_NAMES = ['cancel', 'dispatch', 'followup', 'status']

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ogb-smoke-')))
const dir = Object.fromEntries(
  ['home', 'state', 'tmp', 'cache', 'prefix', 'pack', 'work'].map((name) => [name, path.join(root, name)]),
)

// Built from scratch so nothing from the caller's GEMINI_BRIDGE_*, ORCA_* or npm settings leaks in.
// The running Node goes first on PATH because the installed bins resolve `node` through their shebang.
const env = {
  PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
  HOME: dir.home,
  USERPROFILE: dir.home,
  TMPDIR: dir.tmp,
  GEMINI_BRIDGE_STATE_DIR: dir.state,
  npm_config_cache: dir.cache,
  npm_config_prefix: dir.prefix,
  npm_config_audit: 'false',
  npm_config_fund: 'false',
  npm_config_update_notifier: 'false',
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: dir.work, env, encoding: 'utf8', timeout: 120_000, ...options })
  if (result.status !== 0) {
    const reason = result.error?.message ?? result.signal ?? `exit ${result.status}`
    throw new Error(`${path.basename(command)} ${args.join(' ')} failed: ${reason}\n${result.stdout}\n${result.stderr}`)
  }
  return result.stdout
}

function listTree(base, relative = '') {
  return readdirSync(path.join(base, relative), { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(relative, entry.name)
    return entry.isDirectory() ? [{ name, isDirectory: true }, ...listTree(base, name)] : [{ name, isDirectory: false }]
  })
}

const ok = (message) => console.log(`[smoke:pack] ok: ${message}`)

try {
  for (const target of Object.values(dir)) mkdirSync(target)
  assert.ok(!dir.work.startsWith(`${REPO_ROOT}${path.sep}`), 'temp work dir must be outside the repository')
  console.log(`[smoke:pack] node ${process.version}, cwd ${dir.work}`)

  run('npm', ['pack', '--pack-destination', dir.pack], { cwd: REPO_ROOT })
  const tarballs = readdirSync(dir.pack).filter((name) => name.endsWith('.tgz'))
  assert.equal(tarballs.length, 1, `expected one tarball, got ${tarballs.join(', ')}`)
  ok(`packed ${tarballs[0]}`)

  run('npm', ['install', '--global', '--offline', path.join(dir.pack, tarballs[0])])
  const packageDir = path.join(dir.prefix, 'lib', 'node_modules', PACKAGE_NAME)
  assert.ok(lstatSync(packageDir).isDirectory(), 'package must be copied from the tarball, not linked to a checkout')
  const binPath = (name) => path.join(dir.prefix, 'bin', name)
  for (const name of BINS) {
    assert.ok(existsSync(binPath(name)), `bin ${name} is missing or points to a missing file`)
    assert.ok(realpathSync(binPath(name)).startsWith(`${packageDir}${path.sep}`), `bin ${name} resolves outside the package`)
  }
  ok(`installed offline with bins ${BINS.join(', ')}`)

  assert.match(run(binPath('gemini-bridge'), ['--help']), /gemini-bridge/)
  ok('gemini-bridge --help exited 0')

  // Only the handshake and the tool listing: a tools/call would dispatch real work.
  const requests = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke-pack', version: '0' } },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]
  const output = run(binPath('gemini-bridge-mcp'), [], {
    input: requests.map((request) => `${JSON.stringify(request)}\n`).join(''),
    timeout: 30_000,
  })
  const responses = new Map(
    output.split('\n').filter(Boolean).map((line) => JSON.parse(line)).map((message) => [message.id, message]),
  )
  const { version } = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
  assert.equal(responses.get(1)?.result?.serverInfo?.name, 'gemini-bridge', `bad initialize response: ${output}`)
  assert.deepEqual(responses.get(2)?.result?.tools?.map((tool) => tool.name).sort(), MCP_TOOL_NAMES)
  ok(`gemini-bridge-mcp ${version} answered initialize and listed ${MCP_TOOL_NAMES.join(', ')}`)

  const installed = listTree(dir.prefix).filter((entry) => !entry.isDirectory)
  assert.ok(installed.length > 0, 'nothing found in the prefix before uninstall')
  run('npm', ['uninstall', '--global', PACKAGE_NAME])
  const leftover = listTree(dir.prefix).filter((entry) => !entry.isDirectory || entry.name.includes('gemini-bridge'))
  assert.deepEqual(leftover.map((entry) => entry.name), [], 'uninstall left files in the prefix')
  ok(`uninstall removed all ${installed.length} files`)
  console.log('[smoke:pack] PASS')
} finally {
  rmSync(root, { recursive: true, force: true })
}
