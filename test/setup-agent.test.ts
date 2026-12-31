import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runSetupAgent } from '../src/cli/setup-agent.ts'
import { TOML_CONFIG } from '../src/core/agent-config.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MCP_BIN = path.join(REPO_ROOT, 'bin', 'gemini-bridge-mcp')
const SKILL = readFileSync(path.join(REPO_ROOT, 'skills', 'gemini-bridge', 'SKILL.md'), 'utf8')
// Sits in every fixture next to our entry and must never reach the output.
const SECRET = 'user-secret-value'

const CLAUDE = '.claude.json'
const CLAUDE_DIR = '.claude/.claude.json'
const CODEX = '.codex/config.toml'
const ANTIGRAVITY = '.gemini/config/mcp_config.json'
const SHARED_SKILL = '.agents/skills/gemini-bridge/SKILL.md'
const CLAUDE_SKILL = '.claude/skills/gemini-bridge/SKILL.md'

const posixOnly = process.platform === 'win32' ? 'POSIX modes and symlinks' : false
const notRoot = posixOnly || (process.getuid?.() === 0 ? 'root ignores file modes' : false)

interface RunResult {
  code: number
  out: string
  /** stdout and stderr together. */
  text: string
}

class Home {
  readonly dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gb-setup-')))

  at(file: string): string {
    return path.join(this.dir, file)
  }

  write(file: string, content: string | Buffer, mode = 0o644): string {
    const target = this.at(file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content)
    chmodSync(target, mode)
    return target
  }

  read(file: string): string {
    return readFileSync(this.at(file), 'utf8')
  }

  link(target: string, file: string): void {
    mkdirSync(path.dirname(this.at(file)), { recursive: true })
    symlinkSync(target, this.at(file))
  }

  backups(file: string): string[] {
    const dir = path.dirname(this.at(file))
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((name) => name.startsWith(`${path.basename(file)}.gemini-bridge-backup-`))
      .map((name) => path.join(dir, name))
  }

  /** Every entry below the home with its kind, mode and content. */
  tree(): Record<string, string> {
    const entries: Record<string, string> = {}
    for (const name of readdirSync(this.dir, { recursive: true }) as string[]) {
      const full = this.at(name)
      const stat = lstatSync(full)
      const body = stat.isSymbolicLink() ? readlinkSync(full) : stat.isFile() ? readFileSync(full, 'base64') : ''
      entries[name] = `${(stat.mode & 0o170777).toString(8)} ${body}`
    }
    return entries
  }

  run(args: string[], options: { env?: NodeJS.ProcessEnv; packageRoot?: string; language?: 'zh' | 'en' } = {}): RunResult {
    let out = ''
    let err = ''
    const code = runSetupAgent(args, {
      env: options.env ?? {},
      home: this.dir,
      packageRoot: options.packageRoot ?? REPO_ROOT,
      language: options.language ?? 'zh',
      stdout: (text) => (out += text),
      stderr: (text) => (err += text),
    })
    return { code, out, text: out + err }
  }
}

function withHome(run: (home: Home) => void): void {
  const home = new Home()
  try {
    run(home)
  } finally {
    rmSync(home.dir, { recursive: true, force: true })
  }
}

/** Replaces fs functions for the code under test, which imports them by name. */
function withFs(overrides: Partial<Record<keyof typeof fs, unknown>>, run: () => void): void {
  const target = fs as unknown as Record<string, unknown>
  const real = Object.fromEntries(Object.keys(overrides).map((name) => [name, target[name]]))
  Object.assign(target, overrides)
  syncBuiltinESMExports()
  try {
    run()
  } finally {
    Object.assign(target, real)
    syncBuiltinESMExports()
  }
}

const lines = (eol: string, ...parts: string[]) => parts.map((part) => part + eol).join('')
const MANAGED = ['command = "node"', `args = [${JSON.stringify(MCP_BIN)}]`, 'startup_timeout_sec = 30', 'tool_timeout_sec = 300']
const block = (eol = '\n') => lines(eol, '[mcp_servers.gemini-bridge]', ...MANAGED)

// ---------------------------------------------------------------- Codex TOML

interface TomlCase {
  name: string
  before: string
  installed: string
  /** What uninstalling after the install leaves. */
  removed: string
}

