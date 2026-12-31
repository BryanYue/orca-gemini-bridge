import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { saveConfig } from '../src/core/config.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { loadTask, saveTask } from '../src/core/store.ts'
import type { TaskRecord } from '../src/core/types.ts'
import type { AppDriver, WebDispatchOutput } from '../src/drivers/driver.ts'
import * as workerMain from '../src/worker.ts'
import { withStateSandbox } from './support/sandbox.ts'

const ANSWER = 'SECRET-ANSWER-TEXT'
const HAN = /[\u3400-\u9fff]/
const DONE: WebDispatchOutput = { ok: true, done: true, responseText: ANSWER }
const RUNNING: WebDispatchOutput = { ok: true }

interface Notice {
  title: string
  body?: string
}

async function withWorker(
  language: 'zh' | 'en',
  run: (world: {
    stateDir: string
    orch: BridgeOrchestrator
    /** What the next web send (or poll) answers. */
    next: { send: WebDispatchOutput | Error }
    start: () => Promise<{ refresh: () => Promise<Notice[]>; stop: () => Promise<void> }>
  }) => Promise<void>,
): Promise<void> {
  await withStateSandbox(async (stateDir) => {
    saveConfig({ language, systemNotifications: true }, stateDir)
    const next: { send: WebDispatchOutput | Error } = { send: DONE }
    const orch = new BridgeOrchestrator({
      stateDir,
      appDriver: {} as AppDriver,
      webDriver: {
        dispatch: async () => {
          if (next.send instanceof Error) throw next.send
          return next.send
        },
        poll: async () => ({ reachable: true, busy: false, done: true, responseText: ANSWER }),
        stopTask: async () => true,
      },
    })
    const start = async () => {
      const host = mockHost({ settings: { language, systemNotifications: true } })
      const worker = await mountWorker(workerMain, { host })
      const refresh = async () => {
        await worker.request('bridge.refresh')
        assert.deepEqual(host.refusals, [])
        return host.callsOf('notifications.show') as Notice[]
      }
      await refresh()
      return { refresh, stop: () => worker.deactivate() }
    }
    await run({ stateDir, orch, next, start })
  })
}

const send = (orch: BridgeOrchestrator, briefText: string) => orch.startTask({ briefText, target: 'web' })

test('a finished task is announced once, without its answer', async () => {
  await withWorker('zh', async ({ orch, next, start }) => {
    const worker = await start()
    next.send = RUNNING
    const task = await send(orch, '整理缓存方案')
    assert.deepEqual(await worker.refresh(), [])

    await orch.pollOnce(task.id)
    for (let i = 0; i < 3; i += 1) await worker.refresh()
    const notices = await worker.refresh()
    assert.deepEqual(notices, [{ title: 'Gemini 任务完成：整理缓存方案', body: '在 Gemini Bridge 面板查看结果。' }])
    assert.ok(!JSON.stringify(notices).includes(ANSWER))
    await worker.stop()
  })
})

test('the title and body of a finished notification hold no path', async () => {
  for (const language of ['zh', 'en'] as const) {
    await withWorker(language, async ({ stateDir, orch, start }) => {
      const worker = await start()
      const task = await send(orch, 'no path')
      const [notice] = await worker.refresh()
      const shown = `${notice.title}\n${notice.body}`
      assert.ok(task.resultPath.startsWith(stateDir))
      assert.ok(!shown.includes(task.resultPath) && !/[\\/]/.test(shown), shown)
      await worker.stop()
    })
  }
})

test('a failed task is announced once with its error', async () => {
  await withWorker('zh', async ({ orch, next, start }) => {
    const worker = await start()
    next.send = { ok: false, error: '网页版输入框未找到' }
    await send(orch, '查一个问题')
    await worker.refresh()
    assert.deepEqual(await worker.refresh(), [{ title: 'Gemini 任务失败：查一个问题', body: '网页版输入框未找到' }])
    await worker.stop()
  })
})

