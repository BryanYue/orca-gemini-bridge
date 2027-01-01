// Whether a web send that failed had been pressed, as the task record tells it. The script, the web driver and
// the orchestrator are the real ones; only the page in the browser is made up.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { saveConfig } from '../src/core/config.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { buildSnapshot, loadSlots, loadTask, saveTask } from '../src/core/store.ts'
import { buildTaskListPayload, buildTaskPayload } from '../src/core/task-payload.ts'
import type { TaskAttention } from '../src/core/attention.ts'
import type { TaskRecord } from '../src/core/types.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { runDispatchScript, SEND_ACTIONS, type FakePageOptions } from './support/fake-gemini-page.ts'
import { withStateSandbox } from './support/sandbox.ts'

type Printed = { ok: boolean; stdout: string; stderr: string }
/** What the browser does with one dispatch script: play it on this page, or anything else. */
type Round = FakePageOptions | ((play: (page: FakePageOptions) => Promise<Printed>, stagePath: string) => Promise<Printed>)

const printed = (result: object): Printed => ({ ok: true, stdout: `__GEMINI_BRIDGE_JSON__:${JSON.stringify(result)}`, stderr: '' })
const answered: Round = async () => printed({ ok: true, done: true, responseText: 'first answer' })
const throwAtCut = () => {
  throw new Error('page gone')
}

function bridge(stateDir: string, rounds: Round[], stopped = true) {
  saveConfig({ maxWebSlots: 1, queueTimeoutSec: 0.01 }, stateDir)
  /** Per script that was played: how it sent. */
  const sends: string[][] = []
  const webDriver = new GeminiWebDriver({
    sleep: async () => {},
    runner: {
      runScript: async (script) => {
        const stagePath = script.match(/^const STAGE_PATH = (".*");$/m)?.[1]
        if (!stagePath) return printed({ stopped })
        const play = async (page: FakePageOptions) => {
          const run = { log: [] as string[], lines: [] as string[] }
          await runDispatchScript(script, page, run)
          sends.push(run.log.filter((entry) => SEND_ACTIONS.includes(entry)))
          return { ok: true, stdout: run.lines.join('\n'), stderr: '' }
        }
        const round = rounds.shift()!
        return typeof round === 'function' ? round(play, JSON.parse(stagePath) as string) : play(round)
      },
    },
  })
  const orch = new BridgeOrchestrator({ stateDir, webDriver, appDriver: {} as never, sleep: async () => {} })
  return {
    orch,
    sends,
    start: (mode?: 'web_task') => orch.startTask({ briefText: 'plain text task', target: 'web', mode }),
    ask: (taskId: string) => orch.startFollowup({ taskId, text: 'again' }),
  }
}

/** What is stored about the task and its slot, and what users are told. */
function verdict(stateDir: string, id: string) {
  const task = loadTask(id, stateDir)!
  const attention = buildTaskPayload(task, { surface: 'cli', includeResult: false, stateDir }).attention as TaskAttention | undefined
  return {
    reason: task.reason,
    maybeSent: task.maybeSent,
    notSent: task.notSent,
    code: attention?.code,
    phase: attention?.phase,
    retry_safe: attention?.retry_safe,
    slot: loadSlots(stateDir).find((slot) => slot.id === 'web-1')!.status,
  }
}
const MAYBE_SENT = {
  reason: 'maybe_sent', maybeSent: true, notSent: undefined,
  code: 'maybe_sent', phase: 'sending', retry_safe: false, slot: 'error',
}
const NOT_SENT = {
  reason: 'dispatch_failed', maybeSent: false, notSent: true,
  code: 'not_sent', phase: 'before_send', retry_safe: true, slot: 'idle',
}
/** No trace of a send, and no proof that there was none. */
const NOT_KNOWN = { ...MAYBE_SENT, reason: 'dispatch_failed', maybeSent: false, slot: 'idle' }

test('whatever goes wrong on the page, the task says whether Send or Enter had been pressed', async () => {
  const both = [true, false]
  const seen = { pressed: 0, tried: 0, untouched: 0 }
  for (const composerFound of both)
    for (const fillWorks of both)
      for (const sendFound of both)
        for (const clickWorks of both)
          for (const enterWorks of both)
            for (const dialog of both)
              for (const missedProbes of [0, null]) {
                await withStateSandbox(async (stateDir) => {
                  const page = { composerFound, fillWorks, sendFound, clickWorks, enterWorks, dialog, missedProbes }
                  const env = bridge(stateDir, [page])
                  const task = await env.start()
                  if (task.status !== 'failed') return
                  // Without a Send button it is Enter that gets pressed, unless a dialog is in the way.
                  const tried = composerFound && fillWorks && (sendFound || !dialog)
                  const pressed = env.sends[0].length > 0
                  assert.ok(tried || !pressed)
                  seen[pressed ? 'pressed' : tried ? 'tried' : 'untouched'] += 1
                  assert.deepEqual(verdict(stateDir, task.id), tried ? MAYBE_SENT : NOT_SENT, JSON.stringify(page))
                })
              }
  assert.ok(seen.pressed > 0 && seen.tried > 0 && seen.untouched > 0, JSON.stringify(seen))
})