const TOML_EDITED: TomlCase[] = [
  { name: 'empty file', before: '', installed: block(), removed: '' },
  {
    name: 'other settings, comments and servers',
    before: `# top\nmodel = "x"   # trailing\n\n[mcp_servers.other]\ncommand = "o"\nenv = { TOKEN = "${SECRET}" }\n`,
    installed: `# top\nmodel = "x"   # trailing\n\n[mcp_servers.other]\ncommand = "o"\nenv = { TOKEN = "${SECRET}" }\n\n${block()}`,
    removed: `# top\nmodel = "x"   # trailing\n\n[mcp_servers.other]\ncommand = "o"\nenv = { TOKEN = "${SECRET}" }\n`,
  },
  {
    name: 'no final newline',
    before: 'model = "x"',
    installed: `model = "x"\n\n${block()}`,
    removed: 'model = "x"\n',
  },
  {
    name: 'CRLF',
    before: 'model = "x"\r\n\r\n[mcp_servers.other]\r\ncommand = "o"\r\n',
    installed: `model = "x"\r\n\r\n[mcp_servers.other]\r\ncommand = "o"\r\n\r\n${block('\r\n')}`,
    removed: 'model = "x"\r\n\r\n[mcp_servers.other]\r\ncommand = "o"\r\n',
  },
  {
    name: 'CRLF with our section already there',
    before: lines('\r\n', '[mcp_servers.gemini-bridge]', 'command = "old"', 'args = []', '', '[p]', 'a = 1'),
    installed: lines(
      '\r\n',
      '[mcp_servers.gemini-bridge]',
      'startup_timeout_sec = 30',
      'tool_timeout_sec = 300',
      'command = "node"',
      `args = [${JSON.stringify(MCP_BIN)}]`,
      '',
      '[p]',
      'a = 1',
    ),
    removed: lines('\r\n', '', '[p]', 'a = 1'),
  },
  {
    name: 'byte order mark',
    before: '\ufeffmodel = "x"\n',
    installed: `\ufeffmodel = "x"\n\n${block()}`,
    removed: '\ufeffmodel = "x"\n',
  },
  {
    name: 'quoted key in the header',
    before: '[mcp_servers."gemini-bridge"]\ncommand = "old"\nargs = []\nstartup_timeout_sec = 5\ntool_timeout_sec = 6\n\n[p]\na = 1\n',
    installed: `[mcp_servers."gemini-bridge"]\n${lines('\n', ...MANAGED)}\n[p]\na = 1\n`,
    removed: '\n[p]\na = 1\n',
  },
  {
    name: 'spaces in the header and a comment after it',
    before: 'a = 1\n\n  [ mcp_servers . \'gemini-bridge\' ]  # mine\n  command = "old"  # why\n',
    installed: `a = 1\n\n  [ mcp_servers . 'gemini-bridge' ]  # mine\n${lines('\n', ...MANAGED.slice(1))}  command = "node"  # why\n`,
    removed: 'a = 1\n',
  },
  {
    name: 'our section in the middle keeps its own extra keys, comments and sub-tables',
    before: lines(
      '\n',
      '[mcp_servers.gemini-bridge]',
      'command = "/old/bin"',
      'args = [ # none',
      ']',
      '# keep me',
      'enabled_tools = ["status"]',
      'startup_timeout_sec = 30',
      'tool_timeout_sec = 300',
      '',
      '[mcp_servers.gemini-bridge.env]',
      `TOKEN = "${SECRET}"`,
      '',
      '# about p',
      '[p]',
      'a = 1',
    ),
    installed: lines(
      '\n',
      '[mcp_servers.gemini-bridge]',
      MANAGED[0],
      MANAGED[1],
      '# keep me',
      'enabled_tools = ["status"]',
      'startup_timeout_sec = 30',
      'tool_timeout_sec = 300',
      '',
      '[mcp_servers.gemini-bridge.env]',
      `TOKEN = "${SECRET}"`,
      '',
      '# about p',
      '[p]',
      'a = 1',
    ),
    removed: lines('\n', '', '# about p', '[p]', 'a = 1'),
  },
  {
    name: 'sub-table without the section itself',
    before: `[mcp_servers.gemini-bridge.env]\nTOKEN = "${SECRET}"\n`,
    installed: `[mcp_servers.gemini-bridge.env]\nTOKEN = "${SECRET}"\n\n${block()}`,
    removed: '',
  },
  {
    name: 'sub-tables away from the section, one of them an array',
    before: 'a = 1\n\n[mcp_servers.gemini-bridge.env]\nA = "1"\n\n[p]\nb = 2\n\n[[mcp_servers.gemini-bridge.extra]]\nc = 3\n',
    installed: `a = 1\n\n[mcp_servers.gemini-bridge.env]\nA = "1"\n\n[p]\nb = 2\n\n[[mcp_servers.gemini-bridge.extra]]\nc = 3\n\n${block()}`,
    removed: 'a = 1\n\n[p]\nb = 2\n',
  },
  {
    name: 'Windows backslashes in other values',
    before: '[mcp_servers.other]\ncommand = \'C:\\tools\\gemini-bridge\\o.exe\'\ncwd = "C:\\\\Users\\\\dev"\n',
    installed: `[mcp_servers.other]\ncommand = 'C:\\tools\\gemini-bridge\\o.exe'\ncwd = "C:\\\\Users\\\\dev"\n\n${block()}`,
    removed: '[mcp_servers.other]\ncommand = \'C:\\tools\\gemini-bridge\\o.exe\'\ncwd = "C:\\\\Users\\\\dev"\n',
  },
  {
    name: 'fake headers inside multi-line strings and arrays',
    before: lines(
      '\n',
      'basic = """',
      '[mcp_servers.gemini-bridge]',
      'command = "fake \\""" still inside"""',
      "literal = '''",
      '[mcp_servers.gemini-bridge.env]',
      "'''",
      'list = [',
      '  ["mcp_servers.gemini-bridge"], # ] "',
      '  [',
      '"[mcp_servers.gemini-bridge]"',
      '  ],',
      ']',
    ),
    installed: `${lines(
      '\n',
      'basic = """',
      '[mcp_servers.gemini-bridge]',
      'command = "fake \\""" still inside"""',
      "literal = '''",
      '[mcp_servers.gemini-bridge.env]',
      "'''",
      'list = [',
      '  ["mcp_servers.gemini-bridge"], # ] "',
      '  [',
      '"[mcp_servers.gemini-bridge]"',
      '  ],',
      ']',
    )}\n${block()}`,
    removed: lines(
      '\n',
      'basic = """',
      '[mcp_servers.gemini-bridge]',
      'command = "fake \\""" still inside"""',
      "literal = '''",
      '[mcp_servers.gemini-bridge.env]',
      "'''",
      'list = [',
      '  ["mcp_servers.gemini-bridge"], # ] "',
      '  [',
      '"[mcp_servers.gemini-bridge]"',
      '  ],',
      ']',
    ),
  },
  {
    name: 'every scalar type, inline tables and a [mcp_servers] header',
    before: lines(
      '\n',
      't = true',
      'n = [ -1_000, 0xFF, 0o7, 0b1, 3.14e-2, +inf, nan, ]',
      'd = [ 2026-12-31, 2026-12-31T10:00:00Z, 2026-12-31 10:00:00.5+08:00, 10:00:00 ]',
      "i = { a.b = 1, 'c d' = { }, e = [ 1 ] }",
      '',
      '[mcp_servers]',
      'other = { command = "o" }',
      '[projects."/work/a b"]',
      'trust_level = "trusted"',
    ),
    installed: `${lines(
      '\n',
      't = true',
      'n = [ -1_000, 0xFF, 0o7, 0b1, 3.14e-2, +inf, nan, ]',
      'd = [ 2026-12-31, 2026-12-31T10:00:00Z, 2026-12-31 10:00:00.5+08:00, 10:00:00 ]',
      "i = { a.b = 1, 'c d' = { }, e = [ 1 ] }",
      '',
      '[mcp_servers]',
      'other = { command = "o" }',
      '[projects."/work/a b"]',
      'trust_level = "trusted"',
    )}\n${block()}`,
    removed: lines(
      '\n',
      't = true',
      'n = [ -1_000, 0xFF, 0o7, 0b1, 3.14e-2, +inf, nan, ]',
      'd = [ 2026-12-31, 2026-12-31T10:00:00Z, 2026-12-31 10:00:00.5+08:00, 10:00:00 ]',
      "i = { a.b = 1, 'c d' = { }, e = [ 1 ] }",
      '',
      '[mcp_servers]',
      'other = { command = "o" }',
      '[projects."/work/a b"]',
      'trust_level = "trusted"',
    ),
  },
]

