import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { saveConfig } from '../src/core/config.ts'
import { loadSlots, loadTask } from '../src/core/store.ts'
import { PERMISSION_LEVELS, type PermissionLevel, type TaskRecord } from '../src/core/types.ts'
import { createEnv, earlier, MINE, TITLE, unrelated, type Env } from './support/app-env.ts'
import type { FakeConversation } from './support/fake-gemini-app.ts'

/** A card that is left to the user at the given level, and what is reported for it. */
const cardAt = (permission: PermissionLevel): [Partial<FakeConversation>, string] =>
  permission === 'full_access'
    ? [{ question: '要共享位置吗？' }, '搜索文件夹 要共享位置吗？']
    : [{ folder: 'elsewhere' }, '要授予对“elsewhere”的访问权限吗？']

const opened = ({ app }: Env) => app.log.filter((entry) => entry.startsWith('open:'))

/** The process that watches one task, as `gemini-bridge _poll` does. */
function watch(env: Env, task: TaskRecord) {
  const { orch } = env.startProcess()
  return async () => (await orch.pollOnce(task.id))!
}

/** Sends tasks 6 seconds apart. Task N gets the conversation `new-N`. */
async function send(env: Env, titles: readonly string[]) {
  saveConfig({ maxAppSlots: titles.length }, env.stateDir)
  const tasks: TaskRecord[] = []
  for (const title of titles) {
    env.app.nextTitle = title
    const task = await env.start()
    assert.equal(task.status, 'running')
    tasks.push(task)
    await env.app.sleep(6_000)
  }
  return tasks
}

function wait(env: Env, permission: PermissionLevel, ...names: string[]): void {
  for (const name of names) Object.assign(env.app.conversation(name), { state: 'waiting', ...cardAt(permission)[0] })
}

/** A title on record is the one of the task's own conversation. */
function assertOwnTitles(env: Env, tasks: TaskRecord[]): void {
  tasks.forEach(({ id }, i) => {
    const own = env.app.conversation(`new-${i + 1}`).title
    const slot = loadSlots(env.stateDir).find((s) => s.currentTaskId === id)
    for (const title of [loadTask(id, env.stateDir)?.convTitle, slot?.convTitle]) assert.ok(!title || title === own, `${title} is not ${own}`)
  })
}

for (const permission of PERMISSION_LEVELS) {
  for (const [kind, titles] of [
    ['different titles', ['整理待办', '核对清单', '检查日志']],
    ['the same title', [TITLE, TITLE, TITLE]],
  ] as const) {
    for (const titleDelayMs of [2_000, 9_000, 20_000]) {
      test(`${permission}: three tasks in a row with ${kind}, named after ${titleDelayMs / 1000} s, all report their approval`, async () => {
        const env = createEnv(permission, [earlier('old', { title: '更早的事' }), ...unrelated(12)])
        try {
          env.app.titleDelayMs = titleDelayMs
          env.app.keepsOldWindowTitle = true
          const tasks = await send(env, titles)
          assertOwnTitles(env, tasks)
          const polls = tasks.map((task) => watch(env, task))
          wait(env, permission, 'new-1', 'new-2', 'new-3')
          for (let round = 0; round < 12; round++) {
            for (const poll of polls) await poll()
            assertOwnTitles(env, tasks)
            await env.app.sleep(2_000)
          }

          env.app.log.length = 0
          const reported = tasks.map(({ id }) => loadTask(id, env.stateDir)!)
          reported.forEach(({ status, approvalPrompt }, i) => {
            assert.equal(status, 'needs_approval')
            // Under `ask` a title of its own is enough to tell, and the card is not opened just to quote it.
            assert.ok([cardAt(permission)[1], `对话「${titles[i]}」等待人工确认`].includes(approvalPrompt ?? ''), approvalPrompt ?? '')
          })
          for (let round = 0; round < 30; round++) {
            for (const [i, poll] of polls.entries()) assert.deepEqual(await poll(), reported[i])
            await env.app.sleep(2_000)
          }
          assert.deepEqual(env.app.log, [])
          assert.deepEqual(tasks.map(({ id }) => loadTask(id, env.stateDir)?.convTitle), titles)

          assert.equal((await env.orch.cancel(tasks[1].id)).error, null)
          assert.deepEqual([env.app.log.at(-1), env.app.touchedOutside('new-2')], ['deny:new-2', []])
          env.app.conversation('new-1').state = 'idle'
          writeFileSync(tasks[0].resultPath, 'ok\nDONE\n', 'utf8')
          assert.equal((await polls[0]()).status, 'done')
          env.app.log.length = 0
          assert.equal((await env.orch.startFollowup({ taskId: tasks[0].id, text: '再补一条' })).status, 'running')
          assert.deepEqual([env.app.log.slice(-2), env.app.touchedOutside('new-1')], [['write:new-1', 'send:new-1'], []])
        } finally {
          env.cleanup()
        }
      })
    }
  }
}

