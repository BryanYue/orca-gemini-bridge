// The scripts that the Web driver has ego-browser run, letter for letter, for each way to build them. What they were the
// last time is in fixtures/web-scripts.json, as digests: to move the code around may not change any of them.
//   node test/support/web-scripts.ts           says which part of which script is not as it was
//   node test/support/web-scripts.ts --write   writes the digests anew
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  buildWebDispatchScript,
  buildWebPollScript,
  buildWebStopScript,
  captureGeminiWebBaseline,
  extractGeminiWebState,
  inspectGeminiWebPage,
  isOwnConversation,
  makePromptAnchor,
  readConversationNumber,
  serializeGeminiMessageElement,
} from '../../src/drivers/gemini-web-driver.ts'
import { clearMarks, findMarked, pageTools } from '../../src/drivers/web-page.ts'

const FILE = new URL('../fixtures/web-scripts.json', import.meta.url)

/** These go to the page as they are written in the source. */
const PAGE_FUNCTIONS = {
  captureGeminiWebBaseline,
  clearMarks,
  extractGeminiWebState,
  findMarked,
  inspectGeminiWebPage,
  isOwnConversation,
  pageTools,
  readConversationNumber,
  serializeGeminiMessageElement,
}

const NAME = 'gemini-bridge-web-1'
const TAB = { pageLabel: 'p3', spaceId: 7 }
const PROMPT = '# Fog "signals"\n\n- who\'s `there`? ${x} \\n </script>\n- 雾号 🚨\u2028'
const SENT = { ...TAB, ...makePromptAnchor(PROMPT) }
const BASELINE = {
  ...SENT,
  ...{ conversation: 'c0ffee', prevCount: 2, prevLastText: 'Fog', prevBlockSignatures: ['Fog', 'Horn'], unreachableStreak: 1 },
  ending: { how: 'written' as const, text: 'Fog' },
}

/** Each option by itself, and all of them together. */
const dispatch = (more: Partial<Parameters<typeof buildWebDispatchScript>[0]> = {}) =>
  buildWebDispatchScript({ taskSpaceName: NAME, prompt: 'Fog signals', stagePath: '/tmp/r/.web-stage.json', ...more })
const record = { recordPath: '/tmp/t.json', resultPath: '/tmp/r/result.md' }
export const scripts: Record<string, Record<string, string>> = {
  dispatch: {
    'nothing else': dispatch(),
    'Task mode': dispatch({ webMode: 'task' }),
    ...Object.fromEntries((['auto', 'fast', 'thinking', 'pro'] as const).map((model) => [`model ${model}`, dispatch({ model })])),
    'model fast by other names': dispatch({ model: 'fast', modelMenuKeywords: 'fast=Swift' }),
    ...Object.fromEntries((['low', 'medium', 'high', 'xhigh'] as const).map((thinkingLevel) => [`thinking ${thinkingLevel}`, dispatch({ thinkingLevel })])),
    'in English': dispatch({ language: 'en' }),
    'in its last tab': dispatch({ tab: TAB }),
    'with a record': dispatch(record),
    'with another marker': dispatch({ marker: 'M:' }),
    'with a prompt full of signs': dispatch({ prompt: PROMPT }),
    'all of it': dispatch({
      ...{ webMode: 'task', model: 'pro', thinkingLevel: 'high', modelMenuKeywords: 'pro=Sharp', language: 'en' },
      ...{ tab: TAB, ...record, marker: 'M:', prompt: PROMPT },
    }),
  },
  poll: {
    'nothing else': buildWebPollScript(NAME),
    'in its last tab': buildWebPollScript(NAME, undefined, null, TAB),
    'with what was sent': buildWebPollScript(NAME, undefined, BASELINE),
    'all of it': buildWebPollScript(NAME, 'M:', BASELINE, TAB),
  },
  stop: {
    'nothing else': buildWebStopScript(NAME),
    'in its last tab': buildWebStopScript(NAME, undefined, null, TAB),
    'while it is being sent': buildWebStopScript(NAME, undefined, SENT),
    'with what was sent': buildWebStopScript(NAME, undefined, BASELINE),
    'all of it': buildWebStopScript(NAME, 'M:', BASELINE, TAB, 5000),
  },
}

/** A script in pieces, in order: its constants and functions, and what it does with them. Page functions only by name. */
function partsOf(script: string): Array<[name: string, text: string]> {
  let rest = script
  for (const [name, fn] of Object.entries(PAGE_FUNCTIONS)) rest = rest.replaceAll(String(fn), () => `<${name}>`)
  return rest.split(/^(?=(?:const|let|function|async function) \w|try \{)/m).map((text) => {
    const name = /^(?:const|let|function|async function) (\w+)/.exec(text)?.[1]
    return [name ?? 'what it does', text]
  })
}

interface Digests {
  /** Of a whole script, for each way to build it. */
  scripts: Record<string, string>
  /** Of one part of it, for all these ways together. The page functions are parts of their own. */
  parts: Record<string, string>
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

export function digest(all = scripts): Digests {
  const parts: Record<string, string> = Object.fromEntries(Object.entries(PAGE_FUNCTIONS).map(([name, fn]) => [name, String(fn)]))
  const whole: Record<string, string> = {}
  for (const [kind, ways] of Object.entries(all))
    for (const [way, script] of Object.entries(ways)) {
      whole[`${kind}, ${way}`] = sha256(script)
      for (const [name, text] of partsOf(script)) parts[`${kind}: ${name}`] = (parts[`${kind}: ${name}`] ?? '') + text
    }
  return { scripts: whole, parts: Object.fromEntries(Object.entries(parts).map(([name, text]) => [name, sha256(text)])) }
}

/** What is not as it was, is new, or is gone: first the parts, and then the scripts that they are in. */
export function changes(now = digest(), before: Digests = JSON.parse(readFileSync(FILE, 'utf8'))): string[] {
  return (['parts', 'scripts'] as const).flatMap((which) =>
    [...new Set([...Object.keys(before[which]), ...Object.keys(now[which])])].filter((name) => before[which][name] !== now[which][name]),
  )
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (process.argv.includes('--write')) writeFileSync(FILE, `${JSON.stringify(digest(), null, 2)}\n`)
  const found = changes()
  console.log(found.length ? `Not as they were:\n${found.map((name) => `  ${name}`).join('\n')}` : 'All scripts are as they were.')
  process.exitCode = found.length ? 1 : 0
}