for (const { name, before, installed, removed } of TOML_EDITED) {
  test(`codex TOML, edited in place: ${name}`, () => {
    withHome((home) => {
      home.write(CODEX, before)
      const first = home.run(['--agent', 'codex'])
      assert.equal(first.code, 0, first.text)
      assert.equal(home.read(CODEX), installed)
      assert.ok(!first.text.includes(SECRET))
      const settled = home.tree()
      assert.equal(home.run(['--agent', 'codex']).code, 0)
      assert.deepEqual(home.tree(), settled, 'a second run must change nothing')

      const gone = home.run(['--agent', 'codex', '--uninstall'])
      assert.equal(gone.code, 0, gone.text)
      assert.equal(home.read(CODEX), removed)
      assert.ok(!gone.text.includes(SECRET))
    })
  })
}

const TOML_REFUSED: Record<string, string> = {
  'inline table under [mcp_servers]': `[mcp_servers]\ngemini-bridge = { command = "old", env = { T = "${SECRET}" } }\n`,
  'inline table at the root': `mcp_servers = { other = { command = "${SECRET}" } }\n`,
  'dotted key under [mcp_servers]': `[mcp_servers]\ngemini-bridge.command = "${SECRET}"\n`,
  'dotted key at the root': `mcp_servers.gemini-bridge.command = "${SECRET}"\n`,
  'section declared twice': `[mcp_servers.gemini-bridge]\ncommand = "a"\n[mcp_servers."gemini-bridge"]\ncommand = "${SECRET}"\n`,
  'section is an array of tables': `[[mcp_servers.gemini-bridge]]\ncommand = "${SECRET}"\n`,
  '[mcp_servers] is an array of tables': `[[mcp_servers]]\ncommand = "${SECRET}"\n`,
  'unclosed string': `model = "${SECRET}\n`,
  'unclosed multi-line string': `model = """${SECRET}\n[mcp_servers.gemini-bridge]\n`,
  'unclosed array': `model = [ "${SECRET}"\n[mcp_servers.gemini-bridge]\n`,
  'half a header': `token = "${SECRET}"\n[mcp_servers\n`,
  'missing value': `token = "${SECRET}"\nmodel =\n`,
  'bare word as a value': `model = ${SECRET}\n`,
  'two pairs on one line': `a = 1 b = "${SECRET}"\n`,
  'unescaped Windows path': `token = "${SECRET}"\ncwd = "C:\\Users\\dev"\n`,
  'lone carriage return': `a = 1\rtoken = "${SECRET}"\n`,
  'control character': `a = "\u0000${SECRET}"\n`,
}

for (const [name, before] of Object.entries(TOML_REFUSED)) {
  test(`codex TOML, refused with a snippet: ${name}`, () => {
    withHome((home) => {
      home.write(CODEX, before)
      const untouched = home.tree()
      for (const args of [[], ['--dry-run'], ['--json']]) {
        const result = home.run(['--agent', 'codex', ...args])
        assert.equal(result.code, 1, result.text)
        assert.ok(result.text.includes('mcp_servers.gemini-bridge'), result.text)
        assert.ok(result.text.includes('gemini-bridge-mcp'), 'the snippet must be complete')
        assert.ok(!result.text.includes(SECRET), result.text)
      }
      assert.equal(home.run(['--agent', 'codex', '--uninstall']).code, 1)
      assert.deepEqual(home.tree(), untouched)
    })
  })
}

for (const [name, own] of Object.entries({
  'a url': 'url = "https://example.com/mcp"\n',
  'a managed key given twice': 'command = "a"\ncommand = "b"\n',
  'a managed key given as a sub-table': '[mcp_servers.gemini-bridge.args]\na = 1\n',
  'a managed key given as a dotted key': 'command.path = "a"\n',
})) {
  test(`codex TOML, our section with ${name} is refused for install but can be removed`, () => {
    withHome((home) => {
      home.write(CODEX, `[mcp_servers.gemini-bridge]\n${own}`)
      const untouched = home.tree()
      assert.equal(home.run(['--agent', 'codex']).code, 1)
      assert.deepEqual(home.tree(), untouched)
      assert.equal(home.run(['--agent', 'codex', '--uninstall']).code, 0)
      assert.equal(home.read(CODEX), '')
    })
  })
}

test('a Windows path is escaped in TOML', () => {
  const bin = 'C:\\Users\\dev\\new "x"\\gemini-bridge-mcp'
  const text = TOML_CONFIG.edit('', { command: 'node', args: [bin] })
  assert.ok(text.includes('args = ["C:\\\\Users\\\\dev\\\\new \\"x\\"\\\\gemini-bridge-mcp"]'), text)
  assert.equal(TOML_CONFIG.edit(text, { command: 'node', args: [bin] }), text)
})

test('a file that is not UTF-8 is refused', () => {
  withHome((home) => {
    for (const [agent, file, head] of [['codex', CODEX, 'a = "'], ['claude', CLAUDE, '{"a": "']]) {
      home.write(file, Buffer.concat([Buffer.from(head), Buffer.from([0xff, 0xfe]), Buffer.from('"')]))
      const untouched = home.tree()
      assert.equal(home.run(['--agent', agent]).code, 1)
      assert.deepEqual(home.tree(), untouched)
    }
  })
})

// ---------------------------------------------------------------- JSON

const entryJson = (indent: string, unit: string, eol = '\n') =>
  JSON.stringify({ command: 'node', args: [MCP_BIN] }, null, unit).replaceAll('\n', eol + indent)

