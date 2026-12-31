import type { TestContext } from 'node:test'
import { runCli } from '../../src/cli/gemini-bridge.ts'
import type { createMcpHandler } from '../../src/cli/mcp-server.ts'

/** Han characters and the full-width punctuation a half translated line would leave behind. */
export const CHINESE = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u

/** Runs a command in this process and returns what it wrote, stdout before stderr. */
export async function runQuietly(t: TestContext, argv: string[]): Promise<{ code: number; text: string }> {
  const written = { stdout: '', stderr: '' }
  const mocks = (['stdout', 'stderr'] as const).map((name) => {
    // The test runner reports over stdout in binary frames; only the CLI writes strings.
    const passThrough = process[name].write.bind(process[name])
    return t.mock.method(process[name], 'write', (chunk: string | Uint8Array, ...rest: []) => {
      if (typeof chunk !== 'string') return passThrough(chunk, ...rest)
      written[name] += chunk
      return true
    })
  })
  try {
    const code = await runCli(argv)
    return { code, text: written.stdout + written.stderr }
  } finally {
    for (const mocked of mocks) mocked.mock.restore()
  }
}

/** What a client gets to see: the error message, the text of the tool, or else the whole result. */
export async function askServer(
  handle: ReturnType<typeof createMcpHandler>,
  method: string,
  params: Record<string, unknown> = {},
): Promise<string> {
  const reply = await handle({ jsonrpc: '2.0', id: 1, method, params })
  const result = reply!.result as { content?: { text: string }[] } | undefined
  return reply!.error?.message ?? result!.content?.[0].text ?? JSON.stringify(result)
}
