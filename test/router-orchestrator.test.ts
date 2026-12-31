import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { loadConfig, saveConfig } from '../src/core/config.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { canOverflowToWeb, decideRoute } from '../src/core/router.ts'
import {
  appendEvent,
  buildSnapshot,
  ensureSlots,
  loadSlots,
  loadTask,
  MAX_EVENTS_BYTES,
  pruneHistory,
  reapDeadLeases,
  saveDoctorCache,
  saveSlots,
  saveTask,
} from '../src/core/store.ts'
import type { TaskRecord } from '../src/core/types.ts'
import type { AppDriver, AppPollOutput, WebDriver } from '../src/drivers/driver.ts'
import { GeminiAppDriver } from '../src/drivers/gemini-app-driver.ts'
import { parseTreeText } from '../src/drivers/orca-computer.ts'
import './support/on-macos.ts'

function createMockEnv() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-orch-'))
  const stateDir = path.join(tmp, 'state')
  const projDir = path.join(tmp, 'project')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(projDir, { recursive: true })
  saveConfig({ maxAppSlots: 2, maxWebSlots: 1, queueTimeoutSec: 1, approvalTimeoutMin: 10 }, stateDir)

  let fakeNow = 1_000_000
  let stopCalls = 0
  let dispatchCalls = 0
  let nextDispatchResult = { ok: true, convTitle: 'Bridge Slot 1' } as {
    ok: boolean
    convTitle?: string
    maybeSent?: boolean
    error?: string
  }
  let nextPollResult: AppPollOutput = { reachable: true, busy: true, needsApproval: false }
  let webDispatchCalls = 0
  let lastWebInput: Record<string, unknown> | null = null

  const appDriver: AppDriver = {
    async dispatch() {
      dispatchCalls += 1
      return nextDispatchResult
    },
    async poll() {
      return nextPollResult
    },
    async stopTask() {
      stopCalls += 1
      return true
    },
    async focusWindow() {
      return { ok: true }
    },
  }

  const webDriver: WebDriver = {
    async dispatch(input) {
      webDispatchCalls += 1
      lastWebInput = {
        isFollowup: input.isFollowup,
        webMode: input.webMode,
        model: input.model,
        thinkingLevel: input.thinkingLevel,
        prompt: input.prompt,
      }
      return {
        ok: true,
        done: true,
        taskSpaceName: 'gemini-bridge-web-1',
        convUrl: 'https://gemini.google.com/app/abc',
        responseText: '网页版评审结论',
      }
    },
    async poll() {
      return { reachable: true, busy: false, done: true, responseText: 'done' }
    },
    async stopTask() {
      return true
    },
  }

  const orch = new BridgeOrchestrator({
    stateDir,
    appDriver,
    webDriver,
    now: () => fakeNow,
    sleep: async (ms) => {
      fakeNow += ms
    },
  })

  return {
    tmp,
    stateDir,
    projDir,
    orch,
    setNow: (v: number) => {
      fakeNow = v
    },
    advance: (ms: number) => {
      fakeNow += ms
    },
    setNextDispatch: (r: { ok: boolean; maybeSent?: boolean; error?: string }) => {
      nextDispatchResult = r
    },
    setNextPoll: (r: AppPollOutput) => {
      nextPollResult = r
    },
    stats: () => ({ stopCalls, dispatchCalls, webDispatchCalls, lastWebInput }),
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

test('decideRoute routes workspace tasks to app and text / web_task tasks to web', () => {
  const cfg = { webEnabled: true, webAllowOverflow: true }
  assert.equal(decideRoute({ projectDir: '/tmp/p' }, cfg).ok, true)
  const r1 = decideRoute({ projectDir: '/tmp/p' }, cfg)
  assert.ok(r1.ok && r1.target === 'app')

  const r2 = decideRoute({ mode: 'readonly_text' }, cfg)
  assert.ok(r2.ok && r2.target === 'web')

  const r3 = decideRoute({ projectDir: '/tmp/p', mode: 'readonly_text' }, cfg)
  assert.ok(r3.ok && r3.target === 'web')

  const rWt = decideRoute({ mode: 'web_task' }, cfg)
  assert.ok(rWt.ok && rWt.target === 'web' && rWt.mode === 'web_task')

  const rCodeAuto = decideRoute({ workType: 'code' }, cfg)
  assert.ok(rCodeAuto.ok && rCodeAuto.target === 'web' && rCodeAuto.mode === 'web_task')

  const rReviewWeb = decideRoute({ target: 'web', workType: 'review' }, cfg)
  assert.ok(rReviewWeb.ok && rReviewWeb.target === 'web' && rReviewWeb.mode === 'web_task')

  const rCodeChat = decideRoute({ target: 'web', mode: 'readonly_text', workType: 'code' }, cfg)
  assert.ok(rCodeChat.ok && rCodeChat.target === 'web' && rCodeChat.mode === 'readonly_text')

  const rExtractAuto = decideRoute({ workType: 'extract' }, cfg)
  assert.ok(rExtractAuto.ok && rExtractAuto.target === 'web' && rExtractAuto.mode === 'readonly_text')

  const r4 = decideRoute({ target: 'app' }, cfg)
  assert.equal(r4.ok, false)
})

test('web code/review workType defaults to web_task mode with neon/xhigh', async () => {
  const env = createMockEnv()
  try {
    const task = await env.orch.startTask({
      briefText: '# 审查并发状态机\n\n核查竞态条件',
      target: 'web',
      workType: 'review',
    })
    assert.equal(task.target, 'web')
    assert.equal(task.mode, 'web_task')
    assert.equal(task.webMode, 'task')
    assert.equal(task.model, 'pro')
    assert.equal(task.thinkingLevel, 'xhigh')
    assert.equal(env.stats().lastWebInput?.webMode, 'task')
    assert.equal(env.stats().lastWebInput?.model, 'pro')
    assert.equal(env.stats().lastWebInput?.thinkingLevel, 'xhigh')
  } finally {
    env.cleanup()
  }
})

test('web followup opens a fresh session carrying prior context and supports 10-slot config', async () => {
  const env = createMockEnv()
  try {
    saveConfig({ maxAppSlots: 5, maxWebSlots: 5 }, env.stateDir)
    const first = await env.orch.startTask({
      briefText: '# 调研任务\n\n对比两种锁方案',
      target: 'web',
      workType: 'extract',
    })
    assert.equal(first.status, 'done')
    assert.equal(first.model, 'fast')
    assert.equal(first.thinkingLevel, 'medium')

    const fu = await env.orch.startFollowup({
      taskId: first.id,
      text: '给出最终建议',
    })
    assert.equal(fu.status, 'done')
    const webInput = env.stats().lastWebInput
    assert.equal(webInput?.isFollowup, false)
    assert.match(String(webInput?.prompt ?? ''), /网页版评审结论/)
    assert.match(String(webInput?.prompt ?? ''), /给出最终建议/)
    assert.ok(loadSlots(env.stateDir).length === 10)
  } finally {
    env.cleanup()
  }
})

test('completes app task when result.md ends with DONE and releases slot', async () => {
  const env = createMockEnv()
  try {
    const task = await env.orch.startTask({
      briefText: '# 补单测\n\n给 parser 补齐测试',
      projectDir: env.projDir,
    })
    assert.equal(task.status, 'running')
    assert.equal(task.target, 'app')
    assert.equal(task.title, '补单测')

    writeFileSync(task.resultPath, '已完成 3 条测试\n\nDONE\n', 'utf8')
    const polled = await env.orch.pollOnce(task.id)
    assert.equal(polled?.status, 'done')
    const slot = loadSlots(env.stateDir).find((s) => s.id === task.slotId)
    assert.equal(slot?.status, 'idle')
  } finally {
    env.cleanup()
  }
})

test('handles needs_approval timeout stop-loss and keeps partial result', async () => {
  const env = createMockEnv()
  try {
    const task = await env.orch.startTask({
      briefText: '# 跑命令测试',
      projectDir: env.projDir,
    })
    writeFileSync(task.resultPath, '已修改 1 个文件（未完成）\n', 'utf8')
    env.setNextPoll({
      reachable: true,
      busy: true,
      needsApproval: true,
      approvalPrompt: '要运行 “run_command” 吗？',
      approvalReason: '涉及命令执行',
    })

    const t1 = await env.orch.pollOnce(task.id)
    assert.equal(t1?.status, 'needs_approval')
    assert.equal(env.stats().stopCalls, 0)

    // Advance past 10 minutes
    env.advance(10 * 60 * 1000 + 100)
    const t2 = await env.orch.pollOnce(task.id)
    assert.equal(t2?.status, 'failed')
    assert.equal(t2?.reason, 'approval_timeout')
    assert.equal(env.stats().stopCalls, 1)
    assert.match(t2?.resultPreview ?? '', /已修改 1 个文件/)
    assert.equal(loadSlots(env.stateDir).find((s) => s.id === task.slotId)?.status, 'idle')
  } finally {
    env.cleanup()
  }
})

test('approvalTimeoutMin=0 keeps needs_approval alive and pauses execution deadline while waiting', async () => {
  const env = createMockEnv()
  try {
    saveConfig({ approvalTimeoutMin: 0, pollIntervalMs: 250 }, env.stateDir)
    const task = await env.orch.startTask({
      briefText: '# 长时间待审批任务',
      projectDir: env.projDir,
    })
    let polls = 0
    env.orch.appDriver.poll = async () => {
      polls += 1
      if (polls <= 2) {
        env.advance(60 * 60 * 1000)
        return {
          reachable: true,
          busy: true,
          needsApproval: true,
          approvalPrompt: '确认操作',
          approvalReason: '需人工确认',
        }
      }
      writeFileSync(task.resultPath, '完成\nDONE\n', 'utf8')
      return { reachable: true, busy: false, needsApproval: false }
    }

    const settled = await env.orch.pollUntilSettled(task.id, 15)
    assert.equal(settled.status, 'done')
    assert.equal(env.stats().stopCalls, 0)
  } finally {
    env.cleanup()
  }
})

test('overflows to web when all app slots are busy and allowWebFallback is true', async () => {
  const env = createMockEnv()
  try {
    const t1 = await env.orch.startTask({ briefText: '任务 1', projectDir: env.projDir })
    const t2 = await env.orch.startTask({ briefText: '任务 2', projectDir: env.projDir })
    assert.equal(t1.target, 'app')
    assert.equal(t2.target, 'app')

    const t3 = await env.orch.startTask({
      briefText: '纯文本评估方案',
      projectDir: env.projDir,
      allowWebFallback: true,
    })
    assert.equal(t3.target, 'web')
    assert.equal(t3.overflowedFromApp, true)
    assert.equal(t3.status, 'done')
    assert.equal(env.stats().webDispatchCalls, 1)
  } finally {
    env.cleanup()
  }
})

test('marks slot error on maybeSent without retrying dispatch', async () => {
  const env = createMockEnv()
  try {
    env.setNextDispatch({ ok: false, maybeSent: true, error: 'MAYBE_SENT' })
    const task = await env.orch.startTask({ briefText: '单次发送保护', projectDir: env.projDir })
    assert.equal(task.status, 'failed')
    assert.equal(task.maybeSent, true)
    assert.equal(env.stats().dispatchCalls, 1)
    const slot = loadSlots(env.stateDir).find((s) => s.id === task.slotId)
    assert.equal(slot?.status, 'error')
  } finally {
    env.cleanup()
  }
})

test('cancel stops task and releases slot', async () => {
  const env = createMockEnv()
  try {
    const task = await env.orch.startTask({ briefText: '可中止任务', projectDir: env.projDir })
    const cancelled = await env.orch.cancel(task.id)
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(env.stats().stopCalls, 1)
    assert.equal(loadTask(task.id, env.stateDir)?.status, 'cancelled')
    assert.equal(loadSlots(env.stateDir).find((s) => s.id === task.slotId)?.status, 'idle')
  } finally {
    env.cleanup()
  }
})

test('explicit allowWebFallback=false blocks overflow for an auto-routed app task', () => {
  const cfg = { webEnabled: true, webAllowOverflow: true }
  const route = decideRoute({ projectDir: '/tmp/p', allowWebFallback: false }, cfg)
  assert.ok(route.ok && route.target === 'app')
  assert.equal(route.allowWebFallback, false)
  assert.equal(canOverflowToWeb(route, cfg), false)
})

test('decideRoute rejects target=app with an explicit web_task or readonly_text mode', () => {
  for (const mode of ['web_task', 'readonly_text'] as const) {
    for (const projectDir of ['/tmp/p', '', null, undefined]) {
      for (const webEnabled of [true, false]) {
        for (const language of ['zh', 'en'] as const) {
          const route = decideRoute(
            { target: 'app', mode, projectDir, allowWebFallback: true },
            { webEnabled, webAllowOverflow: true, language },
          )
          assert.ok(!route.ok)
          assert.equal(route.code, 'invalid_params')
          assert.match(route.reason, /target=app/)
          assert.match(route.reason, new RegExp(`mode=${mode}`))
          assert.match(route.reason, /target=web/)
          assert.equal(/\p{Script=Han}/u.test(route.reason), language === 'zh')
        }
      }
    }
  }
})

test('decideRoute reports web_disabled for an auto-routed readonly_text task with dir instead of using the app', () => {
  for (const target of [undefined, 'auto'] as const) {
    for (const language of ['zh', 'en'] as const) {
      const cfg = { webEnabled: false, webAllowOverflow: true, language }
      const input = { target, projectDir: '/tmp/p', allowWebFallback: true }
      const route = decideRoute({ ...input, mode: 'readonly_text' }, cfg)
      assert.ok(!route.ok)
      assert.equal(route.code, 'web_disabled')
      // The message gives the cause and both ways out.
      assert.match(route.reason, /webEnabled=false/)
      assert.match(route.reason, /webEnabled=true/)
      assert.match(route.reason, /Gemini\.app/)
      assert.match(route.reason, /mode=workspace/)
      assert.equal(/\p{Script=Han}/u.test(route.reason), language === 'zh')

      for (const mode of [undefined, 'workspace'] as const) {
        const app = decideRoute({ ...input, mode }, cfg)
        assert.ok(app.ok && app.target === 'app' && app.mode === 'workspace')
      }
    }
  }
})

test('decideRoute keeps missing_dir for target=app without dir and never overflows it to web', () => {
  const cfg = { webEnabled: true, webAllowOverflow: true }
  for (const mode of [undefined, 'workspace'] as const) {
    const noDir = decideRoute({ target: 'app', mode }, cfg)
    assert.ok(!noDir.ok)
    assert.equal(noDir.code, 'missing_dir')

    const route = decideRoute({ target: 'app', mode, projectDir: '/tmp/p', allowWebFallback: true }, cfg)
    assert.ok(route.ok && route.target === 'app' && route.mode === 'workspace')
    assert.equal(route.allowWebFallback, false)
    assert.equal(canOverflowToWeb(route, cfg), false)
  }
})

test('followup preserves round-1 permission_cap, updates tier on workType change, keeps app slot bound, and blocks concurrent followups', async () => {
  const env = createMockEnv()
  try {
    const appPerms: string[] = []
    const webInputs: Record<string, unknown>[] = []
    const customOrch = new BridgeOrchestrator({
      stateDir: env.stateDir,
      appDriver: {
        async dispatch(input) {
          appPerms.push(input.permission)
          return { ok: true, convTitle: input.isFollowup ? input.slot.convTitle : 'Auto Task Chat' }
        },
        async poll() {
          return { reachable: true, busy: true, needsApproval: false }
        },
        async stopTask() {
          return true
        },
        async focusWindow() {
          return { ok: true }
        },
      },
      webDriver: {
        async dispatch(input) {
          webInputs.push({ webMode: input.webMode, model: input.model, thinkingLevel: input.thinkingLevel })
          await new Promise((r) => setTimeout(r, 30))
          return { ok: true, done: true, responseText: 'web reply' }
        },
        async poll() {
          return { reachable: true, busy: false, done: true, responseText: 'done' }
        },
        async stopTask() {
          return true
        },
      },
    })

    // Round 1 app task with ask cap captures auto-created convTitle and clears slot title on completion
    const appTask = await customOrch.startTask({
      briefText: 'app ask task',
      projectDir: env.projDir,
      permissionCap: 'ask',
    })
    assert.equal(appTask.permissionEffective, 'ask')
    assert.equal(appTask.convTitle, 'Auto Task Chat')
    assert.equal(loadSlots(env.stateDir).find((s) => s.id === 'app-1')?.mountDir, appTask.mountDir)
    writeFileSync(appTask.resultPath, 'ok\nDONE\n', 'utf8')
    await customOrch.pollOnce(appTask.id)
    assert.equal(loadSlots(env.stateDir).find((s) => s.id === 'app-1')?.convTitle, null)
    assert.equal(loadSlots(env.stateDir).find((s) => s.id === 'app-1')?.mountDir, null)
    assert.equal(loadSlots(env.stateDir).find((s) => s.id === 'app-1')?.status, 'idle')

    // Followup omitting permissionCap must preserve ask AND restore task.convTitle onto the slot
    const appFu = await customOrch.startFollowup({ taskId: appTask.id, text: 'followup 1' })
    assert.equal(appFu.permissionRequested, 'ask')
    assert.equal(appFu.permissionEffective, 'ask')
    assert.equal(appPerms[1], 'ask')
    assert.equal(loadSlots(env.stateDir).find((s) => s.id === 'app-1')?.convTitle, 'Auto Task Chat')

    // Complete again, then occupy app-1 with another task -> followup must throw busy, never jump to app-2
    writeFileSync(appFu.resultPath, 'ok2\nDONE\n', 'utf8')
    await customOrch.pollOnce(appFu.id)
    const slots = loadSlots(env.stateDir)
    const s1 = slots.find((s) => s.id === 'app-1')!
    s1.status = 'busy'
    s1.currentTaskId = 'other-task'
    s1.leasePid = process.pid
    saveSlots(slots, env.stateDir)
    await assert.rejects(
      () => customOrch.startFollowup({ taskId: appTask.id, text: 'should not jump slot' }),
      /忙碌/,
    )

    // Web task extract -> review followup switches to neon/high, and concurrent followup is rejected
    const webTask = await customOrch.startTask({
      briefText: 'web extract',
      target: 'web',
      workType: 'extract',
    })
    const [r1, r2] = await Promise.allSettled([
      customOrch.startFollowup({ taskId: webTask.id, text: 'review 1', workType: 'review' }),
      customOrch.startFollowup({ taskId: webTask.id, text: 'review 2', workType: 'review' }),
    ])
    const okCount = [r1, r2].filter((r) => r.status === 'fulfilled').length
    const errCount = [r1, r2].filter((r) => r.status === 'rejected').length
    assert.equal(okCount, 1)
    assert.equal(errCount, 1)
    assert.deepEqual(webInputs[1], { webMode: 'task', model: 'pro', thinkingLevel: 'xhigh' })
    const refreshedWeb = loadTask(webTask.id, env.stateDir)
    assert.equal(refreshedWeb?.mode, 'web_task')
    assert.equal(refreshedWeb?.webMode, 'task')
  } finally {
    env.cleanup()
  }
})

test('delayed pollOnce after cancel and slot reuse never overwrites cancelled task or releases new owner slot', async () => {
  const env = createMockEnv()
  try {
    let releasePoll!: () => void
    const pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve
    })
    const customOrch = new BridgeOrchestrator({
      stateDir: env.stateDir,
      appDriver: env.orch.appDriver,
      webDriver: {
        async dispatch() {
          return { ok: true, done: false, taskSpaceName: 'gemini-bridge-web-1' }
        },
        async poll() {
          await pollGate
          return { reachable: true, busy: false, done: true, responseText: 'REPLY-OF-B' }
        },
        async stopTask() {
          return true
        },
      },
    })

    const taskA = await customOrch.startTask({ briefText: 'task A', target: 'web' })
    const delayedPoll = customOrch.pollOnce(taskA.id)
    await new Promise((r) => setTimeout(r, 20))
    await customOrch.cancel(taskA.id)
    const taskB = await customOrch.startTask({ briefText: 'task B', target: 'web' })
    releasePoll()
    await delayedPoll

    assert.equal(loadTask(taskA.id, env.stateDir)?.status, 'cancelled')
    assert.equal(existsSync(taskA.resultPath), false)
    const slotAfter = loadSlots(env.stateDir).find((s) => s.id === taskB.slotId)
    assert.equal(slotAfter?.status, 'busy')
    assert.equal(slotAfter?.currentTaskId, taskB.id)
  } finally {
    env.cleanup()
  }
})

