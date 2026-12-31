import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { collectReplies, digestGroups, mapPayloadText } from './support/task-payload-matrix.ts'

// What these two surfaces reply is public since 0.2.0. A changed digest means changed bytes: if that is
// intended (a new optional field), update the samples and digests to what the failure reports.
const golden = JSON.parse(readFileSync(new URL('fixtures/task-payload.golden.json', import.meta.url), 'utf8')) as {
  /** As released in 0.2.0, which had no `attention`. */
  digests: Record<string, string>
  samples: Record<string, unknown>
  /** The replies with an `attention`, whole. Of its steps, whose wording may change, only the number counts. */
  withAttention: { digests: Record<string, string>; samples: Record<string, unknown> }
}

const ATTENTION = /,\n( +)"attention": \{\n[\s\S]*?\n\1\}/g
const withoutAttention = (text: string) => text.replace(ATTENTION, '')
const countSteps = (text: string) =>
  text.replace(/"next_steps": \[\n([\s\S]*?)\n +\]/g, (_, steps: string) => `"next_steps": ${steps.split('\n').length}`)

const replies = collectReplies()
const mapGroups = (groups: Record<string, string[]>, change: (text: string) => string) =>
  Object.fromEntries(
    Object.entries(groups).map(([key, texts]) => [key, texts.map((text) => mapPayloadText(key, text, change))]),
  )

test('task replies of the command line and the MCP server are byte for byte unchanged, but for `attention`', async () => {
  const { groups, samples } = await replies
  // The samples first: unlike a digest, they show which line moved.
  for (const [key, sample] of Object.entries(golden.samples)) {
    assert.equal(withoutAttention(samples[key]), JSON.stringify(sample, null, 2), key)
  }
  assert.deepEqual(digestGroups(mapGroups(groups, withoutAttention)), golden.digests)
})

test('`attention` is where it was, in the replies that had one', async () => {
  const { groups, samples } = await replies
  for (const [key, sample] of Object.entries(golden.withAttention.samples)) {
    assert.deepEqual(JSON.parse(countSteps(samples[key])).attention, sample, key)
  }
  const affected = Object.fromEntries(
    Object.entries(groups).filter(([, texts]) => texts.some((text) => text.includes('attention'))),
  )
  assert.deepEqual(digestGroups(mapGroups(affected, countSteps)), golden.withAttention.digests)
})
