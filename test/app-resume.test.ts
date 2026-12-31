import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { saveConfig } from '../src/core/config.ts'
import type { PermissionLevel, TaskRecord } from '../src/core/types.ts'
import { createEnv, earlier, MINE, TITLE, unrelated, type Env } from './support/app-env.ts'
import type { FakeConversation } from './support/fake-gemini-app.ts'

/**
 * What is on record about the title of the task, and whether another conversation has it. A title that comes up while
 * the row still waits is read right away, so without one Gemini has not named the conversation yet.
 */
const KINDS = ['unique title', 'repeated title', 'no title on record'] as const
const UNNAMED_MS = 60_000
type Kind = (typeof KINDS)[number]

interface Scene {
  env: Env
  task: TaskRecord
  poll: () => Promise<TaskRecord>
}

/** A task that was reported as waiting for approval. The user is in another conversation, its row is in view. */
async function reported(
  kind: Kind,
  run: (scene: Scene) => Promise<void>,
  permission: PermissionLevel = 'ask',
  others: FakeConversation[] = kind === 'repeated title' ? [earlier('old')] : [],
): Promise<void> {
  const env = createEnv(permission, [...others, ...unrelated(12)])
  try {
    env.app.titleDelayMs = kind === 'no title on record' ? UNNAMED_MS : 2_000
    const task = await env.start()
    env.app.open = env.app.conversation('chat-0')
    Object.assign(env.app.conversation(MINE), { state: 'waiting', folder: 'elsewhere' })
    const { orch } = env.startProcess()
    const poll = async () => (await orch.pollOnce(task.id))!
    assert.equal((await poll()).status, 'needs_approval')
    env.app.open = env.app.conversation('chat-0')
    await env.app.sleep(10_000)
    assert.equal((await poll()).convTitle, kind === 'no title on record' ? null : TITLE)
    env.app.log.length = 0
    await run({ env, task, poll })
  } finally {
    env.cleanup()
  }
}

/**
 * Newer conversations, one per poll, until the task's row has been out of view for a while. One with the same title is
 * among them if asked for. The user stays away from the task's conversation.
 */
async function pushOut({ env, poll }: Scene, repeat = false): Promise<void> {
  // One that was below the task's row and now is above it, so that it is the last one left when that row goes.
  env.app.raise(env.app.conversation('chat-1'))
  assert.equal((await poll()).status, 'needs_approval')
  for (let i = 0; i < 8; i++) {
    env.app.conversations.unshift(earlier(`later-${i}`, { title: repeat && i === 3 ? TITLE : `新的事 ${i}` }))
    env.app.open = env.app.conversation('chat-0')
    const polled = await poll()
    assert.deepEqual([i, polled.status, polled.approvalPrompt !== null], [i, 'needs_approval', true])
  }
  env.app.open = env.app.conversation('chat-0')
  env.app.log.length = 0
}

for (const kind of KINDS) {
  test(`an approval stays reported while the row of the task is out of view, ${kind}`, async () => {
    await reported(kind, async (scene) => {
      const { env, task, poll } = scene
      await pushOut(scene, true)
      for (let round = 0; round < 30; round++) {
        await env.app.sleep(UNNAMED_MS / 20)
        assert.equal((await poll()).status, 'needs_approval')
      }
      assert.deepEqual(env.app.log, [])

      env.app.open = env.app.conversation(MINE)
      assert.equal((await poll()).status, 'needs_approval')
      env.app.answer(MINE, 'running')
      const resumed = await poll()
      assert.deepEqual([resumed.status, resumed.approvalPrompt, env.app.log], ['running', null, []])
      writeFileSync(task.resultPath, 'ok\nDONE\n', 'utf8')
      assert.equal((await poll()).status, 'done')
    })
  })

  for (const state of ['running', 'idle'] as const) {
    const answer = state === 'running' ? 'allowed' : 'refused'
    test(`the task runs again after its card was ${answer} between two polls, ${kind}`, async () => {
      await reported(kind, async ({ env, poll }) => {
        // Neither a newer conversation nor other activity hides what happened to its row.
        env.app.conversations.unshift(earlier('later', { title: '新的事' }))
        assert.equal((await poll()).status, 'needs_approval')
        env.app.raise(env.app.conversation('chat-1'))
        env.app.answer(MINE, state)
        await env.app.sleep(UNNAMED_MS)
        assert.equal((await poll()).status, 'running')
        assert.deepEqual(env.app.log, [])
      })
    })
  }

  test(`a card answered out of view leaves the task waiting until it is done, ${kind}`, async () => {
    await reported(kind, async (scene) => {
      const { env, task, poll } = scene
      await pushOut(scene, true)
      env.app.conversation(MINE).state = 'running'
      for (let round = 0; round < 3; round++) assert.equal((await poll()).status, 'needs_approval')
      writeFileSync(task.resultPath, 'ok\nDONE\n', 'utf8')
      const done = await poll()
      assert.deepEqual([done.status, done.approvalPrompt, env.slot().status, env.app.log], ['done', null, 'idle', []])
    })
  })

  const known = kind === 'no title on record'
  test(`a row that comes back into view ${known ? 'counts if it names the task' : 'may be that of another conversation'}, ${kind}`, async () => {
    await reported(kind, async (scene) => {
      const { env, poll } = scene
      await pushOut(scene, true)
      env.app.answer(MINE, 'running')
      for (let round = 0; round < 3; round++) assert.equal((await poll()).status, known ? 'running' : 'needs_approval')
      assert.deepEqual(env.app.log, [])
    })
  })
}

