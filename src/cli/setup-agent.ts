// `gemini-bridge setup-agent`: registers the MCP server and the Skill with Claude Code, Codex and
// Antigravity. Every target is planned and checked before the first write; a failed write puts all of
// them back. `claude mcp add` and `codex mcp add` are not used: the first reformats the whole file and
// refuses an existing entry, the second has no timeouts and drops the sub-tables of ours.
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  type Bilingual,
  type ConfigFormat,
  ConfigRefusal,
  editChecked,
  JSON_CONFIG,
  type McpEntry,
  SERVER_NAME,
  TOML_CONFIG,
} from '../core/agent-config.ts'
import { atomicWriteFile, loadConfig } from '../core/config.ts'
import type { BridgeLanguage } from '../core/i18n.ts'

const PACKAGE_NAME = 'orca-gemini-bridge'
const AGENTS = ['antigravity', 'codex', 'claude'] as const
type Agent = (typeof AGENTS)[number]
const LABELS: Record<Agent, string> = { antigravity: 'Antigravity', codex: 'Codex', claude: 'Claude Code' }

export interface SetupAgentContext {
  env: NodeJS.ProcessEnv
  home: string
  /** The directory that holds this package's bin/ and skills/. */
  packageRoot: string
  language: BridgeLanguage
  stdout: (text: string) => void
  stderr: (text: string) => void
}

interface FileChange {
  agent: Agent
  kind: 'config' | 'skill'
  /** The path the user knows. */
  file: string
  /** Where it leads once symlinks are followed. */
  real: string
  /** null: the file does not exist. */
  before: Buffer | null
  /** null: there is no file afterwards. */
  after: Buffer | null
  mode: number
  change: 'create' | 'update' | 'remove' | 'none'
  backup: string | null
}

interface Refused {
  agent: Agent
  file: string
  reason: Bilingual
  snippet: string
}

interface Plan {
  changes: FileChange[]
  refused: Refused[]
  /** Tools without a config file, under --agent all. */
  skipped: Agent[]
  keptSkills: string[]
  notes: Bilingual[]
}

class WriteFailure extends Error {
  readonly file: string
  readonly reason: Bilingual
  readonly notRestored: FileChange[]

  constructor(file: string, cause: unknown, notRestored: FileChange[]) {
    const message = cause instanceof Error ? cause.message : String(cause)
    super(message)
    this.name = 'WriteFailure'
    this.file = file
    this.reason = cause instanceof ConfigRefusal ? cause.reason : { zh: message, en: message }
    this.notRestored = notRestored
  }
}

// ---------------------------------------------------------------- files

const isSame = (a: Buffer | null, b: Buffer | null) => (a && b ? a.equals(b) : a === b)
const readIfPresent = (file: string) => (existsSync(file) ? readFileSync(file) : null)
const isInside = (child: string, parent: string) => {
  const relative = path.relative(parent, child)
  return relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative)
}

/** Where writing to `file` lands: symlinks followed, the part that does not exist yet kept as is. */
function resolveTarget(file: string): string {
  try {
    return realpathSync.native(file)
  } catch {
    if (lstatSync(file, { throwIfNoEntry: false })) {
      throw new ConfigRefusal('软链接指向的位置不存在或打不开', 'the symlink leads nowhere or cannot be followed')
    }
    return path.join(resolveTarget(path.dirname(file)), path.basename(file))
  }
}

/** Orca keeps its own Claude and Codex profiles in its data directory, and its terminals point CODEX_HOME there. */
function isOrcaInternal(target: string, { env, home }: SetupAgentContext): boolean {
  const roots = [
    env.ORCA_USER_DATA_PATH,
    path.join(home, 'Library', 'Application Support', 'orca'),
    path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca'),
    path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orca'),
  ].filter((root): root is string => Boolean(root))
  return roots.some((root) => isInside(target, root) || (existsSync(root) && isInside(target, realpathSync.native(root))))
}

function readTarget(file: string, context: SetupAgentContext): { real: string; before: Buffer | null; mode: number | null } {
  const real = resolveTarget(file)
  if (isOrcaInternal(real, context)) {
    throw new ConfigRefusal('实际文件在 Orca 内部目录里，不改', "the file is inside Orca's own data directory")
  }
  const stat = statSync(real, { throwIfNoEntry: false })
  if (!stat) return { real, before: null, mode: null }
  if (!stat.isFile()) throw new ConfigRefusal('不是普通文件', 'not a regular file')
  return { real, before: readFileSync(real), mode: stat.mode & 0o7777 }
}