test('a dialog that opens after the click: maybe sent, and the error only says what happened', async () => {
  await withStateSandbox(async (stateDir) => {
    const env = bridge(stateDir, [{ dialog: true, missedProbes: null }])
    const task = await env.start()
    assert.deepEqual([env.sends, verdict(stateDir, task.id)], [[['click']], MAYBE_SENT])
    assert.match(task.error!, /点了发送之后，网页弹出了对话框 \[diag: /)
    assert.doesNotMatch(task.error!, /重试/)
  })
  // One that was in the way before anything was pressed has its own words.
  await withStateSandbox(async (stateDir) => {
    const task = await bridge(stateDir, [{ dialog: true, sendFound: false }]).start()
    assert.match(task.error!, /^网页弹出了对话框 \[diag: /)
  })
})

for (const [name, round, mode] of [
  ['there is no input box', { composerFound: false }],
  ['the text cannot be entered', { fillWorks: false }],
  ['a dialog is open and there is no Send button', { sendFound: false, dialog: true }],
  ['Task mode cannot be turned on', {}, 'web_task'],
  ['the page breaks before the text is entered', { cutAt: 'before_fill', onCut: throwAtCut }],
  // A directory in its place makes the write fail.
  ['the stage file cannot be written', async (play, stagePath) => (mkdirSync(stagePath), play({}))],
  ['ego-browser cannot be started', async () => ({ ok: false, stdout: '', stderr: 'spawn EACCES', started: false })],
] as Array<[string, Round, 'web_task'?]>) {
  test(`not sent, on dispatch and on follow-up: ${name}`, async () => {
    await withStateSandbox(async (stateDir) => {
      const first = await bridge(stateDir, [round]).start(mode)
      assert.deepEqual(verdict(stateDir, first.id), NOT_SENT)
    })
    await withStateSandbox(async (stateDir) => {
      const env = bridge(stateDir, [answered, round])
      const { id } = await env.start(mode)
      await env.ask(id)
      assert.deepEqual(verdict(stateDir, id), NOT_SENT)
      assert.ok(env.sends.every((sent) => sent.length === 0))
    })
  })
}

for (const [name, round, expected] of [
  ['the page breaks at the click', { cutAt: 'marked', onCut: throwAtCut }, MAYBE_SENT],
  ['the page breaks after the click', { cutAt: 'clicked', onCut: throwAtCut }, MAYBE_SENT],
  ['neither the click nor Enter works', { clickWorks: false, enterWorks: false }, MAYBE_SENT],
  ['the click does not work and a dialog is open', { clickWorks: false, dialog: true }, MAYBE_SENT],
  ['Enter does not work and there is no Send button', { sendFound: false, enterWorks: false }, MAYBE_SENT],
  ['killed after it was about to send', async (_play, stagePath) => (writeFileSync(stagePath, ''), { ok: false, stdout: '', stderr: '' }), MAYBE_SENT],
  ['killed before that', async () => ({ ok: false, stdout: '', stderr: '' }), NOT_KNOWN],
  ['the stage file says it was about to send, the script that it was not', async (_play, stagePath) => (writeFileSync(stagePath, ''), printed({ ok: false, maybeSent: false })), MAYBE_SENT],
  ['the script says it may have sent, but there is no stage file', async () => printed({ ok: false, maybeSent: true }), MAYBE_SENT],
  ['the script does not say', async () => printed({ ok: false }), NOT_KNOWN],
] as Array<[string, Round, object]>) {
  test(`cannot be told, on dispatch and on follow-up: ${name}`, async () => {
    await withStateSandbox(async (stateDir) => {
      const first = await bridge(stateDir, [round]).start()
      assert.deepEqual(verdict(stateDir, first.id), expected)
    })
    await withStateSandbox(async (stateDir) => {
      const env = bridge(stateDir, [answered, round])
      const { id } = await env.start()
      await env.ask(id)
      assert.deepEqual(verdict(stateDir, id), expected)
    })
  })
}

test('not signed in: nothing was sent, in the first round and in a follow-up', async () => {
  const expected = { ...NOT_SENT, reason: 'needs_login', code: 'needs_login' }
  await withStateSandbox(async (stateDir) => {
    const env = bridge(stateDir, [{ needsLogin: true }, answered, { needsLogin: true }])
    assert.deepEqual(verdict(stateDir, (await env.start()).id), expected)
    const { id } = await env.start()
    await env.ask(id)
    assert.deepEqual(verdict(stateDir, id), expected)
  })
})

test('a follow-up tells about itself, not about the round before', async () => {
  const unsent = { composerFound: false }
  const pressed = { dialog: true, missedProbes: null }
  await withStateSandbox(async (stateDir) => {
    let inFlight: TaskRecord | null = null
    const env = bridge(stateDir, [
      unsent,
      async (play) => {
        inFlight = buildSnapshot(stateDir).tasks[0]
        return play(pressed)
      },
      unsent,
      {},
    ])
    const { id } = await env.start()
    assert.deepEqual(verdict(stateDir, id), NOT_SENT)

    await env.ask(id)
    assert.equal(inFlight!.status, 'running')
    assert.equal('notSent' in inFlight!, false)
    assert.deepEqual(verdict(stateDir, id), MAYBE_SENT)

    await env.orch.releaseSlot('web-1')
    await env.ask(id)
    assert.deepEqual(verdict(stateDir, id), NOT_SENT)

    assert.equal((await env.ask(id)).status, 'running')
    assert.equal('notSent' in loadTask(id, stateDir)!, false)
  })
})

test('a follow-up that threw may have gone out, so the record it falls back to proves nothing', async () => {
  await withStateSandbox(async (stateDir) => {
    const env = bridge(stateDir, [
      { composerFound: false },
      async (play) => {
        await play({})
        throw new Error('boom')
      },
    ])
    const { id } = await env.start()
    await assert.rejects(env.ask(id), /boom/)
    assert.deepEqual(env.sends, [[], ['click']])
    assert.deepEqual(verdict(stateDir, id), NOT_KNOWN)
  })
})

test('cancelled while it was being sent: it stays cancelled, and nothing says it may be sent again', async () => {
  for (const cutAt of ['before_fill', 'clicked'] as const)
    for (const page of [{}, { missedProbes: null, dialog: true }, { sendFound: false, dialog: true }])
      for (const stopped of [true, false])
        for (const followup of [true, false])
          await withStateSandbox(async (stateDir) => {
            const label = JSON.stringify([cutAt, page, stopped, followup])
            const env = bridge(
              stateDir,
              [
                ...(followup ? [answered] : []),
                async (play) => {
                  let cancelled: Promise<unknown> | undefined
                  const cancel = () => (cancelled ??= env.orch.cancel(buildSnapshot(stateDir).tasks[0].id))
                  // The page answers late, and only after the user has cancelled.
                  const result = await play({ ...page, cutAt, onCut: () => cancel().then(throwAtCut) })
                  await cancel()
                  return result
                },
              ],
              stopped,
            )
            const { id } = await env.start()
            if (followup) await env.ask(id)
            const task = loadTask(id, stateDir)!
            // Cancelled before the text is written, it is not sent. Nor is it if a dialog is in the way of Send.
            const isSent = env.sends.at(-1)!.length > 0
            assert.equal(isSent, cutAt === 'clicked' && page.sendFound !== false, label)
            assert.deepEqual(
              [task.status, task.reason, task.notSent],
              ['cancelled', 'user_cancelled', isSent ? undefined : true],
              label,
            )
            const told = verdict(stateDir, id)
            assert.deepEqual(
              [told.code, told.retry_safe, told.slot],
              stopped || !isSent ? [undefined, undefined, 'idle'] : ['stop_unconfirmed', false, 'error'],
              label,
            )
          })
})

test('cancelled after the click on Send has failed: Enter is not pressed in its place', async () => {
  await withStateSandbox(async (stateDir) => {
    const env = bridge(stateDir, [
      (play) =>
        play({
          clickWorks: false,
          cutAt: 'marked',
          onCut: () => env.orch.cancel(buildSnapshot(stateDir).tasks[0].id).then(throwAtCut),
        }),
    ])
    const { id, status, notSent } = await env.start()
    assert.deepEqual([env.sends, status, notSent], [[[]], 'cancelled', undefined])
    // A click that reports a failure may have worked all the same, so the page was looked at, and it stands still.
    assert.deepEqual([verdict(stateDir, id).code, verdict(stateDir, id).slot], [undefined, 'idle'])
  })
})

test('a record of 0.2.0 does not say, so it is not safe to send again', async () => {
  await withStateSandbox(async (stateDir) => {
    const env = bridge(stateDir, [{ dialog: true, sendFound: false }])
    const { id } = await env.start()
    // What 0.2.0 stored for this one and, just the same, for a dialog that opened after the click.
    const { notSent, ...old } = loadTask(id, stateDir)!
    assert.equal(notSent, true)
    saveTask(old, stateDir)
    assert.deepEqual(verdict(stateDir, id), NOT_KNOWN)
  })
})

test('replies carry the attention and not the field it comes from', async () => {
  await withStateSandbox(async (stateDir) => {
    const env = bridge(stateDir, [{ composerFound: false }])
    const { id } = await env.start()
    const [listed] = buildTaskListPayload(true, stateDir).tasks
    const single = buildTaskPayload(loadTask(id, stateDir)!, { surface: 'mcp', includeResult: true, stateDir })
    for (const reply of [listed, single]) {
      assert.equal('notSent' in reply, false)
      assert.equal((reply.attention as TaskAttention).retry_safe, true)
    }
  })
})
