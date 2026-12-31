// Edits our own MCP entry inside the text of another tool's config file. Nothing is re-serialized: an
// edit replaces the bytes of our entry and leaves the rest as it was. Text where that cannot be
// guaranteed is refused, and the caller shows a snippet to paste by hand.

export const SERVER_NAME = 'gemini-bridge'

export interface McpEntry {
  command: string
  args: string[]
}

export interface Bilingual {
  zh: string
  en: string
}

/** Never carries text from the file: it may hold tokens. */
export class ConfigRefusal extends Error {
  readonly reason: Bilingual

  constructor(zh: string, en: string) {
    super(en)
    this.name = 'ConfigRefusal'
    this.reason = { zh, en }
  }
}

export interface ConfigFormat {
  /** Adds or updates our entry, or removes it when `entry` is null. Returns the text as is if there is nothing to do. */
  edit(text: string, entry: McpEntry | null): string
  /** What the text holds apart from our entry, in a form that can be compared. */
  rest(text: string): string
  /** Our entry alone, as a user would paste it into an empty file. */
  snippet(entry: McpEntry): string
}

/** `format.edit` with a check that the result holds exactly our entry and everything else is unchanged. */
export function editChecked(format: ConfigFormat, text: string, entry: McpEntry | null): string {
  const edited = format.edit(text, entry)
  if (format.edit(edited, entry) !== edited || format.rest(edited) !== format.rest(text)) {
    throw new ConfigRefusal('改后自查没有通过，不能保证只改自己那一段', 'the edit did not pass its own check, so other content might change')
  }
  return edited
}

type Edit = [start: number, end: number, replacement: string]

function applyEdits(text: string, edits: Edit[]): string {
  let out = ''
  let pos = 0
  for (const [start, end, replacement] of [...edits].sort((a, b) => a[0] - b[0])) {
    out += text.slice(pos, start) + replacement
    pos = end
  }
  return out + text.slice(pos)
}

const firstEol = (text: string) => /\r?\n/.exec(text)?.[0] ?? '\n'

// ---------------------------------------------------------------- JSON: mcpServers.gemini-bridge

interface JsonMember {
  key: string
  start: number
  valueStart: number
  end: number
}

interface JsonObject {
  open: number
  close: number
  members: JsonMember[]
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// The three functions below only run on text that JSON.parse has accepted.
function skipSpace(text: string, pos: number): number {
  while (/\s/.test(text.charAt(pos))) pos += 1
  return pos
}

function skipJsonValue(text: string, start: number): number {
  let depth = 0
  let pos = start
  do {
    const char = text[pos]
    if (char === '"') {
      for (pos += 1; text[pos] !== '"'; pos += 1) if (text[pos] === '\\') pos += 1
    } else if (char === '{' || char === '[') depth += 1
    else if (char === '}' || char === ']') depth -= 1
    else if (depth === 0) while (/[^\s,\]}]/.test(text.charAt(pos + 1))) pos += 1
    pos += 1
  } while (depth > 0)
  return pos
}

function readJsonObject(text: string, open: number): JsonObject {
  const members: JsonMember[] = []
  let pos = skipSpace(text, open + 1)
  while (text[pos] !== '}') {
    if (text[pos] === ',') pos = skipSpace(text, pos + 1)
    const start = pos
    const keyEnd = skipJsonValue(text, start)
    const valueStart = skipSpace(text, skipSpace(text, keyEnd) + 1)
    const end = skipJsonValue(text, valueStart)
    members.push({ key: JSON.parse(text.slice(start, keyEnd)) as string, start, valueStart, end })
    pos = skipSpace(text, end)
  }
  return { open, close: pos, members }
}

/** JSON.parse keeps the last of two equal keys; which one a tool reads is anyone's guess. */
function onlyMember(object: JsonObject, key: string): JsonMember | undefined {
  const found = object.members.filter((member) => member.key === key)
  if (found.length > 1) throw new ConfigRefusal(`键 ${key} 出现了不止一次`, `the key ${key} appears more than once`)
  return found[0]
}