test('releases slot on post-acquire exception, reaps dead queued tasks, and keeps buildSnapshot read-only', async () => {
  const env = createMockEnv()
  try {
    const fileInsteadOfDir = path.join(env.tmp, 'not-a-dir')
    writeFileSync(fileInsteadOfDir, 'x', 'utf8')
    // Simulate file conflict during prepareAppTaskFiles by placing a regular file at .gemini-bridge
    const conflictProj = path.join(env.tmp, 'conflict-proj')
    mkdirSync(conflictProj)
    writeFileSync(path.join(conflictProj, '.gemini-bridge'), 'blocking file', 'utf8')
    await assert.rejects(() =>
      env.orch.startTask({ briefText: 'conflict', projectDir: conflictProj }),
    )
    const appSlot = loadSlots(env.stateDir).find((s) => s.id === 'app-1')
    assert.equal(appSlot?.status, 'idle')
    assert.equal(appSlot?.currentTaskId, null)

    // Dead queued task is reaped
    ensureSlots(loadConfig(env.stateDir), env.stateDir)
    const slots = loadSlots(env.stateDir)
    const s2 = slots.find((s) => s.id === 'app-2')!
    s2.status = 'busy'
    s2.currentTaskId = 'queued-dead'
    s2.leasePid = 999999
    saveSlots(slots, env.stateDir)
    saveTask(
      {
        id: 'queued-dead',
        title: 'dead queued',
        target: 'app',
        mode: 'workspace',
        webMode: null,
        status: 'queued',
        projectDir: env.projDir,
        mountDir: env.projDir,
        slotId: 'app-2',
        convId: null,
        convTitle: null,
        taskSpaceName: null,
        briefPath: '/tmp/b',
        resultPath: '/tmp/r',
        model: null,
        thinkingLevel: null,
        workType: null,
        permissionRequested: null,
        permissionEffective: 'safe_auto',
        permissionClamped: false,
        createdAt: 1,
        updatedAt: 1,
        startedAt: null,
        finishedAt: null,
        approvalRequiredAt: null,
        approvalPrompt: null,
        approvalReason: null,
        error: null,
        reason: null,
        maybeSent: false,
        workerPid: 999999,
        followups: [],
        resultPreview: '',
        overflowedFromApp: false,
        routedReason: 'test',
      },
      env.stateDir,
    )
    const reaped = reapDeadLeases(env.stateDir)
    assert.equal(reaped.slotsChanged, true)
    assert.equal(reaped.tasksChanged, 1)
    assert.equal(loadTask('queued-dead', env.stateDir)?.status, 'failed')

    // buildSnapshot must NOT write or mutate slots.json
    const slotsPath = path.join(env.stateDir, 'slots.json')
    const before = readFileSync(slotsPath, 'utf8')
    buildSnapshot(env.stateDir)
    const after = readFileSync(slotsPath, 'utf8')
    assert.equal(after, before)
  } finally {
    env.cleanup()
  }
})