/** One task whose title is on record or not, beside `others`; its own conversation is not on screen. */
async function beside(
  permission: PermissionLevel,
  titled: boolean,
  others: FakeConversation[],
  run: (env: Env, poll: () => Promise<TaskRecord>, task: TaskRecord) => Promise<void>,
): Promise<void> {
  const env = createEnv(permission, [...others, ...unrelated(12)])
  try {
    env.app.titleDelayMs = titled ? 2_000 : 9_000
    const task = await env.start()
    assert.equal(task.convTitle, titled ? TITLE : null)
    env.app.open = env.app.conversation('chat-0')
    await env.app.sleep(10_000)
    env.app.log.length = 0
    await run(env, watch(env, task), task)
    assert.deepEqual(env.app.touchedOutside(MINE), [])
  } finally {
    env.cleanup()
  }
}

for (const titled of [true, false]) {
  const known = titled ? 'title on record' : 'no title on record'

  test(`ask: the task starts to wait just as another one with the title is approved, ${known}`, async () => {
    await beside('ask', titled, [earlier('old', { state: 'waiting' })], async (env, poll) => {
      for (let round = 0; round < 3; round++) assert.equal((await poll()).status, 'running')
      assert.deepEqual(opened(env), ['open:old'])
      env.app.conversation('old').state = 'running'
      wait(env, 'ask', MINE)
      const polled = await poll()
      assert.deepEqual([polled.status, polled.approvalPrompt], ['needs_approval', cardAt('ask')[1]])
    })
  })

  test(`ask: what is not the task's is opened once, not at every poll, ${known}`, async () => {
    const others = [earlier('old', { state: 'waiting' }), earlier('older', { state: 'waiting' })]
    await beside('ask', titled, others, async (env, poll) => {
      for (let round = 0; round < 30; round++) assert.equal((await poll()).status, 'running')
      assert.deepEqual(opened(env), ['open:old', 'open:older'])
    })
  })

  test(`ask: an approval stays reported until it was given, then the task runs again, ${known}`, async () => {
    await beside('ask', titled, [earlier('old', { state: 'waiting' })], async (env, poll) => {
      wait(env, 'ask', MINE)
      const first = await poll()
      assert.equal(first.status, 'needs_approval')
      env.app.open = env.app.conversation('chat-1')
      for (let round = 0; round < 30; round++) {
        await env.app.sleep(2_000)
        const polled = await poll()
        assert.deepEqual([polled.status, polled.approvalRequiredAt], ['needs_approval', first.approvalRequiredAt])
      }
      assert.equal(env.app.open?.name, 'chat-1')
      env.app.conversation(MINE).state = 'running'
      const resumed = await poll()
      assert.deepEqual([resumed.status, resumed.approvalPrompt], ['running', null])
      wait(env, 'ask', MINE)
      assert.equal((await poll()).status, 'needs_approval')
    })
  })

  test(`ask: a check that was not completed is made again, ${known}`, async () => {
    await beside('ask', titled, [earlier('old', { state: 'waiting' })], async (env, poll) => {
      wait(env, 'ask', MINE)
      env.app.loadingReads = 1_000
      assert.equal((await poll()).status, 'running')
      env.app.loadingReads = 0
      env.app.open = env.app.conversation('chat-0')
      const read = env.app.getAppState
      let reads = 0
      env.app.getAppState = async () => (++reads === 3 ? { ok: false, error: 'no answer' } as never : read.call(env.app))
      env.app.launchAppBackground = async () => ({ ok: false, delivery: '', error: 'no answer' })
      assert.equal((await poll()).status, 'running')
      assert.equal((await poll()).status, 'needs_approval')
    })
  })

  test(`no conversation is opened for a task while none is marked, ${known}`, async () => {
    await beside('ask', titled, [earlier('old', { state: 'running' })], async (env, poll) => {
      for (let round = 0; round < 5; round++) assert.equal((await poll()).status, 'running')
      assert.deepEqual(env.app.log, [])
    })
  })
}

