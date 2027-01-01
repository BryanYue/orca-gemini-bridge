import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveEgoBrowserBin } from '../../src/core/paths.ts'

/**
 * Runs `run` with bridge state in a throwaway directory and the worker timer off,
 * then restores both variables and removes the directory.
 *
 * Any test that activates the worker needs this: activation saves config.json and,
 * with the timer on, prunes task history in whatever state directory it resolves.
 */
export async function withStateSandbox(run: (stateDir: string) => Promise<void>): Promise<void> {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'gb-sandbox-'))
  const overrides = { GEMINI_BRIDGE_STATE_DIR: stateDir, GEMINI_BRIDGE_DISABLE_TIMER: '1' }
  const previous = Object.keys(overrides).map((key) => [key, process.env[key]] as const)
  Object.assign(process.env, overrides)
  try {
    await run(stateDir)
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    // The poller of a task that is done may still be writing down the slot and the event.
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5 })
  }
}

/** Runs `run` with a HOME whose ego-browser is test/support/fake-ego-browser.ts. */
export async function withFakeHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(path.join(os.tmpdir(), 'gb-send-'))
  const previous = process.env.HOME
  process.env.HOME = home
  try {
    const bin = path.join(home, '.local', 'bin', 'ego-browser')
    mkdirSync(path.dirname(bin), { recursive: true })
    const fake = fileURLToPath(new URL('fake-ego-browser.ts', import.meta.url))
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`)
    chmodSync(bin, 0o755)
    assert.equal(resolveEgoBrowserBin(), bin)
    await run(home)
  } finally {
    if (previous === undefined) delete process.env.HOME
    else process.env.HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}