test('pollOnce skips no-op saveTask writes when state, title, and preview are unchanged', async () => {
  const env = createMockEnv()
  try {
    const appTask = await env.orch.startTask({
      briefText: '# 稳定性测试',
      projectDir: env.projDir,
    })
    const appBefore = loadTask(appTask.id, env.stateDir)!.updatedAt
    await new Promise((r) => setTimeout(r, 15))
    await env.orch.pollOnce(appTask.id)
    const appAfter = loadTask(appTask.id, env.stateDir)!.updatedAt
    assert.equal(appAfter, appBefore)

    const webOrch = new BridgeOrchestrator({
      stateDir: env.stateDir,
      appDriver: env.orch.appDriver,
      webDriver: {
        async dispatch() {
          return { ok: true, done: false, taskSpaceName: 'gemini-bridge-web-1' }
        },
        async poll() {
          return { reachable: true, busy: true, done: false, convUrl: 'https://gemini.google.com/app/x' }
        },
        async stopTask() {
          return true
        },
      },
    })
    const webTask = await webOrch.startTask({ briefText: 'web poll stability', target: 'web' })
    await webOrch.pollOnce(webTask.id)
    const webAfterFirst = loadTask(webTask.id, env.stateDir)!.updatedAt
    await new Promise((r) => setTimeout(r, 15))
    await webOrch.pollOnce(webTask.id)
    const webAfterSecond = loadTask(webTask.id, env.stateDir)!.updatedAt
    assert.equal(webAfterSecond, webAfterFirst)
  } finally {
    env.cleanup()
  }
})