test('an approval that can be given by itself is, once the level was raised', async () => {
  await beside('ask', true, [earlier('old', { state: 'waiting' })], async (env, poll) => {
    Object.assign(env.app.conversation(MINE), { state: 'waiting', folder: 'project' })
    assert.equal((await poll()).status, 'needs_approval')
    env.app.open = env.app.conversation('chat-0')
    saveConfig({ defaultPermission: 'full_access' }, env.stateDir)
    assert.equal((await poll()).status, 'running')
    assert.equal(env.app.log.at(-1), `allow:${MINE}`)
  })
})

test('a conversation that was given another title is found again when it waits', async () => {
  for (const permission of PERMISSION_LEVELS) {
    await beside(permission, true, [], async (env, poll) => {
      env.app.conversation(MINE).title = '改过的名字'
      wait(env, permission, MINE)
      const polled = await poll()
      assert.deepEqual([polled.status, polled.convTitle, opened(env)], ['needs_approval', '改过的名字', [`open:${MINE}`]])
    })
  }
})

test('the title of a conversation the user opened in the meantime is not taken for the task\'s', async () => {
  const env = createEnv('ask', unrelated(12))
  try {
    env.app.titleDelayMs = 9_000
    const read = env.app.getAppState.bind(env.app)
    env.app.getAppState = async () => {
      if (env.app.log.includes(`send:${MINE}`)) env.app.open = env.app.conversation('chat-2')
      return read()
    }
    const task = await env.start()
    assert.deepEqual([task.status, task.convTitle, env.slot().convTitle], ['running', null, null])
  } finally {
    env.cleanup()
  }
})

test('a card that is not drawn yet although its row is marked is looked for again', async () => {
  await beside('ask', true, [earlier('old', { state: 'waiting' })], async (env, poll) => {
    wait(env, 'ask', MINE)
    env.app.open = env.app.conversation(MINE)
    const render = env.app.render
    env.app.render = () => render.call(env.app).replace(/^.*(?:button 取消|button 允许)$/gm, '')
    assert.equal((await poll()).status, 'running')
    env.app.render = render
    env.app.open = env.app.conversation('chat-0')
    assert.equal((await poll()).status, 'needs_approval')
  })
})

test('a row that names another task is not opened', async () => {
  const env = createEnv('ask', unrelated(12))
  try {
    saveConfig({ maxAppSlots: 2 }, env.stateDir)
    env.app.titleDelayMs = 9_000
    const task = await env.start()
    env.app.titleDelayMs = 60_000
    await env.start()
    await env.app.sleep(10_000)
    env.app.open = env.app.conversation('chat-0')
    wait(env, 'ask', 'new-2')
    env.app.log.length = 0
    assert.equal((await watch(env, task)()).status, 'running')
    assert.deepEqual(env.app.log, [])
  } finally {
    env.cleanup()
  }
})

test('before Gemini has named it, the row itself says whose conversation it is', async () => {
  const env = createEnv('ask', unrelated(12))
  try {
    env.app.titleDelayMs = 60_000
    const tasks = await send(env, ['一', '二', '三'])
    env.app.open = env.app.conversation('chat-0')
    wait(env, 'ask', 'new-1', 'new-3')
    env.app.log.length = 0
    const states = []
    for (const task of tasks) states.push((await watch(env, task)()).status)
    assert.deepEqual([states, env.app.log], [['needs_approval', 'running', 'needs_approval'], []])
    assert.deepEqual(tasks.map(({ id }) => loadTask(id, env.stateDir)?.convTitle), [null, null, null])
  } finally {
    env.cleanup()
  }
})

