// Commands printed for the user must use orca-gemini-bridge: a 0.1.x source install can still own the
// short name, and that copy has no setup-agent and ignores --redact. Comments are not scanned.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// The short name followed by a subcommand, a flag or a <placeholder>. `gemini-bridge MCP` names the server.
const SHORT_COMMAND =
  /(?<![\w./-])gemini-bridge[ \t]+(?:(?:dispatch|followup|status|cancel|slots|prepare-slots|doctor|config|prune|setup-agent|help)(?![\w-])|--?[a-z]|<)/

/** Every piece of string, template and JSX text in a source file, with the line it starts on. */
function printedText(file: string): Array<{ line: number; text: string }> {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const found: Array<{ line: number; text: string }> = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
      found.push({ line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text: node.text })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

test('printed commands use orca-gemini-bridge, not the short name', () => {
  const root = fileURLToPath(new URL('../src', import.meta.url))
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((name) => /\.tsx?$/.test(name)).sort()
  const strings = files.flatMap((name) => printedText(path.join(root, name)).map((item) => ({ ...item, name })))

  assert.ok(strings.some((item) => item.text.includes('orca-gemini-bridge')), 'the scan found no source text')
  assert.deepEqual(
    strings.filter((item) => SHORT_COMMAND.test(item.text)).map((item) => `src/${item.name.replaceAll('\\', '/')}:${item.line}`),
    [],
  )
})