function assertWritable({ real, before }: FileChange): void {
  if (before) accessSync(real, constants.W_OK)
  let dir = path.dirname(real)
  while (!existsSync(dir)) dir = path.dirname(dir)
  accessSync(dir, constants.W_OK | constants.X_OK)
}

// ---------------------------------------------------------------- planning

function decode(content: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content)
  } catch {
    throw new ConfigRefusal('不是 UTF-8 文本', 'not UTF-8 text')
  }
}

function planConfig(agent: Agent, file: string, format: ConfigFormat, entry: McpEntry | null, context: SetupAgentContext): FileChange {
  const { real, before, mode } = readTarget(file, context)
  const text = before ? decode(before) : ''
  const edited = editChecked(format, text, entry)
  return {
    agent,
    kind: 'config',
    file,
    real,
    before,
    after: before || entry ? Buffer.from(edited) : null,
    mode: mode ?? 0o600,
    change: edited === text ? 'none' : !entry ? 'remove' : before ? 'update' : 'create',
    backup: null,
  }
}

function planSkill(agent: Agent, source: string, dir: string, uninstall: boolean, context: SetupAgentContext): FileChange[] {
  const names = (readdirSync(source, { recursive: true }) as string[]).filter((name) => statSync(path.join(source, name)).isFile())
  return names.map((name) => {
    const file = path.join(dir, name)
    const { real, before, mode } = readTarget(file, context)
    const after = uninstall ? null : readFileSync(path.join(source, name))
    return {
      agent,
      kind: 'skill',
      file,
      real,
      before,
      after,
      mode: mode ?? 0o644,
      change: isSame(before, after) ? 'none' : uninstall ? 'remove' : before ? 'update' : 'create',
      backup: null,
    }
  })
}

/** A Skill folder is deleted only when it is a plain, unmodified copy that one tool reads. */
function isOwnSkillCopy(skill: string, source: string, shared: string): boolean {
  if ([resolveTarget(shared), resolveTarget(source)].includes(resolveTarget(skill)) || lstatSync(skill).isSymbolicLink()) return false
  return (readdirSync(source, { recursive: true }) as string[])
    .filter((name) => statSync(path.join(source, name)).isFile() && existsSync(path.join(skill, name)))
    .every((name) => isSame(readFileSync(path.join(skill, name)), readFileSync(path.join(source, name))))
}

function makePlan(agents: readonly Agent[], entry: McpEntry, options: { all: boolean; uninstall: boolean }, context: SetupAgentContext): Plan {
  const { env, home, packageRoot } = context
  const skillSource = path.join(packageRoot, 'skills', SERVER_NAME)
  const sharedSkill = path.join(home, '.agents', 'skills', SERVER_NAME)
  const plan: Plan = { changes: [], refused: [], skipped: [], keptSkills: [], notes: [] }

  /** Where a tool's own variable moves its config, unless that is one of Orca's profiles. */
  const movedDir = (variable: string, fallback: string): string | null => {
    const value = env[variable]
    if (!value) return null
    const dir = path.resolve(value)
    if (!isOrcaInternal(dir, context)) return dir
    plan.notes.push({
      zh: `${variable} 指向 Orca 内部目录，不改那里；处理的是 ${fallback}`,
      en: `${variable} points into Orca's own data directory, which is left alone; using ${fallback}`,
    })
    return null
  }
  const locate = (agent: Agent): { configs: string[]; format: ConfigFormat; skill: string } => {
    if (agent === 'antigravity') {
      return { configs: [path.join(home, '.gemini', 'config', 'mcp_config.json')], format: JSON_CONFIG, skill: sharedSkill }
    }
    if (agent === 'codex') {
      const config = path.join(home, '.codex', 'config.toml')
      const moved = movedDir('CODEX_HOME', config)
      return { configs: [moved ? path.join(moved, 'config.toml') : config], format: TOML_CONFIG, skill: sharedSkill }
    }
    const config = path.join(home, '.claude.json')
    const moved = movedDir('CLAUDE_CONFIG_DIR', config)
    // Read when some other shell sets CLAUDE_CONFIG_DIR to ~/.claude.
    const second = path.join(home, '.claude', '.claude.json')
    return {
      configs: moved ? [path.join(moved, '.claude.json')] : existsSync(second) ? [config, second] : [config],
      format: JSON_CONFIG,
      skill: path.join(moved ?? path.join(home, '.claude'), 'skills', SERVER_NAME),
    }
  }
  const add = (agent: Agent, file: string, snippet: string, make: () => FileChange[]) => {
    try {
      for (const change of make()) {
        // Two paths can lead to one file.
        if (plan.changes.some((other) => other.real === change.real)) continue
        if (change.change !== 'none') assertWritable(change)
        plan.changes.push(change)
      }
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException
      if (!(err instanceof ConfigRefusal) && !code) throw err
      const reason = err instanceof ConfigRefusal ? err.reason : { zh: `没有读写权限或打不开（${code}）`, en: `cannot be read or written (${code})` }
      plan.refused.push({ agent, file, reason, snippet })
    }
  }

  for (const agent of agents) {
    const { configs, format, skill } = locate(agent)
    const files = options.all ? configs.filter((file) => lstatSync(file, { throwIfNoEntry: false })) : configs
    if (files.length === 0) {
      plan.skipped.push(agent)
      continue
    }
    for (const file of files) {
      add(agent, file, format.snippet(entry), () => [planConfig(agent, file, format, options.uninstall ? null : entry, context)])
    }
    add(agent, skill, path.join(skillSource, 'SKILL.md'), () => {
      if (options.uninstall) {
        if (!existsSync(skill)) return []
        if (!isOwnSkillCopy(skill, skillSource, sharedSkill)) {
          if (!plan.keptSkills.includes(skill)) plan.keptSkills.push(skill)
          return []
        }
      }
      return planSkill(agent, skillSource, skill, options.uninstall, context)
    })
  }
  for (const skill of plan.keptSkills) {
    plan.notes.push(
      skill === sharedSkill
        ? {
            zh: `共享 Skill 还在 ${skill}：Codex、Antigravity 等多个工具都从这里读，删掉会影响其他工具。都不用了再手动删。`,
            en: `The shared Skill is still in ${skill}: Codex, Antigravity and others read it there, so deleting it would affect them. Delete it by hand once nothing uses it.`,
          }
        : {
            zh: `Skill 还在 ${skill}：它是软链接、和其他工具共用，或者内容和随包的不同（改过，或来自别的版本）。不需要了再手动删。`,
            en: `The Skill is still in ${skill}: it is a link, is shared with other tools, or differs from the packaged copy (edited, or from another version). Delete it by hand if you no longer need it.`,
          },
    )
  }
  return plan
}