test('buildSnapshot preserves active needs_approval task beyond 65 terminal tasks and pruneHistory cleans safely', () => {
  const env = createMockEnv()
  try {
    const now = 1_750_000_000_000
    const oldMs = now - 20 * 86_400_000
    const makeTask = (id: string, overrides: Partial<TaskRecord>): TaskRecord => ({
      id,
      title: id,
      target: 'web',
      mode: 'readonly_text',
      webMode: 'chat',
      status: 'done',
      projectDir: null,
      mountDir: null,
      slotId: 'web-1',
      convId: null,
      convTitle: null,
      taskSpaceName: 'gemini-bridge-web-1',
      briefPath: path.join(env.stateDir, 'task-files', id, 'brief.md'),
      resultPath: path.join(env.stateDir, 'task-files', id, 'result.md'),
      model: 'fast',
      thinkingLevel: 'medium',
      workType: 'extract',
      permissionRequested: null,
      permissionEffective: 'safe_auto',
      permissionClamped: false,
      createdAt: oldMs,
      updatedAt: oldMs,
      startedAt: oldMs,
      finishedAt: oldMs,
      approvalRequiredAt: null,
      approvalPrompt: null,
      approvalReason: null,
      error: null,
      reason: null,
      maybeSent: false,
      workerPid: process.pid,
      followups: [],
      resultPreview: '',
      overflowedFromApp: false,
      routedReason: 'test',
      ...overrides,
    })

    // 1 very old needs_approval task bound to app-1
    const activeId = '20260101-000001-active'
    const appActiveDir = path.join(env.projDir, '.gemini-bridge', activeId)
    mkdirSync(appActiveDir, { recursive: true })
    writeFileSync(path.join(appActiveDir, 'result.md'), 'pending\n', 'utf8')
    saveTask(
      makeTask(activeId, {
        target: 'app',
        mode: 'workspace',
        webMode: null,
        status: 'needs_approval',
        projectDir: env.projDir,
        mountDir: env.projDir,
        slotId: 'app-1',
        briefPath: path.join(appActiveDir, 'brief.md'),
        resultPath: path.join(appActiveDir, 'result.md'),
        finishedAt: null,
        approvalRequiredAt: oldMs,
        approvalPrompt: 'confirm',
      }),
      env.stateDir,
    )
    ensureSlots(loadConfig(env.stateDir), env.stateDir)
    const slots = loadSlots(env.stateDir)
    const app1 = slots.find((s) => s.id === 'app-1')!
    app1.status = 'needs_approval'
    app1.currentTaskId = activeId
    app1.leasePid = process.pid
    saveSlots(slots, env.stateDir)

    // 66 newer terminal web tasks + 1 old terminal app task + unrelated project file
    const keepFile = path.join(env.projDir, 'KEEP.md')
    writeFileSync(keepFile, 'stay', 'utf8')
    const oldAppId = '20260102-000001-oldapp'
    const oldAppDir = path.join(env.projDir, '.gemini-bridge', oldAppId)
    mkdirSync(oldAppDir, { recursive: true })
    writeFileSync(path.join(oldAppDir, 'result.md'), 'old\n', 'utf8')
    saveTask(
      makeTask(oldAppId, {
        target: 'app',
        mode: 'workspace',
        webMode: null,
        projectDir: env.projDir,
        mountDir: env.projDir,
        briefPath: path.join(oldAppDir, 'brief.md'),
        resultPath: path.join(oldAppDir, 'result.md'),
        finishedAt: oldMs,
      }),
      env.stateDir,
    )
    for (let i = 0; i < 66; i++) {
      const id = `20261229-${String(i).padStart(6, '0')}-web`
      const wdir = path.join(env.stateDir, 'task-files', id)
      mkdirSync(wdir, { recursive: true })
      writeFileSync(path.join(wdir, 'result.md'), 'ok\n', 'utf8')
      saveTask(
        makeTask(id, {
          createdAt: now - (66 - i) * 1000,
          updatedAt: now - (66 - i) * 1000,
          finishedAt: now - (66 - i) * 1000,
        }),
        env.stateDir,
      )
    }

    const snap = buildSnapshot(env.stateDir, null, { maxTasks: 25 })
    assert.ok(snap.tasks.some((t) => t.id === activeId))
    assert.equal(snap.counts.needsApproval, 1)

    const dry = pruneHistory({
      stateDir: env.stateDir,
      maxAgeDays: 14,
      maxTerminalTasks: 10,
      now,
      dryRun: true,
    })
    assert.equal(dry.dryRun, true)
    assert.ok(dry.prunedTasks >= 57)
    assert.equal(existsSync(oldAppDir), true)

    const real = pruneHistory({
      stateDir: env.stateDir,
      maxAgeDays: 14,
      maxTerminalTasks: 10,
      now,
      dryRun: false,
    })
    assert.equal(real.prunedTasks, dry.prunedTasks)
    assert.equal(existsSync(oldAppDir), false)
    assert.equal(existsSync(appActiveDir), true)
    assert.ok(loadTask(activeId, env.stateDir))
    assert.equal(existsSync(keepFile), true)
    assert.equal(real.keptTasks, 11)
  } finally {
    env.cleanup()
  }
})

