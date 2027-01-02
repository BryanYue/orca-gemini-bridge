import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEnv, earlier, MINE, TITLE, unrelated, type Env } from './support/app-env.ts'

/** Puts the conversation of the task at `position` in the sidebar, which is then scrolled to `from` (0 to 1). */
function arrange({ app }: Env, position: number, from: number): void {
  const mine = app.conversation(MINE)
  app.conversations = app.conversations.filter((c) => c !== mine)
  app.conversations.splice(position, 0, mine)
  app.open = app.conversation('chat-3')
  app.topRow = from * app.lastTopRow
  app.log.length = 0
}

for (const from of [0, 0.11, 0.44, 0.87, 1]) {
  for (const [where, position] of [['at the top', 0], ['far down', 25]] as const) {
    test(`the sidebar is searched from its top and left there: scrolled to ${from}, conversation ${where}`, async () => {
      for (const act of ['poll', 'cancel', 'followup', 'focus'] as const) {
        const env = createEnv('full_access', [...unrelated(30), earlier('old', { title: '另一件事' })])
        try {
          const task = await env.start()
          if (act === 'followup') await env.finish(task)
          arrange(env, position, from)
          if (act === 'poll') await env.orch.pollOnce(task.id)
          else if (act === 'cancel') assert.equal((await env.orch.cancel(task.id)).error, null)
          else if (act === 'followup') assert.equal((await env.orch.startFollowup({ taskId: task.id, text: '再补一条' })).status, 'running')
          else assert.deepEqual(await env.driver.focusWindow(TITLE, task.id), { ok: true })
          assert.deepEqual([env.app.open?.name, env.app.topRow], [MINE, 0], act)
          assert.deepEqual(env.app.log.filter((entry) => /^(open|set):/.test(entry)), [`open:${MINE}`], act)
        } finally {
          env.cleanup()
        }
      }
    })
  }
}

test('the sidebar is at its top again when the search found nothing', async () => {
  const env = createEnv('full_access', unrelated(30))
  try {
    const task = await env.start()
    arrange(env, 0, 0.44)
    env.app.conversations.shift()
    assert.match((await env.orch.cancel(task.id)).error ?? '', /未能确认停止/)
    assert.deepEqual([env.app.topRow, env.app.log.filter((entry) => !entry.startsWith('scroll:'))], [0, []])
  } finally {
    env.cleanup()
  }
})

test('the search passes no conversation on its way down', async () => {
  for (const total of [8, 23, 60]) {
    for (let position = 0; position <= total; position++) {
      const env = createEnv('full_access', unrelated(total))
      try {
        const task = await env.start()
        arrange(env, position, 0)
        assert.equal((await env.orch.cancel(task.id)).error, null, `row ${position} of ${total}`)
        assert.deepEqual([env.app.log.at(-1)?.startsWith('scroll:') ?? false, env.app.topRow], [false, 0])
        assert.ok(env.app.log.filter((entry) => entry.startsWith('scroll:')).length <= 17)
      } finally {
        env.cleanup()
      }
    }
  }
})

test('conversations with the title are each opened once on the way down', async () => {
  const others = unrelated(20)
  const copies = [earlier('old-0'), earlier('old-1'), earlier('old-2')]
  const env = createEnv('full_access', [...others.slice(0, 3), copies[0], ...others.slice(3, 7), copies[1], copies[2], ...others.slice(7)])
  try {
    const task = await env.start()
    arrange(env, 15, 0)
    assert.equal((await env.orch.cancel(task.id)).error, null)
    const opened = env.app.log.filter((entry) => entry.startsWith('open:'))
    assert.deepEqual(opened, ['open:old-0', 'open:old-1', 'open:old-2', `open:${MINE}`])
  } finally {
    env.cleanup()
  }
})

test('a long row of conversations with the title hides none of them', async () => {
  for (let position = 0; position <= 14; position++) {
    const env = createEnv('full_access', [...Array.from({ length: 14 }, (_, i) => earlier(`old-${i}`)), ...unrelated(8)])
    try {
      const task = await env.start()
      arrange(env, position, 0)
      assert.equal((await env.orch.cancel(task.id)).error, null, `row ${position}`)
      assert.deepEqual(env.app.touchedOutside(MINE), [])
    } finally {
      env.cleanup()
    }
  }
})

for (const title of ['停止 定时任务', 'Stop the timer'])
  test(`cancel stops the task and does not open the conversation titled “${title}”`, async () => {
    const env = createEnv('full_access', [earlier('other', { title })])
    try {
      const task = await env.start()
      env.app.log.length = 0
      assert.equal((await env.orch.cancel(task.id)).error, null)
      assert.deepEqual([env.app.log, env.app.conversation(MINE).state], [[`stop:${MINE}`], 'idle'])
    } finally {
      env.cleanup()
    }
  })

test('a new task after one that was stopped finds 库 at the top of the sidebar, wherever that is scrolled to', async () => {
  const env = createEnv('full_access', unrelated(30))
  const { app, orch } = env
  try {
    app.titleDelayMs = 60_000
    await orch.cancel((await env.start()).id)
    assert.equal(app.conversation(MINE).state, 'idle')
    // The bridge did not see it stop: the window went to a new chat.
    await orch.releaseSlot('app-1')
    app.topRow = app.lastTopRow
    app.log.length = 0
    assert.equal((await env.start()).status, 'running')
    assert.deepEqual(app.log, ['new-chat', 'scroll:to 0', 'library', 'new-chat', 'write:new-chat', 'write:new-chat', 'send:new-2'])
  } finally {
    env.cleanup()
  }
})

test('the scroll bar of the conversation is never moved', async () => {
  // Few enough conversations for the sidebar to have no scroll bar of its own.
  const env = createEnv('full_access', [...unrelated(4)])
  try {
    const task = await env.start()
    env.app.conversations.shift()
    env.app.open = env.app.conversation('chat-3')
    env.app.log.length = 0
    assert.match((await env.orch.cancel(task.id)).error ?? '', /未能确认停止/)
    assert.deepEqual(env.app.log, [])
  } finally {
    env.cleanup()
  }
})
