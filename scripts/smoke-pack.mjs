#!/usr/bin/env node
// Packs the real tarball, installs it offline into an empty temp prefix and drives the installed
// bins from outside the repository. CI and local runs share one command: `npm run smoke:pack`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGE_NAME = 'orca-gemini-bridge'
// Listed by hand on purpose: a bin dropped from package.json must fail here, not shrink the check.
// Old name first: the package-named one has to behave exactly like it.
const CLI_BINS = ['gemini-bridge', 'orca-gemini-bridge']
const MCP_BINS = ['gemini-bridge-mcp', 'orca-gemini-bridge-mcp']
const BINS = [...CLI_BINS, ...MCP_BINS]
const MCP_TOOL_NAMES = ['cancel', 'dispatch', 'followup', 'status']
// Stands for the output of a source file that has since been deleted.
const STALE_FILE = path.join('dist', 'core', 'smoke-pack-stale.js')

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

  mkdirSync(path.join(REPO_ROOT, path.dirname(STALE_FILE)), { recursive: true })
  writeFileSync(path.join(REPO_ROOT, STALE_FILE), 'export const stale = true\n')
  run('npm', ['pack', '--pack-destination', dir.pack], { cwd: REPO_ROOT })
  const tarballs = readdirSync(dir.pack).filter((name) => name.endsWith('.tgz'))
  assert.equal(tarballs.length, 1, `expected one tarball, got ${tarballs.join(', ')}`)
  const tarball = path.join(dir.pack, tarballs[0])
  ok(`packed ${tarballs[0]}`)

  run('npm', ['install', '--global', '--offline', tarball])
  const packageDir = path.join(dir.prefix, 'lib', 'node_modules', PACKAGE_NAME)
  assert.ok(lstatSync(packageDir).isDirectory(), 'package must be copied from the tarball, not linked to a checkout')
  const binPath = (name) => path.join(dir.prefix, 'bin', name)
  for (const name of BINS) {
    assert.ok(existsSync(binPath(name)), `bin ${name} is missing or points to a missing file`)
    assert.ok(realpathSync(binPath(name)).startsWith(`${packageDir}${path.sep}`), `bin ${name} resolves outside the package`)
  }
  ok(`installed offline with bins ${BINS.join(', ')}`)

  assert.equal(existsSync(path.join(packageDir, STALE_FILE)), false, 'a stale dist/ file was packed')
  ok('dist/ was rebuilt from empty before packing')

  const { version } = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
  const help = run(binPath(CLI_BINS[0]), ['--help'])
  assert.match(help, /gemini-bridge/)
  for (const name of CLI_BINS) {
    assert.equal(run(binPath(name), ['--help']), help, `${name} --help differs`)
    assert.equal(run(binPath(name), ['--version']), `${version}\n`, `${name} --version differs`)
  }
  ok(`${CLI_BINS.join(' and ')}: identical --help, --version ${version}`)

  // By command name against the install above, then by package spec, where npm has to pick the bin
  // itself: that is the `npx orca-gemini-bridge` a user types with nothing installed.
  assert.equal(run('npx', ['--offline', PACKAGE_NAME, '--version']), `${version}\n`)
  assert.equal(run('npx', ['--offline', '--yes', `file:${tarball}`, '--version']), `${version}\n`)
  ok(`npx --offline ${PACKAGE_NAME} --version, also by package spec`)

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
  const [output, ...others] = MCP_BINS.map((name) =>
    run(binPath(name), [], {
      input: requests.map((request) => `${JSON.stringify(request)}\n`).join(''),
      timeout: 30_000,
    }),
  )
  for (const other of others) assert.equal(other, output, 'the MCP bins answer differently')
  const responses = new Map(
    output.split('\n').filter(Boolean).map((line) => JSON.parse(line)).map((message) => [message.id, message]),
  )
  assert.equal(responses.get(1)?.result?.serverInfo?.name, 'gemini-bridge', `bad initialize response: ${output}`)
  assert.equal(responses.get(1).result.serverInfo.version, version)
  assert.deepEqual(responses.get(2)?.result?.tools?.map((tool) => tool.name).sort(), MCP_TOOL_NAMES)
  ok(`${MCP_BINS.join(' and ')}: identical handshake ${version}, tools ${MCP_TOOL_NAMES.join(', ')}`)

  // The way Orca starts it: the command of the installed manifest, looked up on PATH, with somebody
  // else's program sitting in front under the old name.
  const { command, args } = JSON.parse(readFileSync(path.join(packageDir, 'orca-plugin.json'), 'utf8')).contributes.mcpServers[0]
  const decoyDir = path.join(root, 'decoy')
  const decoyRan = path.join(root, 'decoy-ran')
  mkdirSync(decoyDir)
  writeFileSync(path.join(decoyDir, 'gemini-bridge-mcp'), `#!/bin/sh\ntouch '${decoyRan}'\n`, { mode: 0o755 })
  const viaManifest = spawnSync(command, args, {
    cwd: dir.work,
    env: { ...env, PATH: [decoyDir, path.join(dir.prefix, 'bin'), env.PATH].join(path.delimiter) },
    input: requests.map((request) => `${JSON.stringify(request)}\n`).join(''),
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(existsSync(decoyRan), false, `the manifest command "${command}" ran somebody else's program`)
  assert.equal(viaManifest.stdout, output, `the manifest command "${command}" answers differently: ${viaManifest.error ?? viaManifest.stderr}`)
  ok(`manifest command ${command}, found on PATH behind a foreign gemini-bridge-mcp: same handshake and tools`)

  const codexConfig = path.join(dir.home, '.codex', 'config.toml')
  mkdirSync(path.dirname(codexConfig))
  writeFileSync(codexConfig, 'model = "x"\n')
  const viaNpx = spawnSync('npx', ['--offline', '--yes', `file:${tarball}`, 'setup-agent', '--agent', 'codex'], {
    cwd: dir.work,
    env,
    encoding: 'utf8',
    timeout: 120_000,
  })
  assert.equal(viaNpx.status, 1, `setup-agent through npx must be refused: ${viaNpx.stdout}`)
  assert.match(viaNpx.stderr, /_npx[\s\S]*npm install -g orca-gemini-bridge/)
  assert.equal(readFileSync(codexConfig, 'utf8'), 'model = "x"\n')
  run(binPath(CLI_BINS[1]), ['setup-agent', '--agent', 'codex'])
  const registered = readFileSync(codexConfig, 'utf8')
  assert.ok(registered.includes(`args = ["${path.join(packageDir, 'bin', 'gemini-bridge-mcp')}"]`), registered)
  assert.ok(existsSync(path.join(dir.home, '.agents', 'skills', 'gemini-bridge', 'SKILL.md')))
  run(binPath(CLI_BINS[1]), ['setup-agent', '--agent', 'codex', '--uninstall'])
  assert.equal(readFileSync(codexConfig, 'utf8'), 'model = "x"\n')
  ok('setup-agent registers the installed package, is refused through npx, and its uninstall restores the config')

  const installed = listTree(dir.prefix).filter((entry) => !entry.isDirectory)
  assert.ok(installed.length > 0, 'nothing found in the prefix before uninstall')
  run('npm', ['uninstall', '--global', PACKAGE_NAME])
  const leftover = listTree(dir.prefix).filter((entry) => !entry.isDirectory || entry.name.includes('gemini-bridge'))
  assert.deepEqual(leftover.map((entry) => entry.name), [], 'uninstall left files in the prefix')
  ok(`uninstall removed all ${installed.length} files, ${BINS.join(', ')} among them`)
  console.log('[smoke:pack] PASS')
} finally {
  rmSync(path.join(REPO_ROOT, STALE_FILE), { force: true })
  rmSync(root, { recursive: true, force: true })
}