test('appendEvent rotates events.jsonl at 5 MiB and web followup truncates stored text with title heading', async () => {
  const env = createMockEnv()
  try {
    const eventsPath = path.join(env.stateDir, 'events.jsonl')
    writeFileSync(eventsPath, Buffer.alloc(MAX_EVENTS_BYTES, 'x'))
    appendEvent({ ts: Date.now(), taskId: null, kind: 'slot_updated', message: 'after-rotate' }, env.stateDir)
    assert.equal(existsSync(`${eventsPath}.1`), true)
    assert.match(readFileSync(eventsPath, 'utf8'), /after-rotate/)

    const first = await env.orch.startTask({
      briefText: '# 锁策略评审\n\n对比方案',
      target: 'web',
      workType: 'extract',
    })
    const longFollowup = `请补充细节：${'长'.repeat(800)}`
    const fu = await env.orch.startFollowup({
      taskId: first.id,
      text: longFollowup,
    })
    const storedFu = fu.followups[fu.followups.length - 1]
    assert.ok(storedFu.text.length <= 501)
    assert.ok(readFileSync(storedFu.briefPath, 'utf8').includes(longFollowup))
    assert.ok(String(env.stats().lastWebInput?.prompt ?? '').startsWith('# [追问] 锁策略评审'))
  } finally {
    env.cleanup()
  }
})