test('a row that went out of view is not taken to be back when one from below it moves up', async () => {
  await reported('unique title', async (scene) => {
    const { env, poll } = scene
    await pushOut(scene)
    env.app.conversations.unshift(...unrelated(30).map((c, i) => ({ ...c, name: `newest-${i}`, title: `更新的事 ${i}` })))
    env.app.raise(env.app.conversation('chat-0'))
    env.app.conversations.unshift(earlier('other'))
    for (let round = 0; round < 3; round++) assert.equal((await poll()).status, 'needs_approval')
  })
})

test('other cards that wait are not opened again after the conversation of the task was on screen', async () => {
  await reported('repeated title', async ({ env, poll }) => {
    env.app.open = env.app.conversation(MINE)
    env.app.answer(MINE, 'running')
    assert.equal((await poll()).status, 'running')
    env.app.open = env.app.conversation('chat-0')
    for (let round = 0; round < 3; round++) assert.equal((await poll()).status, 'running')
    assert.deepEqual(env.app.log, [])
  }, 'ask', [earlier('old', { state: 'waiting' })])
})

test('the approval of another task with the title says nothing about a task out of view', async () => {
  await reported('unique title', async (scene) => {
    const { env, poll } = scene
    await pushOut(scene)
    env.app.conversations.unshift(earlier('other', { state: 'waiting' }))
    assert.equal((await poll()).status, 'needs_approval')
    env.app.answer('other', 'running')
    for (let round = 0; round < 3; round++) assert.equal((await poll()).status, 'needs_approval')
  })
})

test('a conversation with the title that comes up just as the row of the task leaves the view is not taken for it', async () => {
  const others = [...unrelated(12).map((c) => ({ ...c, name: `more-${c.name}` })), earlier('old')]
  await reported('unique title', async ({ env, poll }) => {
    env.app.conversations.unshift(...[0, 1, 2, 3, 4].map((i) => earlier(`later-${i}`, { title: `新的事 ${i}` })))
    assert.equal((await poll()).status, 'needs_approval')
    env.app.raise(env.app.conversation('old'))
    assert.equal((await poll()).status, 'needs_approval')
  }, 'ask', others)
})

test('a sidebar the user has scrolled says nothing about the rows above', async () => {
  const others = [...unrelated(3).map((c) => ({ ...c, name: `more-${c.name}` })), earlier('old')]
  await reported('unique title', async ({ env, poll }) => {
    env.app.topRow = 2
    assert.equal((await poll()).status, 'needs_approval')
    env.app.topRow = 0
    env.app.answer(MINE, 'running')
    assert.equal((await poll()).status, 'running')
    assert.deepEqual(env.app.log, [])
  }, 'ask', others)
})

test('a card that is missing on screen does not count while the row still waits', async () => {
  await reported('unique title', async ({ env, poll }) => {
    env.app.open = env.app.conversation(MINE)
    const render = env.app.render
    env.app.render = () => render.call(env.app).replace(/^.*(?:button 取消|button 允许)$/gm, '')
    assert.equal((await poll()).status, 'needs_approval')
    env.app.render = render
    env.app.answer(MINE, 'running')
    assert.equal((await poll()).status, 'running')
  })
})

test('safe_auto keeps an approval reported as well when a task without a title goes out of view', async () => {
  await reported('no title on record', async (scene) => {
    await pushOut(scene)
    assert.deepEqual(scene.env.app.log, [])
  }, 'safe_auto')
})

const LIMIT_MIN = 10

/** The task has waited for as long as an approval may take. */
async function overdue(run: (scene: Scene) => Promise<void>): Promise<void> {
  for (const kind of KINDS) {
    await reported(kind, async (scene) => {
      saveConfig({ approvalTimeoutMin: LIMIT_MIN }, scene.env.stateDir)
      // Only with a repeated title was the card read before; otherwise what is on record is the text of the row.
      await pushOut(scene, kind === 'repeated title')
      await run(scene)
    })
  }
}

test('an approval nobody gives still times out while its row is out of view', async () => {
  await overdue(async ({ env, task }) => {
    const from = env.app.clock
    // Without a title the conversation can only be found at the top of the sidebar.
    const found = task.convTitle !== null
    // On this clock waiting forever is a loop that no test timeout can stop.
    const { sleep } = env.app
    Object.assign(env.app, {
      sleep: async (ms: number) => {
        assert.ok(env.app.clock - from <= (LIMIT_MIN + 1) * 60_000, 'still waiting after the limit')
        await sleep(ms)
      },
    })
    const settled = await env.startProcess().orch.pollUntilSettled(task.id)
    assert.deepEqual([settled.status, settled.reason], ['failed', 'approval_timeout'])
    assert.ok(env.app.clock - from <= (LIMIT_MIN + 1) * 60_000)
    assert.deepEqual([env.slot().status, env.app.conversation(MINE).state], found ? ['idle', 'idle'] : ['error', 'waiting'])
    assert.deepEqual(env.app.touchedOutside(MINE), [])
  })
})

test('a card that was answered unseen is noticed before the approval times out', async () => {
  await overdue(async ({ env, task, poll }) => {
    if (task.convTitle === null) return
    env.app.conversation(MINE).state = 'running'
    await env.app.sleep(LIMIT_MIN * 60_000)
    const polled = await poll()
    assert.deepEqual([polled.status, polled.reason, env.slot().status], ['running', null, 'busy'])
    assert.deepEqual([env.app.conversation(MINE).state, env.app.touchedOutside('')], ['running', []])
  })
})

test('without a limit an approval out of view is waited for, however long it takes', async () => {
  await reported('repeated title', async (scene) => {
    await pushOut(scene, true)
    await scene.env.app.sleep(24 * 60 * 60_000)
    assert.equal((await scene.poll()).status, 'needs_approval')
    assert.deepEqual(scene.env.app.log, [])
  })
})