const JSON_EDITED: Record<string, { before: string; installed: string; removed: string }> = {
  'empty file': {
    before: '',
    installed: `{\n  "mcpServers": {\n    "gemini-bridge": ${entryJson('    ', '  ')}\n  }\n}\n`,
    removed: '{\n  "mcpServers": {}\n}\n',
  },
  'empty object': {
    before: '{}',
    installed: `{\n  "mcpServers": {\n    "gemini-bridge": ${entryJson('    ', '  ')}\n  }\n}`,
    removed: '{\n  "mcpServers": {}\n}',
  },
  'byte order mark': {
    before: `\ufeff{\n  "a": 1,\n  "mcpServers": {}\n}\n`,
    installed: `\ufeff{\n  "a": 1,\n  "mcpServers": {\n    "gemini-bridge": ${entryJson('    ', '  ')}\n  }\n}\n`,
    removed: `\ufeff{\n  "a": 1,\n  "mcpServers": {}\n}\n`,
  },
  'four spaces, another server, unknown fields, values a round trip would alter': {
    before: `{\n    "zz": {"a": [1, 2.0, 12345678901234567890], "\\u0061": "\\u00e9"},\n    "mcpServers": {\n        "other": {"command": "o", "env": {"T": "${SECRET}"}}\n    },\n    "last": null\n}\n`,
    installed: `{\n    "zz": {"a": [1, 2.0, 12345678901234567890], "\\u0061": "\\u00e9"},\n    "mcpServers": {\n        "other": {"command": "o", "env": {"T": "${SECRET}"}},\n        "gemini-bridge": ${entryJson('        ', '    ')}\n    },\n    "last": null\n}\n`,
    removed: `{\n    "zz": {"a": [1, 2.0, 12345678901234567890], "\\u0061": "\\u00e9"},\n    "mcpServers": {\n        "other": {"command": "o", "env": {"T": "${SECRET}"}}\n    },\n    "last": null\n}\n`,
  },
  'tabs, CRLF and no mcpServers': {
    before: '{\r\n\t"a": "}{,\\"mcpServers\\""\r\n}',
    installed: `{\r\n\t"a": "}{,\\"mcpServers\\"",\r\n\t"mcpServers": {\r\n\t\t"gemini-bridge": ${entryJson('\t\t', '\t', '\r\n')}\r\n\t}\r\n}`,
    removed: '{\r\n\t"a": "}{,\\"mcpServers\\"",\r\n\t"mcpServers": {}\r\n}',
  },
  'one line': {
    before: '{"mcpServers":{"other":{"command":"o"}},"a":[]}',
    installed: `{"mcpServers":{"other":{"command":"o"},"gemini-bridge":${JSON.stringify({ command: 'node', args: [MCP_BIN] })}},"a":[]}`,
    removed: '{"mcpServers":{"other":{"command":"o"}},"a":[]}',
  },
  'mcpServers nested elsewhere is not ours': {
    before: `{\n  "projects": {"/w": {"mcpServers": {"gemini-bridge": {"command": "${SECRET}"}}}},\n  "mcpServers": {}\n}\n`,
    installed: `{\n  "projects": {"/w": {"mcpServers": {"gemini-bridge": {"command": "${SECRET}"}}}},\n  "mcpServers": {\n    "gemini-bridge": ${entryJson('    ', '  ')}\n  }\n}\n`,
    removed: `{\n  "projects": {"/w": {"mcpServers": {"gemini-bridge": {"command": "${SECRET}"}}}},\n  "mcpServers": {}\n}\n`,
  },
  'our entry first, with env and unknown fields of its own': {
    before: `{\n  "mcpServers": {\n    "gemini-bridge": {"command": "/old", "args": [], "env": {"T": "${SECRET}"}, "disabled": true},\n    "other": {"command": "o"}\n  }\n}\n`,
    installed: `{\n  "mcpServers": {\n    "gemini-bridge": ${JSON.stringify(
      { command: 'node', args: [MCP_BIN], env: { T: SECRET }, disabled: true },
      null,
      '  ',
    ).replaceAll('\n', '\n    ')},\n    "other": {"command": "o"}\n  }\n}\n`,
    removed: `{\n  "mcpServers": {\n    "other": {"command": "o"}\n  }\n}\n`,
  },
}

for (const [name, { before, installed, removed }] of Object.entries(JSON_EDITED)) {
  test(`mcpServers JSON, edited in place: ${name}`, () => {
    for (const [agent, file] of [['claude', CLAUDE], ['antigravity', ANTIGRAVITY]]) {
      withHome((home) => {
        home.write(file, before)
        const first = home.run(['--agent', agent])
        assert.equal(first.code, 0, first.text)
        assert.equal(home.read(file), installed)
        assert.ok(!first.text.includes(SECRET))
        const settled = home.tree()
        assert.equal(home.run(['--agent', agent]).code, 0)
        assert.deepEqual(home.tree(), settled, 'a second run must change nothing')

        const gone = home.run(['--agent', agent, '--uninstall'])
        assert.equal(gone.code, 0, gone.text)
        assert.equal(home.read(file), removed)
        assert.ok(!gone.text.includes(SECRET))
      })
    }
  })
}

for (const [name, before] of Object.entries({
  'broken JSON': `{"token": "${SECRET}", `,
  // JSON.parse quotes this one in its message.
  'not JSON at all': SECRET,
  'comments in the JSON': `{\n  // ${SECRET}\n  "a": 1\n}`,
  'root is an array': `["${SECRET}"]`,
  'root is null': 'null',
  'mcpServers is an array': `{"mcpServers": [], "t": "${SECRET}"}`,
  'mcpServers is null': `{"mcpServers": null, "t": "${SECRET}"}`,
  'mcpServers is a string': `{"mcpServers": "${SECRET}"}`,
  'mcpServers given twice': `{"mcpServers": {}, "mcpServers": {"a": "${SECRET}"}}`,
  'our entry given twice': `{"mcpServers": {"gemini-bridge": {}, "gemini\\u002dbridge": {"a": "${SECRET}"}}}`,
})) {
  test(`mcpServers JSON, refused with a snippet: ${name}`, () => {
    withHome((home) => {
      home.write(CLAUDE, before)
      const untouched = home.tree()
      for (const args of [[], ['--dry-run'], ['--json']]) {
        const result = home.run(['--agent', 'claude', ...args])
        assert.equal(result.code, 1, result.text)
        assert.match(result.text, /mcpServers[\s\S]*gemini-bridge-mcp/)
        assert.ok(!result.text.includes(SECRET), result.text)
      }
      assert.equal(home.run(['--agent', 'claude', '--uninstall']).code, 1)
      assert.deepEqual(home.tree(), untouched)
    })
  })
}