function parseJsonRoot(text: string): Record<string, unknown> {
  let root: unknown
  try {
    root = JSON.parse(text.replace(/^\ufeff/, ''))
  } catch {
    // The message of a SyntaxError quotes the file.
    throw new ConfigRefusal('不是有效的 JSON', 'not valid JSON')
  }
  if (!isObject(root)) throw new ConfigRefusal('根节点不是 JSON 对象', 'the root is not a JSON object')
  if ('mcpServers' in root && !isObject(root.mcpServers)) {
    throw new ConfigRefusal('mcpServers 不是 JSON 对象', 'mcpServers is not a JSON object')
  }
  return root
}

function editJson(text: string, entry: McpEntry | null): string {
  if (!text.trim()) return entry ? `${text.startsWith('\ufeff') ? '\ufeff' : ''}${jsonSnippet(entry)}\n` : text
  parseJsonRoot(text)
  const root = readJsonObject(text, text.search(/\S/))
  const serversMember = onlyMember(root, 'mcpServers')
  const servers = serversMember && readJsonObject(text, serversMember.valueStart)
  const own = servers && onlyMember(servers, SERVER_NAME)

  if (!entry) {
    if (!servers || !own) return text
    const index = servers.members.indexOf(own)
    if (servers.members.length === 1) return applyEdits(text, [[servers.open + 1, servers.close, '']])
    // Together with the comma that ties it to a neighbour.
    return index > 0
      ? applyEdits(text, [[servers.members[index - 1].end, own.end, '']])
      : applyEdits(text, [[own.start, servers.members[1].start, '']])
  }

  // New text follows the layout of the root object: its indent and line ending, or a single line.
  const indented = /^\s*\{\r?\n([ \t]+)"/.exec(text)
  const unit = indented ? indented[1] : root.members.length > 0 ? '' : '  '
  const newline = (depth: number) => (unit ? firstEol(text) + unit.repeat(depth) : '')
  const render = (value: unknown, depth: number) => JSON.stringify(value, null, unit).replaceAll('\n', newline(depth))
  const insert = (object: JsonObject, depth: number, key: string, value: unknown): string => {
    const member = `${newline(depth)}"${key}":${unit && ' '}${render(value, depth)}`
    const last = object.members.at(-1)
    return last
      ? applyEdits(text, [[last.end, last.end, `,${member}`]])
      : applyEdits(text, [[object.open + 1, object.close, member + newline(depth - 1)]])
  }

  if (!servers) return insert(root, 1, 'mcpServers', { [SERVER_NAME]: entry })
  if (!own) return insert(servers, 2, SERVER_NAME, entry)
  const current: unknown = JSON.parse(text.slice(own.valueStart, own.end))
  // `env`, `disabled` and the like were added to our entry by the user. An entry without a command
  // (a remote server) shares nothing with ours.
  const kept = isObject(current) && typeof current.command === 'string' ? current : {}
  if (kept.command === entry.command && JSON.stringify(kept.args) === JSON.stringify(entry.args)) return text
  return applyEdits(text, [[own.valueStart, own.end, render({ ...kept, ...entry }, 2)]])
}

function restJson(text: string): string {
  if (!text.trim()) return '{}'
  const root = parseJsonRoot(text)
  const servers = root.mcpServers as Record<string, unknown> | undefined
  delete servers?.[SERVER_NAME]
  if (servers && Object.keys(servers).length === 0) delete root.mcpServers
  return JSON.stringify(root)
}

const jsonSnippet = (entry: McpEntry) => JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2)

export const JSON_CONFIG: ConfigFormat = { edit: editJson, rest: restJson, snippet: jsonSnippet }

// ---------------------------------------------------------------- TOML: [mcp_servers.gemini-bridge]

interface TomlStatement {
  kind: 'table' | 'array' | 'key'
  /** Full path, the table a key sits in included. */
  path: string[]
  /** Whole lines, the line ending included. */
  start: number
  end: number
  value?: [start: number, end: number]
}

