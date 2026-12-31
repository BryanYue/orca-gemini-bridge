// Stands in for the machine `doctor` inspects: platform, Gemini.app, connected folders, orca computer
// and ego-browser. Installed in-process by test/doctor.test.ts, or ahead of the CLI with --import and
// GB_WORLD. Every child process is answered here, so nothing real is ever run.
import cp from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const APP = '/Applications/Gemini.app'
const HOST_EGO = ['/opt/homebrew/bin/ego-browser', '/usr/local/bin/ego-browser']

export function installWorld(world) {
  Object.defineProperty(process, 'platform', { get: () => world().platform, configurable: true })
  const realExists = fs.existsSync
  fs.existsSync = (target) => {
    const name = String(target)
    if (name === APP || name.startsWith(`${APP}/`)) return world().app
    if (HOST_EGO.includes(name)) return false
    return realExists(target)
  }
  cp.execFileSync = (command) => {
    const name = path.basename(String(command))
    if (name === 'swift') return world().folders.join('\n')
    if (name === 'plutil') return ''
    if (name === 'defaults') return `${world().appVersion ?? '1.159.5'}\n`
    if (name === 'orca' && world().orca) {
      return JSON.stringify({ ok: true, result: { provider: 'fake', supports: { input: { background: true } } } })
    }
    throw new Error(`Command failed: ${command} (doctor-world)`)
  }
  syncBuiltinESMExports()
}

/** Writes what `doctor` reads from HOME: the folder bookmarks, the account alias and ego-browser. */
export function furnishHome(world, home = os.homedir()) {
  const write = (relative, content, mode = 0o600) => {
    const file = path.join(home, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, { mode })
    return file
  }
  const plist = path.join(home, 'Library/Preferences/com.google.GeminiMacOS.plist')
  fs.rmSync(plist, { force: true })
  if (world.folders.length > 0) write('Library/Preferences/com.google.GeminiMacOS.plist', 'fake')
  if (world.alias) {
    const alias = Buffer.from(world.alias)
    // protobuf field 4, length-delimited
    write(
      'Library/Application Support/com.google.GeminiMacOS/account_config',
      Buffer.concat([Buffer.from([0x22, alias.length]), alias]),
    )
  }
  const ego = path.join(home, '.local/bin/ego-browser')
  fs.rmSync(ego, { force: true })
  if (world.ego) write('.local/bin/ego-browser', '#!/bin/sh\nexit 1\n', 0o755)
}

if (process.env.GB_WORLD) {
  const world = JSON.parse(process.env.GB_WORLD)
  installWorld(() => world)
}