// ---------------------------------------------------------------- what gets touched

test('one refused target stops all of them', () => {
  withHome((home) => {
    home.write(ANTIGRAVITY, '{}')
    home.write(CODEX, 'model = "x"\n')
    home.write(CLAUDE, '{"mcpServers": []}')
    const untouched = home.tree()
    const result = home.run(['--agent', 'all'])
    assert.equal(result.code, 1)
    assert.ok(result.text.includes(home.at(CLAUDE)))
    assert.deepEqual(home.tree(), untouched)
  })
})

test('--agent all skips tools without a config file, a named agent gets one created', { skip: posixOnly }, () => {
  withHome((home) => {
    const nothing = home.run(['--agent', 'all'])
    assert.equal(nothing.code, 0, nothing.text)
    assert.deepEqual(home.tree(), {})

    home.write(CODEX, '')
    assert.equal(home.run(['--agent', 'all']).code, 0)
    assert.equal(home.read(CODEX), block())
    assert.equal(home.read(SHARED_SKILL), SKILL)
    assert.equal(existsSync(home.at('.gemini')) || existsSync(home.at('.claude')) || existsSync(home.at(CLAUDE)), false)

    assert.equal(home.run(['--agent', 'claude']).code, 0)
    assert.deepEqual(JSON.parse(home.read(CLAUDE)), { mcpServers: { 'gemini-bridge': { command: 'node', args: [MCP_BIN] } } })
    assert.equal(statSync(home.at(CLAUDE)).mode & 0o777, 0o600)
    assert.equal(home.read(CLAUDE_SKILL), SKILL)
    assert.equal(existsSync(home.at(CLAUDE_DIR)), false, 'only updated when it is already there')
  })
})

test('~/.claude/.claude.json is updated along with ~/.claude.json when it exists', () => {
  withHome((home) => {
    home.write(CLAUDE, '{}')
    home.write(CLAUDE_DIR, '{}')
    assert.equal(home.run(['--agent', 'claude']).code, 0)
    for (const file of [CLAUDE, CLAUDE_DIR]) assert.ok(home.read(file).includes(MCP_BIN), file)
  })
  withHome((home) => {
    home.write(CLAUDE_DIR, '{}')
    assert.equal(home.run(['--agent', 'all']).code, 0)
    assert.ok(home.read(CLAUDE_DIR).includes(MCP_BIN))
    assert.equal(existsSync(home.at(CLAUDE)), false, '--agent all creates no config file')
  })
})

test('CLAUDE_CONFIG_DIR and CODEX_HOME decide where the config is', () => {
  withHome((home) => {
    home.write(CLAUDE, '{}')
    home.write(CLAUDE_DIR, '{}')
    home.write(CODEX, 'a = 1\n')
    home.write('cc/.claude.json', '{}')
    home.write('cx/config.toml', '')
    const env = { CLAUDE_CONFIG_DIR: home.at('cc'), CODEX_HOME: home.at('cx') }
    const result = home.run(['--agent', 'all'], { env })
    assert.equal(result.code, 0, result.text)
    assert.ok(home.read('cc/.claude.json').includes(MCP_BIN))
    assert.equal(home.read('cc/skills/gemini-bridge/SKILL.md'), SKILL)
    assert.equal(home.read('cx/config.toml'), block())
    assert.equal(home.read(SHARED_SKILL), SKILL)
    assert.deepEqual([home.read(CLAUDE), home.read(CLAUDE_DIR), home.read(CODEX)], ['{}', '{}', 'a = 1\n'])
  })
})

test('an Orca-internal CODEX_HOME or CLAUDE_CONFIG_DIR is never written; the default location is used', () => {
  for (const [root, env] of Object.entries({
    'Library/Application Support/orca': {},
    '.config/orca': {},
    'AppData/Roaming/orca': {},
    'xdg/orca': { XDG_CONFIG_HOME: 'xdg' },
    'custom-data': { ORCA_USER_DATA_PATH: 'custom-data' },
  })) {
    withHome((home) => {
      home.write(CLAUDE, '{}')
      home.write(CODEX, '')
      const internal = [
        home.write(`${root}/codex-accounts/a1/home/config.toml`, 'model = "internal"\n'),
        home.write(`${root}/claude-profiles/p1/home/.claude.json`, '{"internal":true}'),
      ]
      const before = internal.map((file) => readFileSync(file, 'utf8'))
      const result = home.run(['--agent', 'all'], {
        env: {
          ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, home.at(value)])),
          CODEX_HOME: path.dirname(internal[0]),
          CLAUDE_CONFIG_DIR: path.dirname(internal[1]),
        },
      })
      assert.equal(result.code, 0, result.text)
      assert.match(result.text, /CODEX_HOME[\s\S]*CLAUDE_CONFIG_DIR|CLAUDE_CONFIG_DIR[\s\S]*CODEX_HOME/)
      assert.deepEqual(internal.map((file) => readFileSync(file, 'utf8')), before)
      assert.equal(home.read(CODEX), block())
      assert.ok(home.read(CLAUDE).includes(MCP_BIN))
      assert.ok(!Object.keys(home.tree()).some((name) => name.startsWith(root) && name.includes('gemini-bridge')))
    })
  }
})

test('a config linked into an Orca-internal profile is refused', { skip: posixOnly }, () => {
  withHome((home) => {
    home.write('.config/orca/codex-accounts/a1/home/config.toml', 'model = "internal"\n')
    home.link(home.at('.config/orca/codex-accounts/a1/home/config.toml'), CODEX)
    const untouched = home.tree()
    assert.equal(home.run(['--agent', 'codex']).code, 1)
    assert.deepEqual(home.tree(), untouched)
  })
})

