import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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
    rmSync(stateDir, { recursive: true, force: true })
  }
}
