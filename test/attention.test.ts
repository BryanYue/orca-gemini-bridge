// What a task that needs the user says about itself. Everything here goes through what scripts, agents and people
// read, never through the wording: that lives in i18n.ts alone and may change.
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { runCli } from '../src/cli/gemini-bridge.ts'
import { createMcpHandler } from '../src/cli/mcp-server.ts'
import { saveConfig } from '../src/core/config.ts'
import { t, type BridgeLanguage } from '../src/core/i18n.ts'
import { BridgeError, BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { loadTask, saveTask } from '../src/core/store.ts'
import { buildTaskPayload } from '../src/core/task-payload.ts'
import { TARGET_KINDS, TASK_STATUSES, type TaskRecord } from '../src/core/types.ts'
import { GeminiAppDriver } from '../src/drivers/gemini-app-driver.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { FakeGeminiApp } from './support/fake-gemini-app.ts'
import { runDispatchScript, SEND_ACTIONS, type FakePageOptions } from './support/fake-gemini-page.ts'
import { withStateSandbox } from './support/sandbox.ts'
import './support/on-macos.ts'

const HAN = /[\u3400-\u9fff]/
const LANGUAGES = ['zh', 'en'] as const
const ID = '20270101-000000-abcdef'

interface Attention {
  code: string
  phase: string
  retry_safe: boolean
  next_steps: string[]
}

const record = (over: Partial<TaskRecord> = {}): TaskRecord => ({
  id: ID,
  title: 'task',
  target: 'web',
  mode: 'readonly_text',
  webMode: 'chat',
  status: 'failed',
  projectDir: null,
  mountDir: null,
  slotId: 'web-1',
  convId: null,
  convTitle: null,
  taskSpaceName: null,
  briefPath: 'brief.md',
  resultPath: 'none.md',
  model: 'auto',
  thinkingLevel: 'medium',
  workType: null,
  permissionRequested: null,
  permissionEffective: 'ask',
  permissionClamped: false,
  createdAt: 1000,
  updatedAt: 2000,
  startedAt: null,
  finishedAt: 2000,
  approvalRequiredAt: null,
  approvalPrompt: null,
  approvalReason: null,
  error: 'x',
  reason: null,
  maybeSent: false,
  workerPid: null,
  followups: [],
  resultPreview: '',
  overflowedFromApp: false,
  routedReason: 'fixture',
  ...over,
})

const asked = { id: 'fu-1', text: 'again', briefPath: 'b', resultPath: 'r', createdAt: 1500 }
const attentionOf = (task: TaskRecord, stateDir: string) =>
  buildTaskPayload(task, { surface: 'cli', includeResult: false, stateDir }).attention as Attention | undefined

/** What the command line writes while `t` runs. */
function captureCli(t: TestContext) {
  const written = { stdout: '', stderr: '' }
  for (const name of ['stdout', 'stderr'] as const) {
    // The test runner reports over stdout in binary frames; only the CLI writes strings.
    const passThrough = process[name].write.bind(process[name])
    t.mock.method(process[name], 'write', (chunk: string | Uint8Array, ...rest: []) => {
      if (typeof chunk !== 'string') return passThrough(chunk, ...rest)
      written[name] += chunk
      return true
    })
  }
  return async (...argv: string[]) => {
    written.stdout = written.stderr = ''
    return { code: await runCli(argv), ...written }
  }
}

/** An MCP server over drivers that must not be reached unless given. */
function mcp(stateDir: string, orchestrator = idleOrchestrator(stateDir)) {
  const handle = createMcpHandler({ orchestrator, stateDir, spawnPoller: () => process.pid })
  return async (name: string, args: Record<string, unknown>) => {
    const reply = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    const result = reply?.result as { isError?: boolean; content: Array<{ text: string }> } | undefined
    return { error: reply?.error as { code: number; message: string; data?: { attention?: Attention } } | undefined, result }
  }
}
const idleOrchestrator = (stateDir: string) =>
  new BridgeOrchestrator({ stateDir, appDriver: {} as never, webDriver: {} as never, sleep: async () => {} })

const REASONS = [
  'dispatch_failed',
  'maybe_sent',
  'needs_login',
  'dispatch_exception',
  'timeout',
  'approval_timeout',
  'user_cancelled',
  'worker_exited',
  'poller_spawn_failed',
  'web_unreachable',
  'slot_missing',
  'something_newer',
  null,
]

test('a task may be sent again only where it is certain that Gemini got nothing', async () => {
  await withStateSandbox(async (stateDir) => {
    for (const language of LANGUAGES) {
      saveConfig({ language }, stateDir)
      const errors = [null, 'x', t('zh').egoBrowserMissing, t('en').egoBrowserMissing]
      const safe = new Set<string>()
      const firstSteps = { safe: new Set<string>(), unsafe: new Set<string>() }
      for (const status of TASK_STATUSES)
        for (const reason of REASONS)
          for (const target of TARGET_KINDS)
            for (const startedAt of [null, 1200])
              for (const followups of [[], [asked]])
                for (const error of errors) {
                  const attention = attentionOf(record({ status, reason, target, startedAt, followups, error }), stateDir)
                  const label = JSON.stringify([status, reason, target, startedAt, followups.length, error])
                  const expected =
                    status === 'failed' || status === 'needs_approval' || (status === 'cancelled' && error !== null)
                  assert.equal(attention !== undefined, expected, label)
                  if (!attention) continue
                  assert.deepEqual(Object.keys(attention), ['code', 'phase', 'retry_safe', 'next_steps'], label)
                  assert.ok(['before_send', 'sending', 'after_send'].includes(attention.phase), label)
                  assert.equal(attention.retry_safe, attention.phase === 'before_send', label)
                  assert.ok(attention.next_steps.length > 0 && attention.next_steps.every((step) => step.trim()), label)
                  assert.equal(attention.next_steps.some((step) => HAN.test(step)), language === 'zh', label)
                  firstSteps[attention.retry_safe ? 'safe' : 'unsafe'].add(attention.next_steps[0])
                  if (attention.retry_safe) {
                    const missing = error !== null && error !== 'x'
                    const why = target === 'web' && reason === 'dispatch_failed' ? ` ${missing ? 'no browser' : error}` : ''
                    safe.add(`${status} ${reason}${reason === 'needs_login' ? '' : ` ${target}`}${why} started=${startedAt !== null && reason === 'needs_login'} asked=${followups.length > 0 && reason === 'needs_login'}`)
                  }
                }
      assert.deepEqual(
        [...safe].sort(),
        [
          'failed dispatch_failed app started=false asked=false',
          'failed dispatch_failed web no browser started=false asked=false',
          'failed needs_login started=false asked=false',
        ],
        language,
      )
      // They all open with the same sentence, that nothing was sent, and nothing else opens with it.
      assert.equal(firstSteps.safe.size, 1)
      assert.ok(!firstSteps.unsafe.has([...firstSteps.safe][0]))
    }
  })
})

for (const [name, over, code, phase] of [
  ['waiting for approval', { status: 'needs_approval', target: 'app', error: null }, 'approval_needed', 'after_send'],
  ['no ego-browser', { reason: 'dispatch_failed', error: t('en').egoBrowserMissing }, 'no_ego_browser', 'before_send'],
  ['no ego-browser, stored in Chinese', { reason: 'dispatch_failed', error: t('zh').egoBrowserMissing }, 'no_ego_browser', 'before_send'],
  ['Gemini.app did not take it', { reason: 'dispatch_failed', target: 'app' }, 'not_sent', 'before_send'],
  ['the web did not take it', { reason: 'dispatch_failed' }, 'maybe_sent', 'sending'],
  ['not signed in at the first send', { reason: 'needs_login' }, 'needs_login', 'before_send'],
  ['signed out while it ran', { reason: 'needs_login', startedAt: 1200 }, 'needs_login', 'after_send'],
  ['not signed in, some follow-up', { reason: 'needs_login', startedAt: 1200, followups: [asked] }, 'needs_login', 'sending'],
  ['the send was cut off', { reason: 'maybe_sent', maybeSent: true }, 'maybe_sent', 'sending'],
  ['the send threw', { reason: 'dispatch_exception' }, 'maybe_sent', 'sending'],
  ['a reason of a later version', { reason: 'something_newer' }, 'maybe_sent', 'sending'],
  ['the task took too long', { reason: 'timeout', startedAt: 1200 }, 'timed_out', 'after_send'],
  ['nobody approved it', { reason: 'approval_timeout', startedAt: 1200 }, 'timed_out', 'after_send'],
  ['the poller died before the task ran', { reason: 'worker_exited' }, 'tracking_lost', 'sending'],
  ['the poller died', { reason: 'worker_exited', startedAt: 1200 }, 'tracking_lost', 'after_send'],
  ['the poller died, some follow-up', { reason: 'worker_exited', startedAt: 1200, followups: [asked] }, 'tracking_lost', 'sending'],
  ['no poller', { reason: 'poller_spawn_failed', startedAt: 1200 }, 'tracking_lost', 'after_send'],
  ['the browser went away', { reason: 'web_unreachable', startedAt: 1200 }, 'tracking_lost', 'after_send'],
  ['no ego-browser any more', { reason: 'web_unreachable', startedAt: 1200, error: t('en').egoBrowserMissing }, 'tracking_lost', 'after_send'],
  ['the slot is gone', { reason: 'slot_missing', startedAt: 1200 }, 'tracking_lost', 'after_send'],
  ['cancelled, but it may go on', { status: 'cancelled', reason: 'user_cancelled', startedAt: 1200 }, 'stop_unconfirmed', 'after_send'],
] as Array<[string, Partial<TaskRecord>, string, string]>) {
  test(`${name}: ${code}, ${phase}`, async () => {
    await withStateSandbox(async (stateDir) => {
      const attention = attentionOf(record(over), stateDir)
      assert.deepEqual([attention?.code, attention?.phase], [code, phase])
      // Only a slot that is held for the user has to be released.
      const releases = attention!.next_steps.some((step) => step.includes('slots --release web-1'))
      assert.equal(releases, over.reason === 'maybe_sent' || code === 'stop_unconfirmed')
    })
  })
}

test('a follow-up that went well leaves nothing behind, although maybeSent stays set', async () => {
  await withStateSandbox(async (stateDir) => {
    const done = record({ status: 'done', error: null, maybeSent: true, followups: [asked] })
    assert.equal('attention' in buildTaskPayload(done, { surface: 'cli', includeResult: false, stateDir }), false)
  })
})

/** The real web driver and orchestrator; only the page in the browser is made up. */
async function sendToPage(stateDir: string, options: FakePageOptions) {
  let actions: string[] = []
  const webDriver = new GeminiWebDriver({
    runner: {
      runScript: async (script) => {
        const run = { log: [] as string[], lines: [] as string[] }
        await runDispatchScript(script, options, run)
        actions = run.log.filter((entry) => SEND_ACTIONS.includes(entry))
        return { ok: true, stdout: run.lines.join('\n'), stderr: '' }
      },
    },
  })
  const orch = new BridgeOrchestrator({ stateDir, webDriver, appDriver: {} as never, sleep: async () => {} })
  const task = await orch.startTask({ briefText: 'plain text task', target: 'web' })
  return { task, actions }
}

test('whatever goes wrong on the page, a task that pressed Send or Enter is not safe to send again', async () => {
  const both = [true, false]
  let sentButReportedAsNotSent = 0
  let failures = 0
  for (const composerFound of both)
    for (const fillWorks of both)
      for (const sendFound of both)
        for (const clickWorks of both)
          for (const enterWorks of both)
            for (const dialog of both)
              for (const missedProbes of [0, null]) {
                await withStateSandbox(async (stateDir) => {
                  const options = { composerFound, fillWorks, sendFound, clickWorks, enterWorks, dialog, missedProbes }
                  const { task, actions } = await sendToPage(stateDir, options)
                  if (task.status !== 'failed') return
                  failures += 1
                  const attention = attentionOf(task, stateDir)!
                  if (actions.length > 0) assert.equal(attention.retry_safe, false, JSON.stringify(options))
                  if (actions.length > 0 && task.reason === 'dispatch_failed') sentButReportedAsNotSent += 1
                })
              }
  assert.ok(failures > 0)
  // The reason a web dispatch_failed is never trusted: a dialog that opens after the click. See the driver.
  assert.ok(sentButReportedAsNotSent > 0)
})

test('Gemini.app: safe to send again only while Send was not pressed', async () => {
  for (const [what, press] of [
    ['cannot be opened', null],
    ['takes the click badly', { ok: false, error: 'timed out' }],
    ['shows no change', { ok: true }],
  ] as const) {
    await withStateSandbox(async (stateDir) => {
      const projectDir = path.join(stateDir, 'project')
      mkdirSync(projectDir)
      const app = new FakeGeminiApp()
      const [click, setValue] = [app.click.bind(app), app.setValue.bind(app)]
      let typed = false
      app.setValue = async (...args) => {
        if (!press) return { ok: false, error: 'no input box' }
        typed = true
        return setValue(...args)
      }
      app.click = async (...args) => (typed && press ? press : click(...args))
      const orch = new BridgeOrchestrator({
        stateDir,
        sleep: async () => {},
        appDriver: new GeminiAppDriver({ computer: app, sleep: app.sleep, stateDir }),
        webDriver: {} as never,
      })
      const task = await orch.startTask({ briefText: 'task', projectDir, target: 'app' })
      assert.equal(task.status, 'failed', what)
      assert.equal(attentionOf(task, stateDir)!.retry_safe, press === null, what)
    })
  }
})

test('dispatch and follow-up errors say whether anything was sent, other errors do not', async (tc) => {
  const cli = captureCli(tc)
  await withStateSandbox(async (stateDir) => {
    saveConfig({ maxWebSlots: 1, queueTimeoutSec: 0.01 }, stateDir)
    saveTask(record({ status: 'running', reason: null, error: null, startedAt: 1200, workerPid: process.pid }), stateDir)
    const call = mcp(stateDir)
    const thrown = { task: new BridgeError('busy', 'b') as Error }
    // Thrown by the orchestrator, so that every code comes from where it is really thrown: after the call began.
    for (const method of ['startTask', 'startFollowup'] as const) {
      tc.mock.method(BridgeOrchestrator.prototype, method, async () => {
        throw thrown.task
      })
    }
    const refusals = ['invalid_params', 'missing_dir', 'invalid_dir', 'dir_not_found', 'blocked_dir', 'web_disabled',
      'app_unsupported', 'task_not_found', 'invalid_state']
    for (const [error, code, phase] of [
      [new BridgeError('busy', 'b'), 'busy', 'before_send'],
      [new BridgeError('task_busy', 'b'), 'busy', 'before_send'],
      ...refusals.map((refusal) => [new BridgeError(refusal, 'r'), 'rejected', 'before_send']),
      [new BridgeError('something_newer', 'n'), 'maybe_sent', 'sending'],
      [new Error('boom'), 'maybe_sent', 'sending'],
    ] as Array<[Error, string, string]>) {
      thrown.task = error
      for (const argv of [['dispatch', '--brief-text', 'x', '--target', 'web'], ['followup', '--task-id', ID, '--text', 'x']]) {
        const label = `${argv[0]} ${(error as BridgeError).code ?? error.message}`
        const json = JSON.parse((await cli(...argv, '--json')).stdout)
        assert.deepEqual([json.ok, json.error], [false, error.message], label)
        const { attention } = json
        assert.deepEqual([attention?.code, attention?.phase, attention?.retry_safe], [code, phase, phase === 'before_send'], label)
        // No task, so no slot to release.
        assert.ok(!attention.next_steps.join().includes('--release'), label)

        const steps: string[] = attention.next_steps
        const text = await cli(...argv)
        assert.equal(text.stdout, '', label)
        const [first, ...rest] = text.stderr.trimEnd().split('\n')
        assert.ok(first.endsWith(`: ${error.message}`), label)
        if (code === 'rejected') assert.deepEqual(rest, [], label)
        else for (const step of steps) assert.ok(rest.some((line) => line.endsWith(step)), `${label}: ${step}`)

        const reply = await call(argv[0], argv[0] === 'dispatch' ? { brief: 'x', target: 'web' } : { task_id: ID, text: 'x' })
        if ((error as BridgeError).code === 'invalid_params') {
          assert.deepEqual([reply.error?.code, reply.error?.message], [-32602, error.message])
          assert.deepEqual(reply.error?.data?.attention, attention, label)
        } else {
          assert.equal(reply.result?.isError, true, label)
          const said = reply.result!.content[0].text.split('\n')
          assert.ok(said[0].endsWith(`: ${error.message}`), label)
          for (const step of steps) assert.ok(said.slice(1).some((line) => line.endsWith(step)), `${label}: ${step}`)
        }
      }
    }
    // A wait that meets a new round, see wait.test.ts for how it gets there.
    const waitForRound = BridgeOrchestrator.prototype.waitForRound
    tc.mock.method(BridgeOrchestrator.prototype, 'waitForRound', async function (this: BridgeOrchestrator, id: string) {
      if (id === ID) throw new BridgeError('new_round', 'n')
      return waitForRound.call(this, id)
    })
    for (const argv of [
      ['status', '--task-id', 'nope'],
      ['wait', '--task-id', 'nope'],
      ['wait', '--task-id', ID],
      ['wait'],
      ['cancel', '--task-id', 'nope'],
      ['slots', '--release', 'nope'],
      ['nope'],
    ]) {
      const json = JSON.parse((await cli(...argv, '--json')).stdout)
      assert.deepEqual(Object.keys(json), ['ok', 'code', 'error'], argv.join(' '))
      assert.equal((await cli(...argv)).stderr.trimEnd().split('\n').length, 1, argv.join(' '))
    }
    for (const [name, args] of [
      ['status', { task_id: 'nope' }],
      ['status', { task_id: 'nope', wait_seconds: 5 }],
      ['cancel', { task_id: 'nope' }],
    ] as const) {
      const { result } = await call(name, args)
      assert.equal(result!.isError, true, name)
      assert.ok(!result!.content[0].text.includes('\n'), name)
    }
    assert.deepEqual((await call('status', { task_id: ID, wait_seconds: 5 })).result, {
      isError: true,
      content: [{ type: 'text', text: '[new_round] n' }],
    })
    for (const [name, args] of [['cancel', {}], ['status', { wait_seconds: 5 }]] as const) {
      assert.deepEqual(Object.keys((await call(name, args)).error!), ['code', 'message'], name)
    }
  })
})

test('an error before anything was tried is a refusal, one after the task was sent never is', async (tc) => {
  const cli = captureCli(tc)
  await withStateSandbox(async (stateDir) => {
    // The brief cannot be read: an internal_error, but nothing had begun.
    const unread = JSON.parse((await cli('dispatch', '--brief', path.join(stateDir, 'none.md'), '--json')).stdout)
    assert.deepEqual([unread.code, unread.attention?.code, unread.attention?.retry_safe], ['internal_error', 'rejected', true])

    // The task was sent, then its record is gone: the same code as for an unknown task, which is a refusal.
    const sent = record({ status: 'running', reason: null, error: null, startedAt: 1200 })
    saveTask(sent, stateDir)
    tc.mock.method(BridgeOrchestrator.prototype, 'startTask', async () => sent)
    tc.mock.method(BridgeOrchestrator.prototype, 'startFollowup', async () => sent)
    tc.mock.method(BridgeOrchestrator.prototype, 'waitForTask', async () => {
      throw new BridgeError('task_not_found', 'gone')
    })
    const call = mcp(stateDir)
    for (const [argv, args] of [
      [['dispatch', '--brief-text', 'x', '--target', 'web'], { brief: 'x', target: 'web' }],
      [['followup', '--task-id', ID, '--text', 'x'], { task_id: ID, text: 'x' }],
    ] as const) {
      saveTask(sent, stateDir)
      const json = JSON.parse((await cli(...argv, '--json')).stdout)
      assert.deepEqual([json.code, json.attention?.code, json.attention?.retry_safe], ['task_not_found', 'maybe_sent', false])
      saveTask(sent, stateDir)
      const said = (await call(argv[0], args)).result!.content[0].text
      for (const step of json.attention.next_steps) assert.ok(said.includes(step), said)
    }
  })
})

test('a mistyped option prints the one line it always did', async (tc) => {
  const cli = captureCli(tc)
  await withStateSandbox(async () => {
    for (const [argv, line] of [
      [['dispatch', '--brief-text', 'x', '--target', 'x'], '错误 [invalid_params]: 非法 target: x（可选 auto|app|web）'],
      [['dispatch', '--brief-text', 'x', '--effort', 'x'], '错误 [invalid_params]: 非法 effort: x（可选 low|medium|high|xhigh）'],
      [['dispatch', '--brief-text', 'x', '--target'], '错误 [invalid_params]: 参数 --target 缺少取值'],
      [['dispatch', '--target', 'web'], '错误 [invalid_params]: 任务内容不能为空'],
      [['followup'], '错误 [invalid_params]: followup 需要 --task-id'],
      [['cancel'], '错误 [invalid_params]: cancel 需要 --task-id'],
      [['config', '--set-language', 'fr'], '错误 [invalid_params]: 非法语言：fr（可选 zh|en）'],
    ] as const) {
      assert.deepEqual(await cli(...argv), { code: 2, stdout: '', stderr: `${line}\n` }, argv.join(' '))
    }
  })
})

for (const language of LANGUAGES) {
  test(`plain output, ${language}: the error, then what to do, on every command that shows a task`, async (tc) => {
    const run = captureCli(tc)
    const shown: string[] = []
    const cli = async (...argv: string[]) => {
      const out = await run(...argv)
      shown.push(out.stdout, out.stderr)
      return out
    }
    await withStateSandbox(async (stateDir) => {
      saveConfig({ language }, stateDir)
      let task = record({ reason: 'timeout', startedAt: 1200, error: 'it took too long' })
      for (const method of ['startTask', 'startFollowup', 'cancel'] as const) {
        tc.mock.method(BridgeOrchestrator.prototype, method, async () => task)
      }
      const inOrder = (text: string, parts: string[]) => {
        let at = -1
        for (const part of parts) {
          const next = text.indexOf(part, at + 1)
          assert.ok(next > at, `"${part}" is missing or out of place in:\n${text}`)
          at = next
        }
      }
      saveTask(task, stateDir)
      const steps = attentionOf(task, stateDir)!.next_steps
      for (const argv of [['dispatch', '--brief-text', 'x', '--target', 'web'], ['followup', '--task-id', ID, '--text', 'x']]) {
        const out = await cli(...argv)
        inOrder(out.stderr, [task.error!, ...steps])
        // Scripts may read these two lines, so nothing joins them.
        assert.equal(out.stdout.trimEnd().split('\n').length, 2, out.stdout)
        assert.equal(out.code, 1)
      }
      /** Both print the same task; only their exit codes differ. */
      const both = async (parts: string[], waitCode: number) => {
        for (const [command, code] of [['status', 0], ['wait', waitCode]] as const) {
          const out = await cli(command, '--task-id', ID)
          inOrder(out.stdout, parts)
          assert.deepEqual([out.code, out.stderr], [code, ''], command)
          const json = JSON.parse((await run(command, '--task-id', ID, '--json')).stdout)
          assert.deepEqual(json.attention, attentionOf(task, stateDir), command)
        }
      }
      await both([task.error!, ...steps, 'result: '], 1)

      task = record({ status: 'needs_approval', target: 'app', slotId: 'app-1', error: null, approvalPrompt: 'npm test' })
      saveTask(task, stateDir)
      const waiting = attentionOf(task, stateDir)!.next_steps
      await both(['npm test', ...waiting, 'result: '], 3)
      inOrder((await cli('dispatch', '--brief-text', 'x', '--target', 'web')).stderr, waiting)

      task = record({ status: 'cancelled', reason: 'user_cancelled', error: 'not sure it stopped' })
      saveTask(task, stateDir)
      const stopping = [task.error!, ...attentionOf(task, stateDir)!.next_steps]
      await both(stopping, 4)
      inOrder((await cli('cancel', '--task-id', ID)).stdout, stopping)

      task = record({ status: 'done', error: null, resultPath: 'r.md' })
      saveTask(task, stateDir)
      for (const command of ['status', 'wait']) {
        assert.equal((await cli(command, '--task-id', ID)).stdout.trimEnd().split('\n').length, 2, command)
      }

      // Nobody is told whether it may be repeated: next to a mistyped option "safe" would mislead.
      assert.ok(!/retry_safe|before_send|after_send|sending/.test(shown.join('')))
    })
  })
}

test('a list carries the attention of the tasks that need it, and the records on disk stay as they are', async (tc) => {
  const cli = captureCli(tc)
  await withStateSandbox(async (stateDir) => {
    const ids = ['a', 'b', 'c'].map((end) => `20270101-000000-00000${end}`)
    saveTask(record({ id: ids[0], reason: 'timeout' }), stateDir)
    saveTask(record({ id: ids[1], status: 'done', error: null }), stateDir)
    saveTask(record({ id: ids[2], status: 'needs_approval', target: 'app', slotId: 'app-1', error: null }), stateDir)
    const tasksDir = path.join(stateDir, 'tasks')
    const onDisk = () => readdirSync(tasksDir).sort().map((name) => [name, readFileSync(path.join(tasksDir, name), 'utf8')])
    const before = onDisk()
    assert.ok(!JSON.stringify(before).includes('attention'))

    const call = mcp(stateDir)
    for (const language of LANGUAGES) {
      saveConfig({ language }, stateDir)
      for (const reply of [
        (await cli('status', '--all', '--json')).stdout,
        (await call('status', { all: true })).result!.content[0].text,
      ]) {
        const tasks = JSON.parse(reply).tasks as Array<{ id: string; attention?: Attention }>
        const [failed, done, waiting] = ids.map((id) => tasks.find((task) => task.id === id)!)
        assert.deepEqual([failed.attention?.code, waiting.attention?.code], ['timed_out', 'approval_needed'])
        assert.equal('attention' in done, false)
        assert.equal(HAN.test(failed.attention!.next_steps.join()), language === 'zh')
      }
    }
    const active = JSON.parse((await cli('status', '--json')).stdout).tasks
    assert.deepEqual(active.map((task: { id: string }) => task.id), [ids[2]])

    // A task that is written again after it was shown must not carry it either.
    for (const id of ids) {
      await cli('status', '--task-id', id, '--json')
      await call('status', { task_id: id })
    }
    assert.deepEqual(onDisk(), before)
    for (const id of ids) assert.equal('attention' in loadTask(id, stateDir)!, false)
  })
})

test('an error stored in Chinese stays as it is in English, below steps in English', async (tc) => {
  const cli = captureCli(tc)
  await withStateSandbox(async (stateDir) => {
    const old = '任务执行超过 45 分钟，已停止并返回当前进度'
    saveTask(record({ reason: 'timeout', startedAt: 1200, error: old }), stateDir)
    const file = path.join(stateDir, 'tasks', `${ID}.json`)
    const before = readFileSync(file, 'utf8')
    for (const language of LANGUAGES as readonly BridgeLanguage[]) {
      saveConfig({ language }, stateDir)
      const json = JSON.parse((await cli('status', '--task-id', ID, '--json')).stdout)
      assert.equal(json.error, old)
      assert.equal(HAN.test(json.attention.next_steps.join()), language === 'zh')
    }
    assert.equal(readFileSync(file, 'utf8'), before)
  })
})