test('a maybe_sent failure keeps the warning when a long error is cut short', async () => {
  await withWorker('zh', async ({ orch, next, start }) => {
    const worker = await start()
    next.send = { ok: false, maybeSent: true, error: '原'.repeat(5000) }
    await send(orch, '可能发出去了')
    const [notice] = await worker.refresh()
    assert.ok(notice.body!.startsWith('可能已经发出，请先到 Gemini 里看一眼，不要直接重派。原因：原原'), notice.body)
    assert.ok(notice.body!.length === 1000 && notice.body!.endsWith('…'), String(notice.body!.length))
    await worker.stop()
  })
})

test('a task the user stopped is not announced', async () => {
  await withWorker('zh', async ({ orch, next, start }) => {
    const worker = await start()
    next.send = RUNNING
    const task = await send(orch, '要停掉的任务')
    await worker.refresh()
    assert.equal((await orch.cancel(task.id)).status, 'cancelled')
    assert.deepEqual(await worker.refresh(), [])
    await worker.stop()
  })
})

test('what had already finished when the plugin started is never announced', async () => {
  await withWorker('zh', async ({ orch, next, start }) => {
    await send(orch, '启动前完成')
    next.send = { ok: false, error: 'x' }
    await send(orch, '启动前失败')
    const worker = await start()
    for (let i = 0; i < 3; i += 1) assert.deepEqual(await worker.refresh(), [])
    await worker.stop()

    // Finished between two runs of the plugin.
    next.send = DONE
    await send(orch, '插件停着时完成')
    const again = await start()
    assert.deepEqual(await again.refresh(), [])
    await again.stop()
  })
})

test('each follow-up round is announced once, and a rolled back one is not repeated', async () => {
  await withWorker('zh', async ({ orch, next, start }) => {
    const worker = await start()
    const task = await send(orch, '要追问的任务')
    assert.equal((await worker.refresh()).length, 1)

    next.send = new Error('send blew up')
    await assert.rejects(orch.startFollowup({ taskId: task.id, text: '再问一次' }), /send blew up/)
    assert.equal(loadTask(task.id)!.status, 'done')
    assert.equal((await worker.refresh()).length, 1)

    next.send = RUNNING
    await orch.startFollowup({ taskId: task.id, text: '再问一次' })
    assert.equal((await worker.refresh()).length, 1)
    await orch.pollOnce(task.id)
    await worker.refresh()
    const notices = await worker.refresh()
    assert.deepEqual(
      notices.map((n) => n.title),
      ['Gemini 任务完成：要追问的任务', 'Gemini 任务完成：要追问的任务'],
    )
    await worker.stop()
  })
})

test('what finishes while notifications are off is not announced after they are turned on', async () => {
  await withWorker('zh', async ({ stateDir, orch, start }) => {
    const worker = await start()
    saveConfig({ systemNotifications: false }, stateDir)
    await send(orch, '关着时完成')
    assert.deepEqual(await worker.refresh(), [])

    saveConfig({ systemNotifications: true }, stateDir)
    assert.deepEqual(await worker.refresh(), [])
    await send(orch, '打开后完成')
    assert.deepEqual((await worker.refresh()).map((n) => n.title), ['Gemini 任务完成：打开后完成'])
    await worker.stop()
  })
})

