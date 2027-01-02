// What the Web driver has ego-browser run may only change on purpose, and then it has to be seen which part did.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isOwnConversation } from '../src/drivers/gemini-web-driver.ts'
import { changes, digest, scripts } from './support/web-scripts.ts'

// Node has spaces where the types were, and the digests are of that. `orca plugin test` leaves those spaces out as well,
// so there the page functions are written differently, and only what is around them can be compared: its names have a colon.
const isWholeTextComparable = / {2,}\)/.test(String(isOwnConversation))

test('the scripts that run on the page are, letter for letter, what they were', () => {
  const found = changes().filter((name) => isWholeTextComparable || name.includes(':'))
  assert.deepEqual(found, [], `if they were meant to change: node test/support/web-scripts.ts --write\n  ${found.join('\n  ')}`)
})

test('a script that has changed is found by the part that did', () => {
  const edit = (from: string, to: string) => {
    const edited = structuredClone(scripts)
    for (const ways of Object.values(edited))
      for (const [way, script] of Object.entries(ways)) ways[way] = script.replace(from, () => to)
    return changes(digest(edited), digest())
  }
  const [dispatch, stop] = ['dispatch', 'stop'].map((kind) => Object.keys(scripts[kind]).map((way) => `${kind}, ${way}`))
  assert.deepEqual(edit('sendStarted = true;', 'sendStarted = true; '), ['dispatch: markSending', ...dispatch])
  assert.deepEqual(edit('await wait(400)', 'await wait(401)'), ['stop: what it does', ...stop])
  assert.deepEqual(edit('const WEB_MODE = "task"', 'const WEB_MODE = "chat"'), ['dispatch: WEB_MODE', 'dispatch, Task mode', 'dispatch, all of it'])
})