test('file modes and symlinks survive install and uninstall', { skip: posixOnly }, () => {
  withHome((home) => {
    home.write('dotfiles/codex.toml', 'model = "x"\n', 0o640)
    home.link('../dotfiles/codex.toml', CODEX)
    home.write('dotfiles/claude.json', '{}', 0o604)
    home.link(home.at('dotfiles/claude.json'), CLAUDE)
    const check = () => {
      assert.equal(readlinkSync(home.at(CODEX)), '../dotfiles/codex.toml')
      assert.equal(readlinkSync(home.at(CLAUDE)), home.at('dotfiles/claude.json'))
      assert.equal(statSync(home.at('dotfiles/codex.toml')).mode & 0o777, 0o640)
      assert.equal(statSync(home.at('dotfiles/claude.json')).mode & 0o777, 0o604)
    }
    assert.equal(home.run(['--agent', 'all']).code, 0)
    check()
    assert.equal(home.read('dotfiles/codex.toml'), `model = "x"\n\n${block()}`)
    // Next to the path the user knows, not inside what may be a dotfiles repository.
    assert.deepEqual(readdirSync(home.at('dotfiles')).sort(), ['claude.json', 'codex.toml'])
    assert.equal(home.backups(CODEX).length, 1)
    assert.equal(home.run(['--agent', 'all', '--uninstall']).code, 0)
    check()
    assert.equal(home.read('dotfiles/codex.toml'), 'model = "x"\n')
  })
})

test('two paths to one file are edited once', { skip: posixOnly }, () => {
  withHome((home) => {
    home.write(CLAUDE, '{"a":1}')
    home.link('../.claude.json', CLAUDE_DIR)
    home.write('.agents/skills/gemini-bridge/SKILL.md', 'older\n')
    home.link('../../.agents/skills/gemini-bridge', '.claude/skills/gemini-bridge')
    home.write(CODEX, '')
    const result = home.run(['--agent', 'all'])
    assert.equal(result.code, 0, result.text)
    assert.equal(JSON.parse(home.read(CLAUDE)).a, 1)
    assert.equal(home.read(SHARED_SKILL), SKILL)
    assert.ok(lstatSync(home.at(CLAUDE_DIR)).isSymbolicLink())
  })
})

test('a dangling link, a directory and a read-only file are refused before anything is written', { skip: notRoot }, () => {
  for (const arrange of [
    (home: Home) => home.link('nowhere.toml', CODEX),
    (home: Home) => mkdirSync(home.at(CODEX), { recursive: true }),
    (home: Home) => home.write(CODEX, '', 0o444),
    (home: Home) => {
      home.write(CODEX, '')
      chmodSync(home.at('.codex'), 0o555)
    },
  ]) {
    withHome((home) => {
      home.write(ANTIGRAVITY, '{}')
      arrange(home)
      const untouched = home.tree()
      const result = home.run(['--agent', 'all'])
      assert.equal(result.code, 1, result.text)
      assert.deepEqual(home.tree(), untouched)
      if (!lstatSync(home.at('.codex')).isSymbolicLink()) chmodSync(home.at('.codex'), 0o755)
    })
  }
})

// ---------------------------------------------------------------- backups and rollback

test('the first backup is private and outlives every later run', { skip: posixOnly }, () => {
  withHome((home) => {
    const originals: Record<string, string> = {
      [CODEX]: `model = "${SECRET}"\n`,
      [CLAUDE]: '{"first":true}',
      [ANTIGRAVITY]: '{"first":1}',
      [CLAUDE_SKILL]: 'edited by the user\n',
    }
    for (const [file, content] of Object.entries(originals)) home.write(file, content)
    const first = home.run(['--agent', 'all'])
    assert.equal(first.code, 0, first.text)
    const backups = Object.keys(originals).map((file) => home.backups(file))
    assert.deepEqual(backups.map((found) => found.length), [1, 1, 1, 1])
    for (const [backup] of backups) assert.ok(first.out.includes(backup), `${backup} must be shown`)

    assert.equal(home.run(['--agent', 'all', '--uninstall']).code, 0)
    home.write(CODEX, 'model = "later"\n')
    assert.equal(home.run(['--agent', 'all']).code, 0)

    Object.entries(originals).forEach(([file, content], index) => {
      assert.deepEqual(home.backups(file), backups[index])
      assert.equal(readFileSync(backups[index][0], 'utf8'), content)
      assert.equal(statSync(backups[index][0]).mode & 0o777, 0o600)
    })
  })
})

test('a file that is already current is neither written nor backed up', () => {
  withHome((home) => {
    home.write(CODEX, `model = "x"\n\n${block()}`)
    home.write(SHARED_SKILL, SKILL)
    const untouched = home.tree()
    withFs({ writeFileSync: () => assert.fail('nothing to write') }, () => {
      assert.equal(home.run(['--agent', 'codex']).code, 0)
    })
    assert.deepEqual(home.tree(), untouched)
  })
})

function arrangeAll(home: Home): Record<string, string> {
  home.write(ANTIGRAVITY, '{ "a": 1 }')
  home.write(CODEX, 'model = "x"', 0o640)
  home.write(CLAUDE, '{}', 0o600)
  return home.tree()
}

const { renameSync, writeFileSync: realWrite } = fs
const fail = (code: string) => Object.assign(new Error(`${code}: simulated`), { code })

test('a file that reads back wrong is restored, along with everything written before it', () => {
  for (const victim of [ANTIGRAVITY, CODEX, CLAUDE]) {
    withHome((home) => {
      const before = arrangeAll(home)
      let spoiled = 0
      withFs(
        {
          renameSync: (from: string, to: string) => {
            renameSync(from, to)
            if (to === home.at(victim) && spoiled++ === 0) realWrite(to, `${readFileSync(to, 'utf8')}\n#`)
          },
        },
        () => {
          const result = home.run(['--agent', 'all'])
          assert.equal(result.code, 1, result.text)
          assert.ok(result.text.includes(home.at(victim)), result.text)
        },
      )
      assert.equal(spoiled, 2, 'written once, restored once')
      assert.deepEqual(home.tree(), before)
    })
  }
})