// ---------------------------------------------------------------- writing

/** One private copy of what a file held before our first change. Later runs keep it. */
function backUp({ file, before }: FileChange, stamp: string, created: string[]): string {
  const dir = path.dirname(file)
  const prefix = `${path.basename(file)}.gemini-bridge-backup-`
  const existing = readdirSync(dir).find((name) => name.startsWith(prefix))
  if (existing) return path.join(dir, existing)
  const backup = path.join(dir, prefix + stamp)
  created.push(backup)
  writeFileSync(backup, before ?? '', { flag: 'wx', mode: 0o600 })
  return backup
}

function writeVerified(real: string, content: Buffer, mode: number): void {
  atomicWriteFile(real, content, mode)
  if (!isSame(readIfPresent(real), content)) {
    throw new ConfigRefusal('写完重新读，内容和要写的不一致', 'the file read back differently from what was written')
  }
}

function restore({ real, before, mode }: FileChange): boolean {
  try {
    if (!before) rmSync(real, { force: true })
    else if (!isSame(readIfPresent(real), before)) writeVerified(real, before, mode)
    return true
  } catch {
    return false
  }
}

function removeIfEmpty(dir: string): void {
  try {
    rmdirSync(dir)
  } catch {
    // Something in it is not ours.
  }
}

/** Writes every change or none: whatever goes wrong, files, folders and backups end up as they were. */
function applyChanges(changes: FileChange[]): void {
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '')
  const backups: string[] = []
  const written: FileChange[] = []
  const madeDirs: Array<{ top: string; leaf: string }> = []
  let current = ''
  try {
    for (const change of changes) {
      current = change.file
      if (change.before && change.after) change.backup = backUp(change, stamp, backups)
    }
    for (const change of changes) {
      current = change.file
      // A running Claude Code keeps rewriting ~/.claude.json.
      if (!isSame(readIfPresent(change.real), change.before)) {
        throw new ConfigRefusal('文件刚被别的程序改过，请重跑一次', 'another program just changed the file, run this again')
      }
      written.push(change)
      if (!change.after) {
        rmSync(change.real)
        continue
      }
      const leaf = path.dirname(change.real)
      const top = mkdirSync(leaf, { recursive: true })
      if (top) madeDirs.push({ top, leaf })
      writeVerified(change.real, change.after, change.mode)
    }
  } catch (err) {
    const notRestored = written.reverse().filter((change) => !restore(change))
    for (const { top, leaf } of madeDirs.reverse()) {
      for (let dir = leaf; isInside(dir, top); dir = path.dirname(dir)) removeIfEmpty(dir)
    }
    const needed = new Set(notRestored.map((change) => change.backup))
    for (const backup of backups) if (!needed.has(backup)) rmSync(backup, { force: true })
    throw new WriteFailure(current, err, notRestored)
  }
  for (const change of changes) if (!change.after) removeIfEmpty(path.dirname(change.real))
}

