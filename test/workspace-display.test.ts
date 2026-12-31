import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { runCli } from '../src/cli/gemini-bridge.ts'
import { createMcpHandler } from '../src/cli/mcp-server.ts'
import { saveConfig } from '../src/core/config.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { loadTask, saveTask } from '../src/core/store.ts'
import type { TargetKind, TaskRecord, TaskStatus } from '../src/core/types.ts'
import { withStateSandbox } from './support/sandbox.ts'
import { storedTask } from './support/task-record.ts'

const SENTENCES = {
  zh: {
    true: '任务期间，这个目录的 Git 工作区有改动。',
    false: '任务期间，这个目录的 Git 工作区没有改动。',
  },
  en: {
    true: 'The Git working tree changed while this task ran.',
    false: 'The Git working tree did not change while this task ran.',
  },
} as const

const seen = (changed: boolean | null) => ({ workspace: { before: 'abc', changed } })

/** What the command line writes to stdout for `argv`. */
async function cli(argv: string[]): Promise<string> {
  let written = ''
  const write = process.stdout.write.bind(process.stdout)
  // The test runner reports over stdout in binary frames; only the CLI writes strings.
  const mocked = mock.method(process.stdout, 'write', (chunk: string | Uint8Array, ...rest: never[]) => {
    if (typeof chunk !== 'string') return write(chunk, ...rest)
    written += chunk
    return true
  })
  try {
    await runCli(argv)
    return written
  } finally {
    mocked.mock.restore()
  }
}

async function replies(stateDir: string, task: TaskRecord): Promise<Record<string, unknown>[]> {
  saveTask(task, stateDir)
  const orchestrator = new BridgeOrchestrator({ stateDir, appDriver: {} as never, webDriver: {} as never })
  const handle = createMcpHandler({ orchestrator, stateDir, spawnPoller: () => process.pid })
  const mcp = await handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'status', arguments: { task_id: task.id } },
  })
  const { text } = (mcp!.result as { content: { text: string }[] }).content[0]
  return [JSON.parse(await cli(['status', '--task-id', task.id, '--json'])), JSON.parse(text)]
}

/** `undefined` is a reply without the field. */
const REPLIES: [string, TargetKind, TaskStatus, Partial<TaskRecord>, boolean | null | undefined][] = [
  ['an App task that changed something', 'app', 'done', seen(true), true],
  ['an App task that changed nothing', 'app', 'done', seen(false), false],
  ['an App task that cannot tell', 'app', 'cancelled', seen(null), null],
  ['an App task from before the upgrade', 'app', 'failed', {}, null],
  ['a queued App task', 'app', 'queued', {}, undefined],
  ['a running App task', 'app', 'running', seen(null), undefined],
  ['an App task waiting for approval', 'app', 'needs_approval', seen(null), undefined],
  ['a finished web task', 'web', 'done', {}, undefined],
  ['a failed web task', 'web', 'failed', {}, undefined],
]

for (const [name, target, status, over, expected] of REPLIES) {
  test(`--json and MCP, ${name} → ${expected === undefined ? 'no field' : expected}`, async () => {
    await withStateSandbox(async (stateDir) => {
      for (const reply of await replies(stateDir, storedTask(stateDir, target, status, over))) {
        assert.equal('workspace_changed' in reply, expected !== undefined, JSON.stringify(reply))
        assert.equal(reply.workspace_changed, expected)
      }
    })
  })
}

test('the task list says what the single reply says, and keeps the hash to the record on disk', async () => {
  await withStateSandbox(async (stateDir) => {
    const tasks = REPLIES.map(([, target, status, over], i) =>
      storedTask(stateDir, target, status, { ...over, id: `t-${i}` }),
    )
    for (const task of tasks) saveTask(task, stateDir)
    const orchestrator = new BridgeOrchestrator({ stateDir, appDriver: {} as never, webDriver: {} as never })
    const handle = createMcpHandler({ orchestrator, stateDir, spawnPoller: () => process.pid })
    const mcp = async (args: Record<string, unknown>) => {
      const reply = await handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'status', arguments: args },
      })
      return (reply!.result as { content: { text: string }[] }).content[0].text
    }
    const lists = [
      { all: true, texts: [await cli(['status', '--all', '--json']), await mcp({ all: true })] },
      { all: false, texts: [await cli(['status', '--json']), await mcp({})] },
    ]
    for (const { all, texts } of lists) {
      for (const text of texts) {
        const listed = (JSON.parse(text) as { tasks: Record<string, unknown>[] }).tasks
        assert.equal(listed.length, all ? REPLIES.length : 3)
        for (const entry of listed) {
          const [name, , , , expected] = REPLIES[Number(String(entry.id).slice(2))]
          assert.equal('workspace' in entry, false, name)
          assert.equal('workspace_changed' in entry, expected !== undefined, name)
          assert.equal(entry.workspace_changed, expected, name)
          // What the list adds for tasks that need the user is still there.
          assert.equal('attention' in entry, entry.status === 'failed' || entry.status === 'needs_approval' || entry.status === 'cancelled' && Boolean(entry.error), name)
        }
      }
    }
    for (const task of tasks) assert.deepEqual(loadTask(task.id, stateDir)!.workspace, task.workspace, task.id)
  })
})

for (const command of ['status', 'wait']) {
  test(`${command}: the sentence comes after the error and what to do, before the result path`, async () => {
    await withStateSandbox(async (stateDir) => {
      const task = storedTask(stateDir, 'app', 'failed', { ...seen(true), reason: 'timeout', error: 'timed out' })
      saveTask(task, stateDir)
      const lines = (await cli([command, '--task-id', task.id])).trimEnd().split('\n')
      const at = lines.indexOf(SENTENCES.zh.true)
      assert.ok(at > lines.indexOf('timed out') + 1, lines.join('\n'))
      assert.match(lines[at - 1], /^ {2}- /)
      assert.equal(lines[at + 1], `result: ${task.resultPath}`)
      assert.equal(lines.length, at + 2)
    })
  })
}

for (const language of ['zh', 'en'] as const) {
  for (const changed of [true, false, null]) {
    test(`status and wait, ${language}, changed ${changed}`, async () => {
      await withStateSandbox(async (stateDir) => {
        saveConfig({ language }, stateDir)
        const task = storedTask(stateDir, 'app', 'done', seen(changed))
        saveTask(task, stateDir)
        for (const command of ['status', 'wait']) {
          const lines = (await cli([command, '--task-id', task.id])).split('\n')
          const said = Object.values(SENTENCES).flatMap((s) => Object.values(s) as string[])
          assert.deepEqual(
            lines.filter((line) => said.includes(line)),
            changed === null ? [] : [SENTENCES[language][`${changed}`]],
            `${command}: ${lines.join('\n')}`,
          )
        }
      })
    })
  }
}