test('a target that cannot be replaced restores the ones already written', () => {
  withHome((home) => {
    const before = arrangeAll(home)
    withFs(
      {
        renameSync: (from: string, to: string) => {
          if (to === home.at(CODEX)) throw fail('EPERM')
          renameSync(from, to)
        },
      },
      () => {
        const result = home.run(['--agent', 'all', '--json'])
        assert.equal(result.code, 1)
        const report = JSON.parse(result.out)
        assert.deepEqual([report.ok, report.code, report.restored], [false, 'write_failed', true])
      },
    )
    assert.deepEqual(home.tree(), before)
  })
})

test('a disk error halfway through a write leaves no trace, whichever write it hits', () => {
  // Backups, configs and Skill files all go through writeFileSync; fail each of them in turn.
  for (let nth = 1, failed = true; failed; nth++) {
    withHome((home) => {
      const before = arrangeAll(home)
      let writes = 0
      failed = false
      withFs(
        {
          writeFileSync: (file: string, data: string, options: object) => {
            writes += 1
            if (writes !== nth) return realWrite(file, data, options)
            failed = true
            realWrite(file, String(data).slice(0, 5), options)
            throw fail('ENOSPC')
          },
        },
        () => {
          const result = home.run(['--agent', 'all'])
          assert.equal(result.code, failed ? 1 : 0, result.text)
        },
      )
      if (failed) assert.deepEqual(home.tree(), before, `write ${nth}`)
      else assert.ok(nth > 6, `only ${nth - 1} writes were reached`)
    })
  }
})

test('a config another program changes in the meantime is not overwritten', () => {
  withHome((home) => {
    arrangeAll(home)
    let raced = false
    withFs(
      {
        // The first config to land gives the other program its chance.
        renameSync: (from: string, to: string) => {
          renameSync(from, to)
          if (!raced) realWrite(home.at(CLAUDE), '{"theirs":true}')
          raced = true
        },
      },
      () => assert.equal(home.run(['--agent', 'all']).code, 1),
    )
    assert.equal(home.read(CLAUDE), '{"theirs":true}')
    assert.equal(home.read(ANTIGRAVITY), '{ "a": 1 }')
    assert.equal(home.read(CODEX), 'model = "x"')
  })
})

test('a failed restore is reported and keeps the backup', () => {
  withHome((home) => {
    home.write(CODEX, 'model = "x"\n')
    home.write(SHARED_SKILL, 'older\n')
    let renames = 0
    withFs(
      {
        renameSync: (from: string, to: string) => {
          renames += 1
          if (renames > 1) throw fail('EIO')
          renameSync(from, to)
        },
      },
      () => {
        const result = home.run(['--agent', 'codex', '--json'])
        assert.equal(result.code, 1)
        const report = JSON.parse(result.out)
        assert.equal(report.restored, false)
        assert.deepEqual(report.not_restored, [{ file: home.at(CODEX), backup: home.backups(CODEX)[0] }])
      },
    )
    assert.equal(readFileSync(home.backups(CODEX)[0], 'utf8'), 'model = "x"\n')
  })
})

// ---------------------------------------------------------------- uninstall and Skills

test('uninstalling Codex leaves Antigravity and the shared Skill working', () => {
  withHome((home) => {
    home.write(ANTIGRAVITY, '{}')
    home.write(CODEX, '')
    assert.equal(home.run(['--agent', 'all']).code, 0)
    const antigravity = home.read(ANTIGRAVITY)
    const result = home.run(['--agent', 'codex', '--uninstall'])
    assert.equal(result.code, 0)
    assert.ok(result.out.includes(path.dirname(home.at(SHARED_SKILL))), 'must say where the Skill still is')
    assert.equal(home.read(CODEX), '')
    assert.equal(home.read(ANTIGRAVITY), antigravity)
    assert.ok(antigravity.includes(MCP_BIN))
    assert.equal(home.read(SHARED_SKILL), SKILL)
  })
})

test('uninstalling Claude removes its Skill only when it is an unmodified copy', () => {
  withHome((home) => {
    assert.equal(home.run(['--agent', 'claude']).code, 0)
    assert.equal(home.run(['--agent', 'claude', '--uninstall']).code, 0)
    assert.equal(existsSync(path.dirname(home.at(CLAUDE_SKILL))), false)

    assert.equal(home.run(['--agent', 'claude']).code, 0)
    home.write(CLAUDE_SKILL, 'edited by the user\n')
    const result = home.run(['--agent', 'claude', '--uninstall'])
    assert.equal(result.code, 0)
    assert.equal(home.read(CLAUDE_SKILL), 'edited by the user\n')
    assert.ok(result.out.includes(path.dirname(home.at(CLAUDE_SKILL))))
  })
})

test('uninstalling Claude never deletes a Skill through a link', { skip: posixOnly }, () => {
  for (const link of ['.claude/skills/gemini-bridge', '.claude/skills']) {
    withHome((home) => {
      home.write(CODEX, '')
      assert.equal(home.run(['--agent', 'all']).code, 0)
      home.link(path.join(home.dir, link.replace('.claude', '.agents')), link)
      assert.equal(home.run(['--agent', 'claude']).code, 0)
      assert.equal(home.run(['--agent', 'claude', '--uninstall']).code, 0)
      assert.equal(home.read(SHARED_SKILL), SKILL)
    })
  }
})

test('uninstalling where nothing is installed creates nothing', () => {
  withHome((home) => {
    assert.equal(home.run(['--agent', 'codex', '--uninstall']).code, 0)
    assert.equal(home.run(['--agent', 'claude', '--uninstall']).code, 0)
    assert.deepEqual(home.tree(), {})
  })
})

// ---------------------------------------------------------------- command line

test('--dry-run lists the changes and our own entry, and writes nothing', () => {
  withHome((home) => {
    home.write(CODEX, `t = "${SECRET}"\n\n[mcp_servers.gemini-bridge]\ncommand = "old"\n\n[mcp_servers.gemini-bridge.env]\nT = "${SECRET}"\n`)
    home.write(CLAUDE, `{"t": "${SECRET}", "mcpServers": {"gemini-bridge": {"command": "x", "env": {"T": "${SECRET}"}}}}`)
    const untouched = home.tree()
    for (const extra of [[], ['--uninstall'], ['--json'], ['--uninstall', '--json']]) {
      const result = home.run(['--agent', 'all', '--dry-run', ...extra])
      assert.equal(result.code, 0, result.text)
      for (const file of [CODEX, CLAUDE]) assert.ok(result.out.includes(home.at(file)), result.text)
      if (!extra.includes('--uninstall')) {
        assert.ok(result.out.includes('tool_timeout_sec = 300'))
        assert.ok(result.out.includes(MCP_BIN))
      }
      assert.ok(!result.text.includes(SECRET), result.text)
    }
    assert.deepEqual(home.tree(), untouched)
  })
})