const TOML_ESCAPE = String.raw`\\(?:[btnfr"\\]|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8})`
const TOML_STRINGS = [
  String.raw`"""(?:[^"\\\x00-\x08\x0b-\x1f\x7f]|\r\n|"{1,2}(?!")|${TOML_ESCAPE}|\\[ \t]*\r?\n)*"{3,5}`,
  String.raw`'''(?:[^'\x00-\x08\x0b-\x1f\x7f]|\r\n|'{1,2}(?!'))*'{3,5}`,
  String.raw`"(?:[^"\\\x00-\x08\x0a-\x1f\x7f]|${TOML_ESCAPE})*"`,
  String.raw`'[^'\x00-\x08\x0a-\x1f\x7f]*'`,
]
const TOML_TIME = String.raw`\d\d:\d\d:\d\d(?:\.\d+)?`
const TOML_SCALAR = [
  'true|false|[+-]?(?:inf|nan)',
  String.raw`\d{4}-\d\d-\d\d(?:[Tt ]${TOML_TIME}(?:[Zz]|[+-]\d\d:\d\d)?)?|${TOML_TIME}`,
  '0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*',
  String.raw`[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?`,
].join('|')

const TOML = {
  space: /[ \t]*/y,
  comment: /#[^\x00-\x08\x0a-\x1f\x7f]*/y,
  eol: /\r?\n/y,
  bareKey: /[A-Za-z0-9_-]+/y,
  quotedKey: new RegExp(TOML_STRINGS.slice(2).join('|'), 'y'),
  string: new RegExp(TOML_STRINGS.join('|'), 'y'),
  scalar: new RegExp(String.raw`(?:${TOML_SCALAR})(?=[\s,\]}#]|$)`, 'y'),
}

/**
 * Splits a document into its statements. It recognizes TOML 1.0 and interprets no value: all that is
 * needed is where each statement starts and ends, so that a header inside a string or an array is not
 * taken for a real one. The first thing it does not recognize ends it.
 */