test('an approval stays reported when newer conversations push the task out of view', async () => {
  await beside('ask', true, [], async (env, poll) => {
    wait(env, 'ask', MINE)
    assert.equal((await poll()).status, 'needs_approval')
    env.app.conversations.unshift(...unrelated(9), earlier('stranger', { title: '别的事', state: 'waiting' }))
    env.app.conversations.unshift(env.app.conversations.splice(9, 1)[0])
    env.app.log.length = 0
    for (let round = 0; round < 5; round++) assert.equal((await poll()).status, 'needs_approval')
    assert.deepEqual(opened(env), ['open:stranger'])
  })
})

test('a task reported before it had a name runs again once approved, also when nobody saw it happen', async () => {
  const env = createEnv('ask', unrelated(12))
  try {
    env.app.titleDelayMs = 9_000
    const task = await env.start()
    env.app.open = env.app.conversation('chat-0')
    wait(env, 'ask', MINE)
    const poll = watch(env, task)
    assert.equal((await poll()).status, 'needs_approval')
    await env.app.sleep(10_000)
    env.app.conversation(MINE).state = 'running'
    env.app.log.length = 0
    assert.equal((await poll()).status, 'running')
    assert.deepEqual(env.app.log, [])
  } finally {
    env.cleanup()
  }
})

test('three tasks in a row get their own approval from full access, and nobody else does', async () => {
  const env = createEnv('full_access', [earlier('old', { title: '更早的事', state: 'waiting' }), ...unrelated(12)])
  try {
    env.app.titleDelayMs = 9_000
    const tasks = await send(env, ['整理待办', '核对清单', '检查日志'])
    await env.app.sleep(20_000)
    for (const name of ['new-1', 'new-2', 'new-3']) env.app.conversation(name).state = 'waiting'
    const polls = tasks.map((task) => watch(env, task))
    env.app.log.length = 0
    for (let round = 0; round < 3; round++) for (const poll of polls) assert.equal((await poll()).status, 'running')
    assert.deepEqual(env.app.log.filter((entry) => !entry.startsWith('open:')).sort(), ['allow:new-1', 'allow:new-2', 'allow:new-3'])
    assertOwnTitles(env, tasks)
  } finally {
    env.cleanup()
  }
})

test('cancel finds a task whose title was never on record, and leaves unread chats unread', async () => {
  const others = [earlier('unread', { title: '别的事', unread: true }), earlier('old', { state: 'running' })]
  for (const state of ['running', 'waiting'] as const) {
    await beside('ask', false, others, async (env, _poll, task) => {
      env.app.conversation(MINE).state = state
      env.app.conversations.push(env.app.conversations.shift()!)
      env.app.conversations.splice(3, 0, env.app.conversations.pop()!)
      assert.equal((await env.orch.cancel(task.id)).error, null)
      assert.deepEqual(env.app.log, ['open:old', `open:${MINE}`, `${state === 'running' ? 'stop' : 'deny'}:${MINE}`])
    })
  }
})

test('followup of a task whose title was never on record needs its conversation on screen', async () => {
  for (const onScreen of [true, false]) {
    await beside('ask', false, [earlier('old', { state: 'running' })], async (env, _poll, task) => {
      await env.finish(task)
      if (onScreen) env.app.open = env.app.conversation(MINE)
      const asked = await env.orch.startFollowup({ taskId: task.id, text: '再补一条' })
      assert.deepEqual([asked.status, asked.maybeSent ?? false], [onScreen ? 'running' : 'failed', false])
      assert.deepEqual(env.app.log, onScreen ? [`write:${MINE}`, `send:${MINE}`] : [])
      if (!onScreen) assert.match(asked.error ?? '', /还没有记下对话标题.*没有操作任何对话/)
    })
  }
})