test('--json reports every file, its change and its backup', () => {
  withHome((home) => {
    home.write(CODEX, 'a = 1\n')
    home.write(CLAUDE, '{}')
    const { out } = home.run(['--agent', 'all', '--json'])
    const report = JSON.parse(out)
    assert.deepEqual([report.ok, report.action, report.dry_run], [true, 'install', false])
    assert.deepEqual(
      report.files.map(({ agent, file, change, backup }: Record<string, unknown>) => ({ agent, file, change, backup })),
      [
        { agent: 'codex', file: home.at(CODEX), change: 'update', backup: home.backups(CODEX)[0] },
        { agent: 'codex', file: home.at(SHARED_SKILL), change: 'create', backup: null },
        { agent: 'claude', file: home.at(CLAUDE), change: 'update', backup: home.backups(CLAUDE)[0] },
        { agent: 'claude', file: home.at(CLAUDE_SKILL), change: 'create', backup: null },
      ],
    )
    assert.deepEqual(report.skipped, ['antigravity'])
    const again = JSON.parse(home.run(['--agent', 'all', '--json']).out)
    assert.ok(again.files.every((file: { change: string }) => file.change === 'none'))
  })
})

test('Cursor gets a snippet and no file', () => {
  withHome((home) => {
    home.write('.cursor/mcp.json', `{"t": "${SECRET}"}`)
    const untouched = home.tree()
    for (const args of [['cursor'], ['all'], ['cursor', '--uninstall']]) {
      const result = home.run(['--agent', ...args])
      assert.equal(result.code, 0)
      assert.ok(result.out.includes(home.at('.cursor/mcp.json')), result.text)
      if (args.length === 1) assert.ok(result.out.includes(MCP_BIN))
    }
    assert.deepEqual(home.tree(), untouched)
  })
})

test('bad arguments exit 2 without touching anything', () => {
  withHome((home) => {
    home.write(CODEX, '')
    const untouched = home.tree()
    // A mistyped --dry-run must not turn into a real run.
    for (const args of [[], ['--agent'], ['--agent', 'vim'], ['--agent', 'codex', '--dryrun'], ['--agent', 'codex', '--dry-run', 'x']]) {
      assert.equal(home.run(args).code, 2, args.join(' '))
    }
    assert.equal(home.run(['--help']).code, 0)
    assert.deepEqual(home.tree(), untouched)
  })
})

test('messages follow the configured language', () => {
  withHome((home) => {
    home.write(CODEX, 'broken =\n')
    home.write(CLAUDE, '{}')
    for (const args of [['codex'], ['claude'], ['claude', '--uninstall'], ['cursor'], ['vim'], ['antigravity', '--dry-run']]) {
      assert.doesNotMatch(home.run(['--agent', ...args], { language: 'en' }).text, /\p{Script=Han}/u)
      assert.match(home.run(['--agent', ...args], { language: 'zh' }).text, /\p{Script=Han}/u)
    }
  })
})

test('running from an npx cache is refused for install, with the right way to install', () => {
  withHome((home) => {
    home.write(CODEX, '')
    home.write(CLAUDE, '{}')
    const untouched = home.tree()
    const packageRoot = home.at('.npm/_npx/0123abcd/node_modules/orca-gemini-bridge')
    for (const args of [[], ['--dry-run'], ['--json']]) {
      const result = home.run(['--agent', 'all', ...args], { packageRoot })
      assert.equal(result.code, 1)
      assert.match(result.text, /_npx/)
      assert.match(result.text, /npm install -g orca-gemini-bridge/)
    }
    assert.deepEqual(home.tree(), untouched)

    // Nothing temporary is written when removing, so a clean-up run through npx works.
    assert.equal(home.run(['--agent', 'codex']).code, 0)
    assert.equal(home.run(['--agent', 'codex', '--uninstall'], { packageRoot }).code, 0)
    assert.equal(home.read(CODEX), '')
  })
})

// ---------------------------------------------------------------- real processes

test('setup-hosts.mjs and the CLI: same work, old arguments, no state directory', { skip: posixOnly }, () => {
  withHome((home) => {
    // A copy without dist/, so a stale build cannot answer for the sources.
    const root = home.at('package')
    for (const entry of ['bin', 'scripts', 'src', 'skills', 'package.json']) {
      cpSync(path.join(REPO_ROOT, entry), path.join(root, entry), { recursive: true })
    }
    const sandbox = home.at('user')
    mkdirSync(path.join(sandbox, '.codex'), { recursive: true })
    const config = path.join(sandbox, '.codex', 'config.toml')
    writeFileSync(config, 'a = 1\n')
    const env = { PATH: process.env.PATH, HOME: sandbox }
    const node = (...args: string[]) => spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 20_000 })
    assert.equal(node('-p', 'require("node:os").homedir()').stdout.trim(), sandbox)
    const script = path.join(root, 'scripts', 'setup-hosts.mjs')
    const cli = path.join(root, 'bin', 'gemini-bridge')

    const before = home.tree()
    const dry = node(cli, 'setup-agent', '--agent', 'all', '--dry-run')
    assert.equal(dry.status, 0, dry.stderr)
    assert.equal(node(script, '--agent=all', '--dry-run').stdout, dry.stdout)
    assert.equal(node(script, '--help').status, 0)
    assert.equal(node(script).status, 2)
    assert.deepEqual(home.tree(), before)

    assert.equal(node(script, '--agent', 'codex').status, 0)
    assert.ok(readFileSync(config, 'utf8').includes(JSON.stringify(path.join(root, 'bin', 'gemini-bridge-mcp'))))
    assert.equal(node(script, '--agent', 'codex', '--uninstall').status, 0)
    assert.equal(readFileSync(config, 'utf8'), 'a = 1\n')
    assert.equal(existsSync(path.join(sandbox, '.local')), false, 'no state directory')
  })
})