function scanToml(text: string): TomlStatement[] {
  let pos = text.startsWith('\ufeff') ? 1 : 0

  const fail = (): never => {
    const line = text.slice(0, pos).split('\n').length
    throw new ConfigRefusal(`第 ${line} 行不是能确定安全处理的 TOML 写法`, `line ${line} is not TOML that can be edited safely`)
  }
  const take = (pattern: RegExp | string): string | null => {
    if (typeof pattern === 'string') {
      if (!text.startsWith(pattern, pos)) return null
      pos += pattern.length
      return pattern
    }
    pattern.lastIndex = pos
    const found = pattern.exec(text)
    if (!found) return null
    pos = pattern.lastIndex
    return found[0]
  }
  const need = (pattern: RegExp | string): string => take(pattern) ?? fail()
  const blank = (): void => {
    do {
      take(TOML.space)
      take(TOML.comment)
    } while (take(TOML.eol))
  }
  const key = (): string[] => {
    const parts: string[] = []
    do {
      take(TOML.space)
      const bare = take(TOML.bareKey)
      const raw = bare ?? need(TOML.quotedKey)
      try {
        parts.push(bare ?? (raw.startsWith("'") ? raw.slice(1, -1) : (JSON.parse(raw) as string)))
      } catch {
        fail() // an escape TOML knows and JSON does not
      }
      take(TOML.space)
    } while (take('.'))
    return parts
  }
  const list = (close: string, gap: () => void, item: () => void): void => {
    for (gap(); !take(close); gap()) {
      item()
      gap()
      if (!take(',')) {
        need(close)
        return
      }
    }
  }
  const value = (): void => {
    if (take(TOML.string) !== null) return
    if (take('[')) list(']', blank, value)
    else if (take('{')) {
      list('}', () => take(TOML.space), () => {
        key()
        need('=')
        take(TOML.space)
        value()
      })
    } else need(TOML.scalar)
  }

  const statements: TomlStatement[] = []
  let table: string[] = []
  while (pos < text.length) {
    const start = pos
    let statement: Omit<TomlStatement, 'start' | 'end'> | null = null
    take(TOML.space)
    if (take('[')) {
      const kind = take('[') ? 'array' : 'table'
      table = key()
      need(kind === 'array' ? ']]' : ']')
      statement = { kind, path: table }
    } else if (!/[#\r\n]/.test(text.charAt(pos)) && pos < text.length) {
      const path = [...table, ...key()]
      need('=')
      take(TOML.space)
      const valueStart = pos
      value()
      statement = { kind: 'key', path, value: [valueStart, pos] }
    }
    take(TOML.space)
    take(TOML.comment)
    if (pos < text.length) need(TOML.eol)
    if (statement) statements.push({ ...statement, start, end: pos })
  }
  return statements
}

const OWN_PATH = ['mcp_servers', SERVER_NAME]
const startsWith = (path: string[], prefix: string[]) => prefix.every((part, index) => path[index] === part)

/** Our table and its sub-tables, each with its header first. Refuses every other way to define our entry. */
function ownTables(text: string): TomlStatement[][] {
  const tables: TomlStatement[][] = []
  let table: string[] = []
  for (const statement of scanToml(text)) {
    if (statement.kind !== 'key') {
      table = statement.path
      if (statement.kind === 'array' && startsWith(OWN_PATH, table)) refuseForm()
      if (startsWith(table, OWN_PATH)) tables.push([statement])
    } else if (startsWith(table, OWN_PATH)) {
      tables.at(-1)?.push(statement)
    } else if (table.length === 0 ? statement.path[0] === OWN_PATH[0] : startsWith(statement.path, OWN_PATH)) {
      // Dotted keys and inline tables. A root-level `mcp_servers = {…}` cannot be extended by a header either.
      refuseForm()
    }
  }
  if (tables.filter(([header]) => header.path.length === OWN_PATH.length).length > 1) refuseForm()
  return tables
}

function refuseForm(): never {
  throw new ConfigRefusal(
    `mcp_servers 或 ${SERVER_NAME} 用了内联表、点号键、数组表或重复定义，不自动改`,
    `mcp_servers or ${SERVER_NAME} is written as an inline table, dotted key, array of tables or twice`,
  )
}

// JSON escapes are valid in a TOML basic string.
const tomlString = (value: string) => JSON.stringify(value)

/** The two timeouts are longer than Codex's own defaults: a dispatch can wait for its result. */
const tomlFields = (entry: McpEntry): Array<[name: string, value: string]> => [
  ['command', tomlString(entry.command)],
  ['args', `[${entry.args.map(tomlString).join(', ')}]`],
  ['startup_timeout_sec', '30'],
  ['tool_timeout_sec', '300'],
]

function editToml(text: string, entry: McpEntry | null): string {
  const tables = ownTables(text)
  if (!entry) {
    return applyEdits(
      text,
      tables.map((table) => {
        // The blank line ahead of the header goes too. Comments around the table stay.
        const blankLine = /(?:^|\n)([ \t]*\r?\n)$/.exec(text.slice(0, table[0].start))?.[1] ?? ''
        return [table[0].start - blankLine.length, table[table.length - 1].end, '']
      }),
    )
  }

  const statements = tables.flat()
  const named = (name: string) => statements.filter((statement) => statement.path[OWN_PATH.length] === name)
  if (named('url').length > 0) {
    throw new ConfigRefusal(`已有的 ${SERVER_NAME} 是远程服务（url），不自动改`, `the existing ${SERVER_NAME} is a remote server (url)`)
  }
  const eol = firstEol(text)
  const edits: Edit[] = []
  const missing: string[] = []
  for (const [name, value] of tomlFields(entry)) {
    const [found, ...more] = named(name)
    if (!found) missing.push(`${name} = ${value}${eol}`)
    else if (more.length > 0 || !found.value || found.path.length > OWN_PATH.length + 1) refuseForm()
    else if (text.slice(...found.value) !== value) edits.push([...found.value, value])
  }
  const header = statements.find((statement) => statement.kind === 'table' && statement.path.length === OWN_PATH.length)
  if (header) {
    if (missing.length > 0) {
      const lead = text[header.end - 1] === '\n' ? '' : eol
      edits.push([header.end, header.end, lead + missing.join('')])
    }
  } else {
    const lead = text.replace(/^\ufeff/, '') === '' ? '' : text.endsWith('\n') ? eol : eol + eol
    edits.push([text.length, text.length, `${lead}[${OWN_PATH.join('.')}]${eol}${missing.join('')}`])
  }
  return applyEdits(text, edits)
}

export const TOML_CONFIG: ConfigFormat = {
  edit: editToml,
  rest: (text) => editToml(text, null).trimEnd(),
  snippet: (entry) => editToml('', entry).trimEnd(),
}
