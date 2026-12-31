import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { saveConfig } from '../src/core/config.ts'
import { loadTask } from '../src/core/store.ts'
import type { TaskRecord } from '../src/core/types.ts'
import { createEnv, MINE, unrelated, type Env } from './support/app-env.ts'
import { commitAll, git, initRepo, withFakeGit, write } from './support/git-repo.ts'

interface Round {
  env: Env
  /** The root of the working tree the task directory is in. */
  repo: string
}

async function withEnv(run: (round: Round) => Promise<void>): Promise<void> {
  const env = createEnv('ask', unrelated(3))
  try {
    await run({ env, repo: env.projectDir })
  } finally {
    env.cleanup()
  }
}

/** null is what a task reports when it cannot tell. */
const reported = (env: Env, task: TaskRecord): boolean | null =>
  loadTask(task.id, env.stateDir)!.workspace?.changed ?? null

const start = (env: Env, projectDir = env.projectDir) =>
  env.orch.startTask({ briefText: '任务', projectDir, target: 'app' })

const nothing = () => {}

const CASES: {
  name: string
  expected: boolean
  setup?: (repo: string) => void
  during: (repo: string) => void
}[] = [
  { name: 'nothing happens', expected: false, during: nothing },
  {
    name: 'nothing happens in a tree that was already dirty',
    expected: false,
    setup: (repo) => {
      write(repo, 'a.txt', 'dirty\n')
      write(repo, 'untracked.txt', 'x')
    },
    during: nothing,
  },
  { name: 'a file is added', expected: true, during: (repo) => write(repo, 'new.txt', 'x') },
  { name: 'a file is edited', expected: true, during: (repo) => write(repo, 'a.txt', 'edited\n') },
  { name: 'a file is deleted', expected: true, during: (repo) => rmSync(path.join(repo, 'a.txt')) },
  {
    name: 'a file that was already edited is edited again',
    expected: true,
    setup: (repo) => write(repo, 'a.txt', 'dirty\n'),
    during: (repo) => write(repo, 'a.txt', 'dirty, and then some\n'),
  },
  {
    name: 'a file joins an untracked directory',
    expected: true,
    // Deeper down, where the untracked directory's own modification time does not move.
    setup: (repo) => write(repo, 'drafts/deep/one.md', 'x'),
    during: (repo) => write(repo, 'drafts/deep/two.md', 'x'),
  },
  {
    name: 'the change is committed',
    expected: true,
    during: (repo) => {
      write(repo, 'a.txt', 'edited\n')
      commitAll(repo)
    },
  },
  {
    name: 'another branch is checked out',
    expected: true,
    setup: (repo) => {
      git(repo, 'checkout', '-q', '-b', 'other')
      write(repo, 'a.txt', 'other\n')
      commitAll(repo)
      git(repo, 'checkout', '-q', 'main')
    },
    during: (repo) => void git(repo, 'checkout', '-q', 'other'),
  },
]

for (const { name, expected, setup, during } of CASES) {
  test(`workspace: ${name} → ${expected}`, async () => {
    await withEnv(async ({ env, repo }) => {
      initRepo(repo)
      setup?.(repo)
      const task = await start(env)
      assert.equal(reported(env, task), null, 'not known while the task runs')
      during(repo)
      await env.finish(task)
      assert.equal(reported(env, task), expected)
    })
  })
}

test('workspace: a directory outside any repository → null', async () => {
  await withEnv(async ({ env }) => {
    const task = await start(env)
    write(env.projectDir, 'new.txt', 'x')
    await env.finish(task)
    assert.equal(reported(env, task), null)
  })
})

test('workspace: the whole working tree counts when the task runs in a subdirectory', async () => {
  await withEnv(async ({ env, repo }) => {
    initRepo(repo)
    const task = await start(env, path.join(repo, 'sub'))
    write(repo, 'a.txt', 'edited\n')
    await env.finish(task)
    assert.equal(reported(env, task), true)
  })
})

for (const [where, expected] of [['the linked worktree', true], ['the main checkout', false]] as const) {
  test(`workspace: a task in a linked worktree, a change in ${where} → ${expected}`, async () => {
    await withEnv(async ({ env }) => {
      const main = path.join(path.dirname(env.projectDir), 'main')
      initRepo(main)
      git(main, 'worktree', 'add', '-q', '-b', 'linked', env.projectDir)
      const task = await start(env)
      write(expected ? env.projectDir : main, 'new.txt', 'x')
      await env.finish(task)
      assert.equal(reported(env, task), expected)
    })
  })
}

test('workspace: the state is read before the message goes out', async () => {
  await withEnv(async ({ env, repo }) => {
    initRepo(repo)
    const send = env.driver.dispatch.bind(env.driver)
    env.driver.dispatch = async (input) => {
      write(repo, 'quick.txt', 'written while the send was still being confirmed')
      return send(input)
    }
    const task = await start(env)
    await env.finish(task)
    assert.equal(reported(env, task), true)
  })
})

test('workspace: a git that fails changes neither the send nor the outcome → null', async () => {
  await withEnv(async ({ env, repo }) => {
    initRepo(repo)
    await withFakeGit('echo "fatal: broken" >&2; exit 128', async () => {
      const task = await start(env)
      assert.equal(task.status, 'running')
      await env.finish(task)
      assert.equal(reported(env, task), null)
    })
  })
})

test('workspace: a git that fails only at the end → null, not unchanged', async () => {
  await withEnv(async ({ env, repo }) => {
    initRepo(repo)
    const task = await start(env)
    await withFakeGit('exit 128', () => env.finish(task))
    assert.equal(loadTask(task.id, env.stateDir)!.status, 'done')
    assert.equal(reported(env, task), null)
  })
})

