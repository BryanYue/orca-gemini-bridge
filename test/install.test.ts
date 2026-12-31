import assert from 'node:assert/strict'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// scripts/install.mjs writes into ~/.local/bin and rebuilds dist/, so each case runs a throwaway copy
// of the checkout with a throwaway HOME.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BINS = {
  'gemini-bridge': 'gemini-bridge',
  'gemini-bridge-mcp': 'gemini-bridge-mcp',
  'orca-gemini-bridge': 'gemini-bridge',
  'orca-gemini-bridge-mcp': 'gemini-bridge-mcp',
}
const skip = process.platform === 'win32' ? 'install.mjs creates POSIX symlinks' : false

function withCheckout(options: { compiler: boolean }, run: (ctx: Checkout) => void): void {
  const sandbox = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gb-install-')))
  const root = path.join(sandbox, 'repo')
  const home = path.join(sandbox, 'home')
  try {
    mkdirSync(home, { recursive: true })
    for (const entry of ['bin', 'scripts', 'src', 'package.json', 'tsconfig.build.json']) {
      cpSync(path.join(REPO_ROOT, entry), path.join(root, entry), { recursive: true })
    }
    if (options.compiler) symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'))
    const env = { PATH: process.env.PATH, HOME: home }
    const seen = spawnSync(process.execPath, ['-p', 'require("node:os").homedir()'], { env, encoding: 'utf8' })
    assert.equal(seen.stdout.trim(), home, 'the script must see the throwaway HOME')
    run({
      root,
      localBin: path.join(home, '.local', 'bin'),
      install: () =>
        spawnSync(process.execPath, [path.join(root, 'scripts', 'install.mjs')], {
          env,
          encoding: 'utf8',
          timeout: 60_000,
        }),
    })
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

interface Checkout {
  root: string
  localBin: string
  install: () => SpawnSyncReturns<string>
}

function plantStaleDist(root: string): { entry: string; leftover: string } {
  const entry = path.join(root, 'dist', 'cli', 'gemini-bridge.js')
  const leftover = path.join(root, 'dist', 'core', 'removed-source.js')
  for (const file of [entry, leftover]) {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '// stale build\n')
  }
  return { entry, leftover }
}

function assertLinked({ root, localBin }: Checkout): void {
  for (const [name, entry] of Object.entries(BINS)) {
    assert.equal(readlinkSync(path.join(localBin, name)), path.join(root, 'bin', entry), name)
  }
}

test('install.mjs builds a missing dist and links the four names', { skip }, () => {
  withCheckout({ compiler: true }, (ctx) => {
    const result = ctx.install()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(existsSync(path.join(ctx.root, 'dist', 'cli', 'gemini-bridge.js')))
    assertLinked(ctx)
  })
})

test('install.mjs rebuilds a stale dist, and a second run leaves the links alone', { skip }, () => {
  withCheckout({ compiler: true }, (ctx) => {
    const stale = plantStaleDist(ctx.root)
    const first = ctx.install()
    assert.equal(first.status, 0, first.stderr)
    assert.doesNotMatch(readFileSync(stale.entry, 'utf8'), /stale build/)
    assert.equal(existsSync(stale.leftover), false, 'output of a removed source must not survive')
    assertLinked(ctx)

    const second = ctx.install()
    assert.equal(second.status, 0, second.stderr)
    assert.equal(second.stdout.match(/已就绪/g)?.length, Object.keys(BINS).length, second.stdout)
    assertLinked(ctx)
  })
})

test('install.mjs refuses to overwrite a regular file under any of the four names', { skip }, () => {
  for (const name of Object.keys(BINS)) {
    withCheckout({ compiler: false }, (ctx) => {
      plantStaleDist(ctx.root)
      const theirs = path.join(ctx.localBin, name)
      mkdirSync(ctx.localBin, { recursive: true })
      writeFileSync(theirs, 'someone else\n')
      const result = ctx.install()
      assert.notEqual(result.status, 0, name)
      assert.match(result.stderr, /拒绝覆盖非软链接文件/)
      assert.equal(readFileSync(theirs, 'utf8'), 'someone else\n')
    })
  }
})

test('install.mjs without a compiler keeps dist and says it was not rebuilt', { skip }, () => {
  withCheckout({ compiler: false }, (ctx) => {
    const stale = plantStaleDist(ctx.root)
    const result = ctx.install()
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /没有重编/)
    assert.equal(readFileSync(stale.entry, 'utf8'), '// stale build\n')
    assert.equal(existsSync(stale.leftover), true)
    assertLinked(ctx)
  })
})