// ---------------------------------------------------------------- command

const indent = (text: string) => text.replace(/^/gm, '    ')

export function runSetupAgent(argv: string[], overrides: Partial<SetupAgentContext> = {}): number {
  const context: SetupAgentContext = {
    env: process.env,
    home: os.homedir(),
    // Two levels above both src/cli and dist/cli.
    packageRoot: path.resolve(fileURLToPath(new URL('../../', import.meta.url))),
    language: overrides.language ?? loadConfig().language,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    ...overrides,
  }
  const { home, packageRoot } = context
  const t = (zh: string, en: string) => (context.language === 'en' ? en : zh)
  const tr = ({ zh, en }: Bilingual) => t(zh, en)
  const json = argv.includes('--json')
  const usage = t(
    '用法: orca-gemini-bridge setup-agent --agent <claude|codex|antigravity|all> [--dry-run] [--uninstall] [--json]\n      --agent cursor 只打印配置片段，不写文件\n',
    'Usage: orca-gemini-bridge setup-agent --agent <claude|codex|antigravity|all> [--dry-run] [--uninstall] [--json]\n       --agent cursor only prints a snippet and writes nothing\n',
  )
  const fail = (code: string, message: string, lines: string[] = [], details: Record<string, unknown> = {}): number => {
    if (json) context.stdout(`${JSON.stringify({ ok: false, code, error: message, ...details }, null, 2)}\n`)
    else context.stderr([`${t('错误', 'Error')} [${code}]: ${message}`, ...lines, ''].join('\n'))
    return code === 'invalid_params' ? 2 : 1
  }

  // Strict, unlike the other commands: a mistyped --dry-run must not become a real run.
  let flags: { agent?: string; 'dry-run'?: boolean; uninstall?: boolean; help?: boolean }
  try {
    const boolean = { type: 'boolean' } as const
    const options = { agent: { type: 'string' }, 'dry-run': boolean, uninstall: boolean, json: boolean, help: { ...boolean, short: 'h' } } as const
    flags = parseArgs({ args: argv, options }).values
  } catch (err) {
    return fail('invalid_params', `${t('参数不对', 'bad arguments')}: ${err instanceof Error ? err.message : String(err)}`, [usage])
  }
  if (flags.help) {
    context.stdout(usage)
    return 0
  }
  const { agent: requested = '', uninstall = false, 'dry-run': dryRun = false } = flags
  if (![...AGENTS, 'all', 'cursor'].includes(requested)) {
    return fail('invalid_params', t('请用 --agent 指定要配置的工具', 'name the tool to set up with --agent'), [usage])
  }
  if (!uninstall && packageRoot.split(/[\\/]/).includes('_npx')) {
    const steps = `npm install -g ${PACKAGE_NAME} && ${PACKAGE_NAME} setup-agent --agent ${requested}`
    return fail(
      'temporary_install',
      t(
        `现在是从 npm 的临时目录（_npx）运行的。这个目录随时会被清掉，写进配置的路径会失效，所以没有写任何文件。请先装好再运行：${steps}`,
        `this runs from npm's temporary directory (_npx). It can be removed at any time and would leave a dead path in the config, so nothing was written. Install it first: ${steps}`,
      ),
    )
  }

  const entry: McpEntry = { command: 'node', args: [path.join(packageRoot, 'bin', 'gemini-bridge-mcp')] }
  const all = requested === 'all'
  const plan = makePlan(all ? AGENTS : AGENTS.filter((name) => name === requested), entry, { all, uninstall }, context)

  if (plan.refused.length > 0) {
    return fail(
      'config_refused',
      t('有文件不能安全地自动修改，所以一个文件都没有写', 'some files cannot be edited safely, so nothing was written'),
      plan.refused.flatMap(({ agent, file, reason, snippet }) => [
        '',
        `✗ ${LABELS[agent]}: ${file}`,
        `    ${tr(reason)}`,
        uninstall
          ? t('  请手动删掉这一段（路径以你文件里的为准）：', '  Remove this part by hand (the path in your file may differ):')
          : t('  请手动加上，或把已有的改成这样：', '  Add this by hand, or change what is there to:'),
        indent(snippet),
      ]),
      { refused: plan.refused.map((item) => ({ ...item, reason: tr(item.reason) })) },
    )
  }

  if (!dryRun) {
    try {
      applyChanges(plan.changes.filter(({ change }) => change !== 'none'))
    } catch (err) {
      if (!(err instanceof WriteFailure)) throw err
      const lost = err.notRestored.map(({ file, backup }) => ({ file, backup }))
      return fail(
        'write_failed',
        `${err.file}: ${tr(err.reason)}`,
        [
          lost.length === 0
            ? t('所有文件都已恢复成改动前的样子。', 'Every file is back to what it was.')
            : t('下面的文件没能恢复，请用备份手动恢复：', 'These files could not be restored, use the backups:'),
          ...lost.map(({ file, backup }) => `  ${file} <- ${backup ?? t('原来没有这个文件，删掉即可', 'did not exist before, delete it')}`),
        ],
        { restored: lost.length === 0, not_restored: lost },
      )
    }
  }

  const contentOf = ({ agent, kind }: FileChange) =>
    kind === 'config' ? (agent === 'codex' ? TOML_CONFIG : JSON_CONFIG).snippet(entry) : null
  const cursorFile = path.join(home, '.cursor', 'mcp.json')
  const cursor =
    requested === 'cursor' || (all && existsSync(cursorFile)) ? { file: cursorFile, snippet: JSON_CONFIG.snippet(entry) } : null

  if (json) {
    const report = {
      ok: true,
      action: uninstall ? 'uninstall' : 'install',
      dry_run: dryRun,
      files: plan.changes.map((change) => ({
        agent: change.agent,
        kind: change.kind,
        file: change.file,
        real_file: change.real,
        change: change.change,
        backup: change.backup,
        content: uninstall || change.change === 'none' ? null : contentOf(change),
      })),
      skipped: plan.skipped,
      kept_skills: plan.keptSkills,
      manual: cursor ? [{ agent: 'cursor', ...cursor }] : [],
      notes: plan.notes.map(tr),
    }
    context.stdout(`${JSON.stringify(report, null, 2)}\n`)
    return 0
  }

  const verbs = {
    create: dryRun ? t('将新建', 'would create') : t('已新建', 'created'),
    update: dryRun ? t('将更新', 'would update') : t('已更新', 'updated'),
    remove: dryRun ? t('将移除', 'would remove') : t('已移除', 'removed'),
    none: uninstall ? t('没有要移除的内容', 'nothing to remove') : t('已是最新', 'already up to date'),
  }
  const backupLine = (backup: string | null) => (backup ? [`    ${t('最初的备份', 'first backup')}: ${backup}`] : [])
  const lines = plan.changes.flatMap((change) => {
    const { agent, kind, file, real, backup } = change
    const mark = change.change === 'none' ? '-' : dryRun ? '[dry-run]' : '✓'
    const link = real === file ? '' : t(`（实际文件 ${real}）`, ` (actual file ${real})`)
    const line = `${mark} ${LABELS[agent]}: ${verbs[change.change]} ${file}${link}`
    if (change.change === 'remove' && kind === 'config') {
      return [`${line}${t(`，只移除 ${SERVER_NAME} 这一段`, `, only the ${SERVER_NAME} entry`)}`, ...backupLine(backup)]
    }
    if (!dryRun || change.change === 'none' || change.change === 'remove') return [line, ...backupLine(backup)]
    const content = contentOf(change)
    return content === null
      ? [`${line}${t('，内容同随包的 Skill', ', same as the packaged Skill')}`]
      : [`${line}${t('，只写这一段，其他内容不动：', ', this entry only, the rest stays:')}`, indent(content)]
  })
  for (const agent of plan.skipped) lines.push(`- ${LABELS[agent]}: ${t('没有配置文件，已跳过', 'no config file, skipped')}`)
  if (cursor) {
    lines.push(
      uninstall
        ? t(`- Cursor: 本命令不写它。加过的话，从 ${cursor.file} 里手动删掉：`, `- Cursor: not written by this command. If you added it, remove this from ${cursor.file}:`)
        : t(`- Cursor: 不自动写。需要的话把这段加到 ${cursor.file}：`, `- Cursor: not written automatically. To use it, add this to ${cursor.file}:`),
      indent(cursor.snippet),
    )
  }
  for (const note of plan.notes) lines.push(`${t('提示', 'Note')}: ${tr(note)}`)
  context.stdout(`${lines.join('\n')}\n`)
  return 0
}
