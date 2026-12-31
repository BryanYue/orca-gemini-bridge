// Where the four command names on PATH really point. Reads links, package.json and shim text only:
// whatever is found is never run, it may be somebody else's program.
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const COMMAND_NAMES = [
  'orca-gemini-bridge',
  'orca-gemini-bridge-mcp',
  'gemini-bridge',
  'gemini-bridge-mcp',
] as const
export type CommandName = (typeof COMMAND_NAMES)[number]

/** The plugin manifest starts the MCP server by this name; test/package.test.ts holds the two together. */
export const PLUGIN_MCP_COMMAND: CommandName = 'orca-gemini-bridge-mcp'

const OUR_PACKAGE = 'orca-gemini-bridge'
/** Puts all four commands on PATH. */
export const INSTALL_COMMAND = `npm install -g ${OUR_PACKAGE}`
const MAX_SHIM_BYTES = 64 * 1024

export type CommandState =
  /** This project, same copy or same version as the one running. */
  | 'ok'
  /** This project, but a different version or one copy among several. */
  | 'other_copy'
  /** Another npm package's command. */
  | 'foreign'
  /** A file that no package claims. */
  | 'unknown'
  | 'missing'

export interface CommandInfo {
  name: CommandName
  state: CommandState
  /** First entry on PATH that would run. */
  path: string | null
  target: string | null
  packageName: string | null
  version: string | null
  /** Dangling links ahead of it: a shell skips them, but they are leftovers of an old install. */
  brokenLinks: string[]
}

export interface RunningPackage {
  root: string
  version: string | null
}

/** package.json sits two levels above both src/core and dist/core. */
export function runningPackage(): RunningPackage {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  return { root, version: readManifest(root)?.version ?? null }
}

interface Manifest {
  name: string | null
  version: string | null
  bins: string[]
}

function readManifest(dir: string): Manifest | null {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
    const name = typeof raw?.name === 'string' ? raw.name : null
    const bins =
      typeof raw?.bin === 'string' && name
        ? [name.replace(/^@[^/]+\//, '')]
        : Object.keys(raw?.bin ?? {})
    return { name, version: typeof raw?.version === 'string' ? raw.version : null, bins }
  } catch {
    return null
  }
}

const claims = (manifest: Manifest | null, command: string) =>
  manifest !== null && (manifest.name === OUR_PACKAGE || manifest.bins.includes(command))

function realOrSelf(file: string): string {
  try {
    return realpathSync(file)
  } catch {
    return file
  }
}

/** The package a command file belongs to: the one it sits in, or the one its shim text names. */
function owningPackage(command: string, file: string): { root: string; manifest: Manifest } | null {
  const inNodeModules = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(file)
  const roots = inNodeModules ? [inNodeModules[1]] : []
  let dir = path.dirname(file)
  for (let level = 0; !inNodeModules && level < 3; level++) {
    roots.push(dir)
    dir = path.dirname(dir)
  }
  // npm on Windows, pnpm and others write a text shim next to the install instead of a link.
  try {
    if (statSync(file).size <= MAX_SHIM_BYTES) {
      const named = /node_modules[\\/]+((?:@[^\\/"'%$]+[\\/]+)?[^\\/"'%$]+)[\\/]/.exec(readFileSync(file, 'utf8'))
      if (named) roots.push(path.join(path.dirname(file), 'node_modules', named[1]))
    }
  } catch {
    // unreadable file: no shim to follow
  }
  for (const root of roots) {
    const manifest = readManifest(root)
    if (claims(manifest, command)) return { root: realOrSelf(root), manifest: manifest! }
  }
  return null
}

function findOnPath(
  command: string,
  dirs: readonly string[],
  platform: NodeJS.Platform,
): { found: string | null; brokenLinks: string[] } {
  const extensions = platform === 'win32' ? ['.exe', '.cmd', '.bat', '.ps1', ''] : ['']
  const brokenLinks: string[] = []
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = path.join(dir, `${command}${extension}`)
      try {
        const entry = lstatSync(candidate)
        try {
          if (statSync(candidate).isDirectory()) continue
          return { found: candidate, brokenLinks }
        } catch {
          if (entry.isSymbolicLink()) brokenLinks.push(candidate)
        }
      } catch {
        // not in this directory
      }
    }
  }
  return { found: null, brokenLinks }
}

export function inspectCommands(options?: {
  pathEnv?: string
  platform?: NodeJS.Platform
  runningRoot?: string
  runningVersion?: string | null
}): CommandInfo[] {
  const platform = options?.platform ?? process.platform
  const running = options?.runningRoot
    ? { root: options.runningRoot, version: options.runningVersion ?? null }
    : runningPackage()
  const runningRoot = realOrSelf(path.resolve(running.root))
  const dirs = (options?.pathEnv ?? process.env.PATH ?? '')
    .split(path.delimiter)
    .map((dir) => dir.trim())
    // npx, npm exec and npm run put these in front for their own child only.
    .filter((dir) => dir && !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir))

  const roots = new Map<CommandName, string>()
  const commands = COMMAND_NAMES.map((name): CommandInfo => {
    const { found, brokenLinks } = findOnPath(name, dirs, platform)
    const info: CommandInfo = {
      name,
      state: 'missing',
      path: found,
      target: null,
      packageName: null,
      version: null,
      brokenLinks,
    }
    if (!found) return info
    info.target = realOrSelf(found)
    const owner = owningPackage(name, info.target)
    if (!owner?.manifest.name) return { ...info, state: 'unknown' }
    info.packageName = owner.manifest.name
    info.version = owner.manifest.version
    if (owner.manifest.name !== OUR_PACKAGE) return { ...info, state: 'foreign' }
    roots.set(name, owner.root)
    return { ...info, state: 'ok' }
  })

  const split = new Set(roots.values()).size > 1
  for (const command of commands) {
    const root = roots.get(command.name)
    // The Orca plugin runs its own copy, so "not the running copy" alone says nothing.
    if (root && root !== runningRoot && (split || command.version !== running.version)) {
      command.state = 'other_copy'
    }
  }
  return commands
}