test('workspace: each follow-up is judged on its own round', async () => {
  await withEnv(async ({ env, repo }) => {
    initRepo(repo)
    const first = await start(env)
    write(repo, 'new.txt', 'x')
    await env.finish(first)
    assert.equal(reported(env, first), true)

    const second = await env.orch.startFollowup({ taskId: first.id, text: '再补一条' })
    assert.equal(reported(env, second), null)
    await env.finish(second)
    assert.equal(reported(env, second), false)

    const third = await env.orch.startFollowup({ taskId: first.id, text: '再改一下' })
    write(repo, 'more.txt', 'x')
    await env.finish(third)
    assert.equal(reported(env, third), true)
  })
})

test('workspace: a follow-up that throws leaves the previous round as it was', async () => {
  await withEnv(async ({ env, repo }) => {
    initRepo(repo)
    const task = await start(env)
    write(repo, 'new.txt', 'x')
    await env.finish(task)
    const previous = loadTask(task.id, env.stateDir)!.workspace
    env.driver.dispatch = async () => {
      throw new Error('window gone')
    }
    await assert.rejects(env.orch.startFollowup({ taskId: task.id, text: '再补一条' }), /window gone/)
    assert.deepEqual(loadTask(task.id, env.stateDir)!.workspace, previous)
    assert.equal(reported(env, task), true)
  })
})

for (const maybeSent of [true, false]) {
  test(`workspace: a send that failed (maybeSent ${maybeSent}) → null, first round and follow-up`, async () => {
    await withEnv(async ({ env, repo }) => {
      initRepo(repo)
      const done = await start(env)
      await env.finish(done)
      env.driver.dispatch = async () => {
        write(repo, 'new.txt', 'x')
        return { ok: false, maybeSent, error: 'x' }
      }
      const followup = await env.orch.startFollowup({ taskId: done.id, text: '再补一条' })
      assert.equal(followup.status, 'failed')
      assert.equal(reported(env, followup), null)
      // The slot of a send that may have gone out waits for the user.
      if (maybeSent) await env.orch.releaseSlot('app-1')
      const task = await start(env)
      assert.equal(task.status, 'failed')
      assert.equal(reported(env, task), null)
    })
  })
}

/** How a task is ended by the bridge, which then has to stop Gemini. */
const STOPPED_BY_BRIDGE: { name: string; end: (env: Env, task: TaskRecord) => Promise<TaskRecord> }[] = [
  { name: 'cancelled', end: (env, task) => env.orch.cancel(task.id) },
  { name: 'timed out', end: (env, task) => env.orch.pollUntilSettled(task.id, 1) },
  {
    name: 'left waiting for approval too long',
    end: async (env, task) => {
      saveConfig({ approvalTimeoutMin: 10 }, env.stateDir)
      Object.assign(env.app.conversation(MINE), { state: 'waiting', question: '要运行这个命令吗？' })
      assert.equal((await env.orch.pollOnce(task.id))?.status, 'needs_approval')
      env.app.clock += 11 * 60_000
      return (await env.orch.pollOnce(task.id))!
    },
  },
]

const STOPS: { name: string; confirmed: boolean; stop: () => Promise<boolean> }[] = [
  { name: 'stop confirmed', confirmed: true, stop: async () => true },
  { name: 'stop not confirmed', confirmed: false, stop: async () => false },
  {
    name: 'stop threw',
    confirmed: false,
    stop: async () => {
      throw new Error('window gone')
    },
  },
]

for (const { name, end } of STOPPED_BY_BRIDGE) {
  for (const { name: how, confirmed, stop } of STOPS) {
    test(`workspace: a task ${name}, ${how} → ${confirmed ? true : null}`, async () => {
      await withEnv(async ({ env, repo }) => {
        initRepo(repo)
        const task = await start(env)
        write(repo, 'new.txt', 'x')
        env.driver.stopTask = stop
        const ended = await end(env, task)
        assert.ok(ended.status === 'cancelled' || ended.status === 'failed', ended.status)
        const expected = confirmed ? true : null
        assert.equal(reported(env, task), expected)
        assert.equal(ended.workspace?.changed ?? null, expected, 'the returned record agrees')
      })
    })
  }
}

test('workspace: a follow-up started while the previous round is still being stopped is not judged by it', async () => {
  await withEnv(async ({ env, repo }) => {
    initRepo(repo)
    const task = await start(env)
    write(repo, 'new.txt', 'x')
    env.driver.stopTask = async () => {
      // Allowed by hand once the task has ended, and then a follow-up can go out.
      env.app.conversation(MINE).state = 'idle'
      await env.orch.releaseSlot('app-1')
      assert.equal((await env.orch.startFollowup({ taskId: task.id, text: '再补一条' })).status, 'running')
      return true
    }
    await env.orch.cancel(task.id)
    assert.equal(loadTask(task.id, env.stateDir)!.status, 'running')
    assert.equal(reported(env, task), null)
  })
})

test('workspace: cancelled while the message is still going out → null', async () => {
  await withEnv(async ({ env, repo }) => {
    initRepo(repo)
    const send = env.driver.dispatch.bind(env.driver)
    env.driver.dispatch = async (input) => {
      // A conversation that has nothing to do yet looks stopped, and the message only goes out afterwards.
      env.driver.stopTask = async () => true
      await env.orch.cancel(input.taskId)
      const res = await send(input)
      write(repo, 'late.txt', 'x')
      return res
    }
    const task = await start(env)
    assert.equal(task.status, 'cancelled')
    assert.equal(reported(env, task), null)
  })
})
