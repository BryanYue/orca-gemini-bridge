import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { saveConfig } from '../src/core/config.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { reasonText } from '../src/core/reasons.ts'
import { loadSlots, loadTask, reapDeadLeases } from '../src/core/store.ts'
import type { SlotRecord } from '../src/core/types.ts'
import type { AppDriver } from '../src/drivers/driver.ts'
import {
  buildWebDispatchScript,
  GeminiWebDriver,
  parseEgoJsonResult,
  type EgoCommandRunner,
} from '../src/drivers/gemini-web-driver.ts'
import { runDispatchScript, SEND_ACTIONS, type CutPoint, type FakePageOptions } from './support/fake-gemini-page.ts'
import { withFakeHome } from './support/sandbox.ts'
import './support/on-macos.ts'

const RESULT_MARKER = '__GEMINI_BRIDGE_JSON__:'
const repoRoot = fileURLToPath(new URL('..', import.meta.url))

type DispatchResult = { ok: boolean; maybeSent?: boolean; error?: string }
type BuildScript = typeof buildWebDispatchScript

async function play(
  options: FakePageOptions & { stageDenied?: boolean },
  build: BuildScript = buildWebDispatchScript,
) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gb-send-'))
  const stagePath = path.join(dir, options.stageDenied ? 'missing' : '', '.web-stage.json')
  try {
    const script = build({
      taskSpaceName: 'gemini-bridge-web-1',
      prompt: 'hello world',
      webMode: 'chat',
      stagePath,
    })
    const { log, lines } = await runDispatchScript(script, { ...options, stagePath })
    return {
      sends: log.filter((entry) => !lines.includes(entry)),
      marked: existsSync(stagePath),
      printed: lines.length,
      result: parseEgoJsonResult<DispatchResult>(lines.join('\n')),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const throwAtCut = () => {
  throw new Error('page gone')
}

const webSlot: SlotRecord = {
  id: 'web-1',
  target: 'web',
  index: 1,
  status: 'busy',
  convTitle: null,
  convId: null,
  mountDir: null,
  taskSpaceName: 'gemini-bridge-web-1',
  currentTaskId: 't1',
  leasePid: null,
  leaseStartedAt: null,
  lastError: null,
  updatedAt: 0,
}

/** Every dispatch starts with a stage file left over from an earlier round on the same result path. */
async function dispatchThroughCli(home: string, scenario: string, timeoutSec: number) {
  const taskDir = path.join(home, scenario)
  const stagePath = path.join(taskDir, '.web-stage.json')
  mkdirSync(taskDir)
  writeFileSync(stagePath, 'left over')
  const res = await new GeminiWebDriver().dispatch({
    taskId: 't1',
    slot: webSlot,
    prompt: 'hello world',
    resultPath: path.join(taskDir, 'result.md'),
    egoServerName: scenario,
    timeoutSec,
  })
  assert.equal(existsSync(stagePath), false)
  const logPath = path.join(home, `log-${scenario}.json`)
  const log = existsSync(logPath) ? (JSON.parse(readFileSync(logPath, 'utf8')) as string[]) : null
  return { ...res, sends: log?.filter((entry) => SEND_ACTIONS.includes(entry)) }
}

test('a click that worked is the only send action, however late the submission shows up', async () => {
  const late = await play({ missedProbes: 3 })
  assert.deepEqual(late.sends, ['click'])
  assert.equal(late.result?.ok, true)

  const never = await play({ missedProbes: null })
  assert.deepEqual(never.sends, ['click'])
  assert.equal(never.result?.ok, false)
  assert.equal(never.result?.maybeSent, true)
})

test('a submission is seen up to 2.8 seconds after the click, and 1.6 after Enter', async () => {
  for (const [options, looks] of [[{}, 7], [{ sendFound: false }, 4]] as Array<[FakePageOptions, number]>) {
    const last = await play({ ...options, missedProbes: looks - 1 })
    assert.deepEqual([last.sends.length, last.result?.ok], [1, true])

    const later = await play({ ...options, missedProbes: looks })
    assert.deepEqual([later.sends.length, later.result?.ok, later.result?.maybeSent], [1, false, true])
    assert.ok(later.result?.error?.includes(reasonText('zh').webSendUnconfirmed), later.result?.error)
  }
})

test('a script that fails says by itself whether the message may have been sent, without the stage file', async () => {
  const cuts: Array<[FakePageOptions, boolean]> = [[{ cutAt: 'before_fill' }, false], [{ cutAt: 'clicked' }, true], [{ cutAt: 'entered', sendFound: false }, true]]
  for (const [options, maybeSent] of cuts) {
    const { result } = await play({ ...options, onCut: throwAtCut })
    assert.deepEqual([result?.ok, result?.maybeSent, result?.error], [false, maybeSent, 'page gone'], options.cutAt)
  }
})

test('Enter is pressed exactly once when nothing was clicked', async () => {
  for (const options of [{ sendFound: false }, { clickWorks: false }]) {
    const seen = await play(options)
    assert.deepEqual(seen.sends, ['enter'])
    assert.equal(seen.result?.ok, true)

    const unseen = await play({ ...options, missedProbes: null })
    assert.deepEqual(unseen.sends, ['enter'])
    assert.equal(unseen.result?.maybeSent, true)
  }
})

test('the stage file exists before any send action, and only then', async () => {
  for (const [options, send] of [
    [{}, 'click'],
    [{ sendFound: false }, 'enter'],
    [{ clickWorks: false }, 'enter'],
  ] as Array<[FakePageOptions, string]>) {
    const { sends, marked, printed } = await play(options)
    assert.deepEqual([sends, marked, printed], [[send], true, 1])
  }
  for (const options of [{ composerFound: false }, { fillWorks: false }]) {
    const { sends, marked, result } = await play(options)
    assert.deepEqual([sends, marked, result?.maybeSent], [[], false, false])
  }
})

test('nothing is sent when the stage file cannot be written', async () => {
  for (const options of [{}, { sendFound: false }]) {
    const { sends, result } = await play({ ...options, stageDenied: true })
    assert.deepEqual([sends, result?.ok, result?.maybeSent], [[], false, false])
    assert.match(result?.error ?? '', /无法写入发送阶段文件.*ENOENT/)
  }
})

test('a dispatch cut off at any point reports maybeSent by the stage it reached', async () => {
  const cuts: CutPoint[] = ['before_fill', 'marked', 'clicked', 'entered']
  const sendsAtCut = { before_fill: [], marked: [], clicked: ['click'], entered: ['enter'] }
  await withFakeHome(async (home) => {
    const rows = await Promise.all(
      cuts.map(async (cut) => {
        const cells = await Promise.all([
          dispatchThroughCli(home, `${cut}.throw`, 60),
          dispatchThroughCli(home, `${cut}.timeout`, 3),
          dispatchThroughCli(home, `${cut}.truncate`, 60),
        ])
        for (const cell of cells) {
          assert.equal(cell.ok, false)
          assert.deepEqual(cell.sends, sendsAtCut[cut])
        }
        assert.match(cells[0].error ?? '', new RegExp(`^cut at ${cut}$`))
        assert.match(cells[1].error ?? '', /执行超时/)
        // Only a script that got to say so proves that nothing was sent.
        return [cut, ...cells.map((cell) => (cell.maybeSent ? 'maybe sent' : cell.notSent ? 'not sent' : 'not known'))]
      }),
    )
    assert.deepEqual(rows, [
      ['before_fill', 'not sent', 'not known', 'not known'],
      ['marked', 'maybe sent', 'maybe sent', 'maybe sent'],
      ['clicked', 'maybe sent', 'maybe sent', 'maybe sent'],
      ['entered', 'maybe sent', 'maybe sent', 'maybe sent'],
    ])
  })
})

test('a stage file left by the previous round does not count', async () => {
  await withFakeHome(async (home) => {
    const res = await dispatchThroughCli(home, 'before_fill.timeout', 3)
    assert.deepEqual(res.sends, [])
    assert.match(res.error ?? '', /执行超时/)
    assert.equal(res.maybeSent, false)
  })
})

function createOrchestrator(options: {
  stopTask?: AppDriver['stopTask']
  runner?: EgoCommandRunner
  egoServerName?: string
}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-send-'))
  const stateDir = path.join(tmp, 'state')
  const projectDir = path.join(tmp, 'project')
  mkdirSync(projectDir, { recursive: true })
  saveConfig(
    {
      maxAppSlots: 1,
      maxWebSlots: 1,
      queueTimeoutSec: 1,
      approvalTimeoutMin: 10,
      egoServerName: options.egoServerName ?? '',
    },
    stateDir,
  )
  let now = 1_000_000
  let appDispatches = 0
  const orch = new BridgeOrchestrator({
    stateDir,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    },
    appDriver: {
      async dispatch() {
        appDispatches += 1
        return { ok: true, convTitle: 'Bridge Slot 1' }
      },
      async poll() {
        return { reachable: true, busy: true, needsApproval: true, approvalPrompt: 'run?' }
      },
      stopTask: options.stopTask ?? (async () => true),
      async focusWindow() {
        return { ok: true }
      },
    },
    webDriver: new GeminiWebDriver({ runner: options.runner }),
  })
  return {
    orch,
    stateDir,
    projectDir,
    advance: (ms: number) => {
      now += ms
    },
    appDispatches: () => appDispatches,
    slot: (id: string) => loadSlots(stateDir).find((s) => s.id === id),
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

for (const [name, stopTask, expected] of [
  ['confirms the stop', async () => true, 'idle'],
  ['returns false', async () => false, 'error'],
  ['throws', async () => Promise.reject(new Error('app gone')), 'error'],
] as Array<[string, AppDriver['stopTask'], string]>) {
  test(`approval timeout leaves the slot ${expected} when stopTask ${name}`, async () => {
    const env = createOrchestrator({ stopTask })
    const start = () =>
      env.orch.startTask({ briefText: '任务', projectDir: env.projectDir, target: 'app', allowWebFallback: false })
    try {
      const task = await start()
      assert.equal((await env.orch.pollOnce(task.id))?.status, 'needs_approval')
      env.advance(10 * 60 * 1000)
      const timedOut = await env.orch.pollOnce(task.id)
      assert.equal(timedOut?.status, 'failed')
      assert.equal(timedOut?.reason, 'approval_timeout')
      assert.match(timedOut?.error ?? '', /等待审批超过 10 分钟/)

      reapDeadLeases(env.stateDir)
      assert.equal(env.slot('app-1')?.status, expected)
      assert.equal(env.slot('app-1')?.currentTaskId, null)
      if (expected === 'error') {
        assert.match(env.slot('app-1')?.lastError ?? '', /手动释放槽位/)
        await assert.rejects(start, { code: 'busy' })
        assert.equal(env.appDispatches(), 1)
        assert.equal((await env.orch.releaseSlot('app-1')).status, 'idle')
      }
      assert.equal((await start()).slotId, 'app-1')
      assert.equal(env.appDispatches(), 2)
      assert.equal(loadTask(task.id, env.stateDir)?.reason, 'approval_timeout')
    } finally {
      env.cleanup()
    }
  })
}

for (const [name, scenario, error, notSent] of [
  ['cannot be started', 'no_exec', /EACCES/, true],
  ['cannot reach the browser', 'connect_fail', /Failed to start ego lite/, undefined],
  ['cannot write the stage file', 'stage_denied', /无法写入发送阶段文件/, true],
] as Array<[string, string, RegExp, true | undefined]>) {
  test(`the web slot stays usable when ego-browser ${name}`, async () => {
    await withFakeHome(async (home) => {
      if (scenario === 'no_exec') chmodSync(path.join(home, '.local', 'bin', 'ego-browser'), 0o644)
      const env = createOrchestrator({ egoServerName: scenario })
      try {
        for (let i = 0; i < 3; i++) {
          const task = await env.orch.startTask({ briefText: '纯文本任务', target: 'web' })
          assert.deepEqual([task.status, task.reason, task.maybeSent], ['failed', 'dispatch_failed', false])
          assert.match(task.error ?? '', error)
          assert.equal(task.notSent, notSent)
          assert.equal(env.slot('web-1')?.status, 'idle')
        }
        const logPath = path.join(home, `log-${scenario}.json`)
        assert.equal(existsSync(logPath), scenario === 'stage_denied')
        if (existsSync(logPath)) assert.doesNotMatch(readFileSync(logPath, 'utf8'), /"(unmarked-)?(click|dom-click|enter)"/)
      } finally {
        env.cleanup()
      }
    })
  })
}

test('a web timeout locks the slot only after the send stage, on first dispatch and on followup', async () => {
  const answered = `${RESULT_MARKER}${JSON.stringify({ ok: true, done: true, responseText: 'first answer' })}`
  for (const isFollowup of [false, true]) {
    for (const reachedSend of [false, true]) {
      let calls = 0
      const env = createOrchestrator({
        runner: {
          async runScript(script) {
            calls += 1
            if (isFollowup && calls === 1) return { ok: true, stdout: answered, stderr: '' }
            const stagePath = script.match(/^const STAGE_PATH = (".*");$/m)?.[1]
            if (reachedSend && stagePath) writeFileSync(JSON.parse(stagePath) as string, '')
            return { ok: false, stdout: '', stderr: '\nego-browser 执行超时' }
          },
        },
      })
      try {
        let task = await env.orch.startTask({ briefText: '纯文本任务', target: 'web' })
        if (isFollowup) {
          assert.equal(task.status, 'done')
          task = await env.orch.startFollowup({ taskId: task.id, text: '追问' })
        }
        assert.deepEqual(
          [task.status, task.reason, task.maybeSent, env.slot('web-1')?.status],
          reachedSend ? ['failed', 'maybe_sent', true, 'error'] : ['failed', 'dispatch_failed', false, 'idle'],
        )
        await env.orch.pollOnce(task.id)
        assert.equal(calls, isFollowup ? 2 : 1)
        if (reachedSend) {
          await assert.rejects(env.orch.startTask({ briefText: '下一个', target: 'web' }), { code: 'busy' })
          assert.equal((await env.orch.releaseSlot('web-1')).status, 'idle')
        }
      } finally {
        env.cleanup()
      }
    }
  }
})

test('the compiled build produces a dispatch script that behaves like the source one', async () => {
  const outDir = mkdtempSync(path.join(os.tmpdir(), 'gb-dist-'))
  try {
    const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
    await promisify(execFile)(process.execPath, [tsc, '-p', 'tsconfig.build.json', '--outDir', outDir], {
      cwd: repoRoot,
    })
    writeFileSync(path.join(outDir, 'package.json'), '{"type":"module"}')
    const compiled = (await import(
      pathToFileURL(path.join(outDir, 'drivers', 'gemini-web-driver.js')).href
    )) as { buildWebDispatchScript: BuildScript }

    const scenarios: Array<FakePageOptions & { stageDenied?: boolean }> = [
      {},
      { missedProbes: 3 },
      { missedProbes: null },
      { sendFound: false },
      { clickWorks: false },
      { clickWorks: false, enterWorks: false },
      { composerFound: false },
      { dialog: true, missedProbes: null },
      { stageDenied: true },
      ...(['before_fill', 'marked', 'clicked'] as const).map((cutAt) => ({ cutAt, onCut: throwAtCut })),
      { sendFound: false, cutAt: 'entered', onCut: throwAtCut },
    ]
    for (const options of scenarios) {
      const fromSource = await play(options)
      assert.ok(fromSource.result, JSON.stringify(options))
      assert.deepEqual(await play(options, compiled.buildWebDispatchScript), fromSource)
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
})
