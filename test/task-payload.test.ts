import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { collectReplies, digestGroups } from './support/task-payload-matrix.ts'

// What these two surfaces reply is public since 0.2.0. A changed digest means changed bytes: if that is
// intended (a new optional field), update the samples and digests to what the failure reports.
const golden = JSON.parse(readFileSync(new URL('fixtures/task-payload.golden.json', import.meta.url), 'utf8')) as {
  digests: Record<string, string>
  samples: Record<string, unknown>
}

test('task replies of the command line and the MCP server are byte for byte unchanged', async () => {
  const { groups, samples } = await collectReplies()
  // The samples first: unlike a digest, they show which line moved.
  for (const [key, sample] of Object.entries(golden.samples)) {
    assert.equal(samples[key], JSON.stringify(sample, null, 2), key)
  }
  assert.deepEqual(digestGroups(groups), golden.digests)
})