test('English notifications hold no Chinese apart from the task name', async () => {
  await withWorker('en', async ({ orch, next, start }) => {
    const worker = await start()
    await send(orch, '中文任务名')
    next.send = { ok: false, error: 'input box not found' }
    await send(orch, 'english cause')
    next.send = { ok: false, maybeSent: true, error: 'timed out' }
    await send(orch, 'maybe sent')
    next.send = { ok: false, maybeSent: true, error: '返回无法解析' }
    await send(orch, 'maybe sent, Chinese cause')
    next.send = RUNNING
    const lost = await send(orch, 'lost poller')
    // What the store writes when a poller dies; that text is Chinese in every language.
    saveTask({
      ...loadTask(lost.id)!,
      status: 'failed',
      reason: 'worker_exited',
      error: '后台轮询进程已意外退出，请检查任务目录 result.md 后决定是否追问或重试',
      finishedAt: Date.now(),
    })

    const notices = await worker.refresh()
    const byTitle = new Map(notices.map((n) => [n.title, n.body ?? '']))
    assert.equal(notices.length, 5)
    assert.equal(byTitle.get('Gemini task finished: 中文任务名'), 'See the result in the Gemini Bridge panel.')
    assert.equal(byTitle.get('Gemini task failed: english cause'), 'input box not found')
    const warning = 'This may already have been sent. Check Gemini first, and do not send it again right away.'
    assert.equal(byTitle.get('Gemini task failed: maybe sent'), `${warning} Cause: timed out`)
    assert.ok(byTitle.get('Gemini task failed: maybe sent, Chinese cause')!.startsWith(warning))
    assert.match(byTitle.get('Gemini task failed: lost poller')!, /Gemini Bridge panel.*worker_exited/)
    for (const n of notices) assert.ok(!HAN.test(`${n.title.replace('中文任务名', '')}\n${n.body}`), JSON.stringify(n))
    await worker.stop()
  })
})

test('the approval notification is unchanged, and the same task is announced when it then finishes', async () => {
  await withWorker('zh', async ({ orch, next, start }) => {
    const worker = await start()
    next.send = RUNNING
    const task = await send(orch, '要审批的任务')
    const waiting: TaskRecord = {
      ...loadTask(task.id)!,
      status: 'needs_approval',
      approvalRequiredAt: 1_700_000_000_000,
      approvalPrompt: '要运行 “run_command” 吗？',
    }
    saveTask(waiting)
    await worker.refresh()
    const approval = {
      title: 'Gemini 任务等待审批：要审批的任务',
      body: '要运行 “run_command” 吗？（已关闭自动止损，将保留进度等待确认）',
    }
    assert.deepEqual(await worker.refresh(), [approval])

    saveTask({ ...waiting, status: 'done', finishedAt: Date.now() })
    const notices = await worker.refresh()
    assert.equal(notices.length, 2)
    assert.equal(notices[1].title, 'Gemini 任务完成：要审批的任务')
    await worker.stop()
  })
})

test('a long approval prompt is cut to what Orca accepts', async () => {
  await withWorker('zh', async ({ orch, next, start }) => {
    const worker = await start()
    next.send = RUNNING
    const task = await send(orch, '审批说明很长')
    saveTask({
      ...loadTask(task.id)!,
      status: 'needs_approval',
      approvalRequiredAt: 1_700_000_000_000,
      approvalPrompt: '长'.repeat(5000),
    })
    const notices = await worker.refresh()
    assert.equal(notices.length, 1)
    assert.equal(notices[0].body, `${'长'.repeat(999)}…`)
    await worker.stop()
  })
})

test('every task is announced when more finish at once than the panel lists', async () => {
  await withWorker('zh', async ({ orch, start }) => {
    const worker = await start()
    const count = workerMain.PANEL_MAX_TASKS + 10
    for (let i = 0; i < count; i += 1) await send(orch, `批量任务 ${i}`)
    const notices = await worker.refresh()
    assert.equal(new Set(notices.map((n) => n.title)).size, count)
    assert.equal(notices.length, count)
    assert.equal((await worker.refresh()).length, count)
    await worker.stop()
  })
})

test('a follow-up on a task too old for the panel list is still announced', async () => {
  await withWorker('zh', async ({ orch, start }) => {
    const old = await send(orch, '很早的任务')
    // Enough newer records that the panel no longer reads the old one (it looks at the newest 60 ids).
    for (let i = 0; i < 70; i += 1) saveTask({ ...old, id: `99999999-${1000 + i}`, title: `较新 ${i}` })
    const worker = await start()
    await orch.startFollowup({ taskId: old.id, text: '接着问' })
    assert.deepEqual((await worker.refresh()).map((n) => n.title), ['Gemini 任务完成：很早的任务'])
    await worker.stop()
  })
})