test('startTask + pollOnce passes projectDir so safe_auto allows child project dir and blocks parent connected folder', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-orch-safeauto-'))
  try {
    const stateDir = path.join(tmp, 'state')
    const parentDir = path.join(tmp, 'Downloads')
    const childDir = path.join(parentDir, 'qa-sub-dir')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(childDir, { recursive: true })
    saveConfig({ defaultPermission: 'safe_auto', maxAppSlots: 1, maxWebSlots: 1 }, stateDir)
    saveDoctorCache(
      {
        checkedAt: Date.now(),
        ok: true,
        items: [],
        connectedFolders: [parentDir],
        activeUserAlias: 'user1',
        geminiInstalled: true,
        geminiRunning: true,
        geminiVersion: '1.159.5',
        orcaComputerAvailable: true,
        orcaComputerBackground: true,
        egoBrowserPath: null,
      },
      stateDir,
    )

    let requestedFolder = 'qa-sub-dir'
    let activeTaskId = ''
    const clicks: number[] = []
    const realAppDriver = new GeminiAppDriver({
      stateDir,
      sleep: async () => {},
      computer: {
        async launchAppBackground() {
          return { ok: true, delivery: 'background' }
        },
        async launchAppActivate() {
          return { ok: true }
        },
        async getAppState() {
          const treeText = [
            '0 standard window Gemini - Subdir Task',
            `\t1 heading 读 .gemini-bridge/${activeTaskId}/brief.md`,
            `\t2 container 要授予对“\u2068${requestedFolder}\u2069”的访问权限吗？`,
            `\t\t3 heading 要授予对“\u2068${requestedFolder}\u2069”的访问权限吗？`,
            '\t\t4 button 取消',
            '\t\t5 button 允许',
          ].join('\n')
          return {
            ok: true,
            snapshot: {
              snapshotId: requestedFolder,
              windowTitle: 'Gemini - Subdir Task',
              windowId: 1,
              pid: 1,
              bundleId: 'com.google.GeminiMacOS',
              focusedElementId: null,
              disabledIndexes: new Set(),
              treeText,
              nodes: parseTreeText(treeText),
            },
          }
        },
        async click(_app, idx) {
          clicks.push(idx)
          return { ok: true, delivery: 'background' }
        },
        async setValue() {
          return { ok: true }
        },
      },
    })
    const wrappedAppDriver: AppDriver = {
      async dispatch() {
        return { ok: true, convTitle: 'Subdir Task' }
      },
      poll: (slot, permission, projectDir) => realAppDriver.poll(slot, permission, projectDir),
      stopTask: (slot) => realAppDriver.stopTask(slot),
      focusWindow: () => realAppDriver.focusWindow(),
    }
    const noopWeb: WebDriver = {
      async dispatch() {
        return { ok: false, error: 'unused' }
      },
      async poll() {
        return { reachable: false, busy: false, done: false }
      },
      async stopTask() {
        return true
      },
    }

    const orch = new BridgeOrchestrator({ stateDir, appDriver: wrappedAppDriver, webDriver: noopWeb })
    const task = await orch.startTask({
      briefText: '读取 note.txt',
      projectDir: childDir,
      target: 'app',
      permissionCap: 'safe_auto',
    })
    activeTaskId = task.id
    assert.equal(task.mountDir, realpathSync.native(parentDir))
    assert.equal(task.projectDir, realpathSync.native(childDir))

    requestedFolder = 'qa-sub-dir'
    const childPoll = await orch.pollOnce(task.id)
    assert.equal(childPoll?.status, 'running')
    assert.deepEqual(clicks, [5])

    clicks.length = 0
    requestedFolder = 'Downloads'
    const parentPoll = await orch.pollOnce(task.id)
    assert.equal(parentPoll?.status, 'needs_approval')
    assert.deepEqual(clicks, [])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('web pollOnce writes streaming partial responseText to result.md while busy', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-web-stream-'))
  try {
    const stateDir = path.join(tmp, 'state')
    mkdirSync(stateDir, { recursive: true })
    saveConfig({ maxAppSlots: 1, maxWebSlots: 1 }, stateDir)

    let partialReply = '## 正在生成\n\n第一段'
    const noopApp: AppDriver = {
      async dispatch() {
        return { ok: false, error: 'unused' }
      },
      async poll() {
        return { reachable: false, busy: false, needsApproval: false }
      },
      async stopTask() {
        return true
      },
      async focusWindow() {
        return { ok: true }
      },
    }
    const streamingWeb: WebDriver = {
      async dispatch() {
        return { ok: true, done: false, taskSpaceName: 'gemini-bridge-web-1' }
      },
      async poll() {
        return { reachable: true, busy: true, done: false, responseText: partialReply }
      },
      async stopTask() {
        return true
      },
    }
    const orch = new BridgeOrchestrator({ stateDir, appDriver: noopApp, webDriver: streamingWeb })
    const task = await orch.startTask({ briefText: '长文本流式测试', target: 'web', workType: 'extract' })
    const p1 = await orch.pollOnce(task.id)
    assert.equal(p1?.status, 'running')
    assert.equal(readFileSync(task.resultPath, 'utf8'), '## 正在生成\n\n第一段\n')
    assert.ok((p1?.resultPreview ?? '').includes('第一段'))

    partialReply = '## 正在生成\n\n第一段\n\n第二段增量'
    const p2 = await orch.pollOnce(task.id)
    assert.equal(p2?.status, 'running')
    assert.equal(readFileSync(task.resultPath, 'utf8'), '## 正在生成\n\n第一段\n\n第二段增量\n')
    assert.ok((p2?.resultPreview ?? '').includes('第二段增量'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('releaseSlot refuses active tasks, pollOnce applies live permission & prompt-change reset, and cancel/dispatch guard works', async () => {
  const env = createMockEnv()
  try {
    // 1. releaseSlot refuses active task
    const active = await env.orch.startTask({ briefText: 'active slot test', projectDir: env.projDir })
    await assert.rejects(() => env.orch.releaseSlot(active.slotId!), /活跃任务/)

    // 2. Live permission tightening & unreadable snapshot never clears needs_approval
    let currentPrompt = '要运行 “run_command” 吗？'
    let reachable = true
    let seenPerm = ''
    const customOrch = new BridgeOrchestrator({
      stateDir: env.stateDir,
      appDriver: {
        async dispatch() {
          return { ok: true, convTitle: 'Live Perm Task' }
        },
        async poll(_slot, permission) {
          seenPerm = permission
          if (!reachable) {
            return { reachable: false, busy: true, needsApproval: false }
          }
          return {
            reachable: true,
            busy: true,
            needsApproval: true,
            approvalPrompt: currentPrompt,
            approvalReason: '需人工确认',
          }
        },
        async stopTask() {
          return true
        },
        async focusWindow() {
          return { ok: true }
        },
      },
      webDriver: env.orch.webDriver,
      now: () => env.orch.now(),
    })

    saveConfig({ defaultPermission: 'full_access', maxAppSlots: 2, maxWebSlots: 1 }, env.stateDir)
    const tLive = await customOrch.startTask({ briefText: 'live perm', projectDir: env.projDir })
    saveConfig({ defaultPermission: 'ask' }, env.stateDir)
    const p1 = await customOrch.pollOnce(tLive.id)
    assert.equal(seenPerm, 'ask')
    assert.equal(p1?.status, 'needs_approval')
    assert.equal(p1?.permissionEffective, 'ask')
    const firstApprovalAt = p1?.approvalRequiredAt

    // Unreadable snapshot must keep needs_approval
    reachable = false
    const pUnreadable = await customOrch.pollOnce(tLive.id)
    assert.equal(pUnreadable?.status, 'needs_approval')
    assert.equal(pUnreadable?.approvalRequiredAt, firstApprovalAt)

    // New prompt resets approvalRequiredAt
    reachable = true
    env.advance(5000)
    currentPrompt = '要运行 “write_file” 吗？'
    const p2 = await customOrch.pollOnce(tLive.id)
    assert.equal(p2?.status, 'needs_approval')
    assert.ok((p2?.approvalRequiredAt ?? 0) > (firstApprovalAt ?? 0))

    // cancel() transfers leasePid to current process while stopTask runs
    let leaseDuringStop: number | null = null
    const stopOrch = new BridgeOrchestrator({
      stateDir: env.stateDir,
      appDriver: {
        ...env.orch.appDriver,
        async stopTask(slot) {
          leaseDuringStop = loadSlots(env.stateDir).find((s) => s.id === slot.id)?.leasePid ?? null
          return true
        },
      },
      webDriver: env.orch.webDriver,
    })
    await stopOrch.cancel(tLive.id)
    assert.equal(leaseDuringStop, process.pid)

    // acquireSlot does not fall back to another project's pinned mounted slot
    const otherProj = path.join(env.tmp, 'other-proj')
    mkdirSync(otherProj, { recursive: true })
    saveConfig({ maxAppSlots: 1, maxWebSlots: 1 }, env.stateDir)
    const slots = loadSlots(env.stateDir).filter((s) => s.id === 'app-1' || s.id === 'web-1')
    slots.find((s) => s.id === 'app-1')!.status = 'idle'
    slots.find((s) => s.id === 'app-1')!.convTitle = 'Bridge Slot 1'
    slots.find((s) => s.id === 'app-1')!.mountDir = env.projDir
    slots.find((s) => s.id === 'app-1')!.currentTaskId = null
    saveSlots(slots, env.stateDir)
    await assert.rejects(
      () => env.orch.startTask({ briefText: 'wrong mount', projectDir: otherProj, target: 'app' }),
      /槽位全忙/,
    )

    // Concurrent cancel while dispatch is in flight must NOT resurrect task to running
    let releaseDispatch!: () => void
    let dispatchCalled!: () => void
    let stopCalledAfterCancel = 0
    const dispatchGate = new Promise<void>((resolve) => {
      releaseDispatch = resolve
    })
    const inFlight = new Promise<void>((resolve) => {
      dispatchCalled = resolve
    })
    const raceOrch = new BridgeOrchestrator({
      stateDir: env.stateDir,
      appDriver: {
        async dispatch() {
          dispatchCalled()
          await dispatchGate
          return { ok: true, convTitle: 'Race Chat' }
        },
        async poll() {
          return { reachable: true, busy: true, needsApproval: false }
        },
        async stopTask() {
          stopCalledAfterCancel += 1
          return true
        },
        async focusWindow() {
          return { ok: true }
        },
      },
      webDriver: env.orch.webDriver,
    })
    saveConfig({ maxAppSlots: 1, maxWebSlots: 1 }, env.stateDir)
    const raceSlots = loadSlots(env.stateDir)
    const s1 = raceSlots.find((s) => s.id === 'app-1')!
    s1.status = 'idle'
    s1.convTitle = null
    s1.mountDir = null
    s1.currentTaskId = null
    saveSlots(raceSlots, env.stateDir)

    const startPromise = raceOrch.startTask({ briefText: 'race cancel', projectDir: env.projDir, target: 'app' })
    await inFlight
    const queuedTaskId = loadSlots(env.stateDir).find((s) => s.id === 'app-1')!.currentTaskId!
    await raceOrch.cancel(queuedTaskId)
    releaseDispatch()
    const startResult = await startPromise
    assert.equal(startResult.status, 'cancelled')
    assert.equal(loadTask(queuedTaskId, env.stateDir)?.status, 'cancelled')
    assert.equal(stopCalledAfterCancel, 2)

    const enRoute = decideRoute(
      { target: 'web', workType: 'review' },
      { webEnabled: true, webAllowOverflow: true, language: 'en' },
    )
    assert.ok(enRoute.ok)
    assert.doesNotMatch(enRoute.reason, /[\u4e00-\u9fff]/)
  } finally {
    env.cleanup()
  }
})

test('web maybeSent marks slot error, failed app stopTask marks slot error, and cancelled followup is never rolled back', async () => {
  const env = createMockEnv()
  try {
    // 1. Web dispatch returning maybeSent: true marks task.maybeSent and slot error
    const webMaybeOrch = new BridgeOrchestrator({
      stateDir: env.stateDir,
      appDriver: env.orch.appDriver,
      webDriver: {
        async dispatch() {
          return { ok: false, maybeSent: true, error: 'WEB_MAYBE_SENT' }
        },
        async poll() {
          return { reachable: true, busy: false, done: false }
        },
        async stopTask() {
          return true
        },
      },
    })
    const webTask = await webMaybeOrch.startTask({ briefText: 'web maybe', target: 'web' })
    assert.equal(webTask.status, 'failed')
    assert.equal(webTask.maybeSent, true)
    assert.equal(webTask.reason, 'maybe_sent')
    assert.equal(loadSlots(env.stateDir).find((s) => s.id === webTask.slotId)?.status, 'error')

    // 2. App cancel() where stopTask returns false marks slot error instead of idle
    const unstoppedOrch = new BridgeOrchestrator({
      stateDir: env.stateDir,
      appDriver: {
        async dispatch() {
          return { ok: true, convTitle: 'Unstopped Chat' }
        },
        async poll() {
          return { reachable: true, busy: true, needsApproval: false }
        },
        async stopTask() {
          return false
        },
        async focusWindow() {
          return { ok: true }
        },
      },
      webDriver: env.orch.webDriver,
    })
    const appTask = await unstoppedOrch.startTask({
      briefText: 'cannot confirm stop',
      projectDir: env.projDir,
      target: 'app',
    })
    const cancelled = await unstoppedOrch.cancel(appTask.id)
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(loadSlots(env.stateDir).find((s) => s.id === appTask.slotId)?.status, 'error')

    // 3. Concurrent cancel during startFollowup exception must NOT restore task to done
    await env.orch.releaseSlot(webTask.slotId!)
    const doneWeb = await env.orch.startTask({ briefText: 'seed web', target: 'web' })
    assert.equal(doneWeb.status, 'done')
    let releaseThrow!: () => void
    const throwGate = new Promise<void>((resolve) => {
      releaseThrow = resolve
    })
    const fuRaceOrch = new BridgeOrchestrator({
      stateDir: env.stateDir,
      appDriver: env.orch.appDriver,
      webDriver: {
        async dispatch() {
          await throwGate
          throw new Error('simulated followup crash')
        },
        async poll() {
          return { reachable: true, busy: false, done: false }
        },
        async stopTask() {
          return true
        },
      },
    })
    const fuPromise = fuRaceOrch.startFollowup({ taskId: doneWeb.id, text: 'race fu' })
    await new Promise((r) => setTimeout(r, 20))
    await fuRaceOrch.cancel(doneWeb.id)
    releaseThrow()
    await assert.rejects(() => fuPromise, /simulated followup crash/)
    assert.equal(loadTask(doneWeb.id, env.stateDir)?.status, 'cancelled')
  } finally {
    env.cleanup()
  }
})
