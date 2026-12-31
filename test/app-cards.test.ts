import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateConfirmationPolicy } from '../src/core/orchestrator.ts'
import { PERMISSION_LEVELS } from '../src/core/types.ts'
import { findDetectedConfirmation } from '../src/drivers/gemini-app-driver.ts'
import { parseTreeText } from '../src/drivers/orca-computer.ts'
import { createEnv, earlier, MINE, unrelated } from './support/app-env.ts'

const QUESTION = '要允许 Gemini 在你的设备上搜索文件和文件夹名称以查找相关文件夹吗？'

for (const permission of PERMISSION_LEVELS) {
  test(`${permission}: a card of an unknown kind is reported in its own words and never allowed`, async () => {
    const env = createEnv(permission, [earlier('old'), ...unrelated(3)])
    try {
      const task = await env.start()
      Object.assign(env.app.conversation(MINE), { state: 'waiting', question: QUESTION })
      env.app.log.length = 0
      for (let round = 0; round < 5; round++) {
        const polled = await env.orch.pollOnce(task.id)
        assert.deepEqual([polled?.status, polled?.approvalPrompt], ['needs_approval', `搜索文件夹 ${QUESTION}`])
      }
      if (permission !== 'ask') assert.match((await env.orch.pollOnce(task.id))?.approvalReason ?? '', /不认识的确认弹窗/)
      assert.deepEqual(env.app.log, [])
    } finally {
      env.cleanup()
    }
  })

  test(`${permission}: cancel refuses a card of an unknown kind`, async () => {
    const env = createEnv(permission, [earlier('old'), ...unrelated(3)])
    try {
      const task = await env.start()
      Object.assign(env.app.conversation(MINE), { state: 'waiting', question: QUESTION })
      env.app.log.length = 0
      assert.equal((await env.orch.cancel(task.id)).error, null)
      assert.deepEqual([env.app.log, env.slot().status], [[`deny:${MINE}`], 'idle'])
    } finally {
      env.cleanup()
    }
  })
}

test('no level lets a card of an unknown kind through', () => {
  for (const permission of PERMISSION_LEVELS) {
    for (const lang of ['zh', 'en'] as const) {
      assert.equal(evaluateConfirmationPolicy(permission, 'unknown', null, 'project', lang).allow, false)
    }
  }
})

test('cancel only reports a stop it has seen', async () => {
  const cases: Array<{
    name: string
    state: 'running' | 'waiting'
    question?: string
    after: (env: ReturnType<typeof createEnv>) => void
    stopped: boolean
  }> = [
    {
      name: 'the card stays after it was refused',
      state: 'waiting',
      question: QUESTION,
      after: ({ app }) => {
        app.conversation(MINE).state = 'waiting'
      },
      stopped: false,
    },
    {
      name: 'a card shows up after 停止回答 was pressed, and stays',
      state: 'running',
      question: QUESTION,
      after: ({ app }) => {
        app.conversation(MINE).state = 'waiting'
      },
      stopped: false,
    },
    {
      name: 'the reply goes on whatever is pressed',
      state: 'running',
      after: ({ app }) => {
        app.conversation(MINE).state = 'running'
      },
      stopped: false,
    },
    {
      name: 'another conversation comes up',
      state: 'running',
      after: ({ app }) => {
        app.conversations = app.conversations.filter((c) => c.name !== MINE)
        app.open = app.conversation('chat-0')
      },
      stopped: false,
    },
    { name: 'the reply ends', state: 'running', after: () => {}, stopped: true },
    { name: 'the card closes', state: 'waiting', question: QUESTION, after: () => {}, stopped: true },
  ]
  for (const { name, state, question, after, stopped } of cases) {
    const env = createEnv('ask', unrelated(3))
    try {
      const task = await env.start()
      Object.assign(env.app.conversation(MINE), { state, question })
      env.app.onStop = env.app.onDeny = () => after(env)
      env.app.log.length = 0
      const cancelled = await env.orch.cancel(task.id)
      assert.equal(cancelled.status, 'cancelled', name)
      assert.deepEqual([env.slot().status, cancelled.error === null], stopped ? ['idle', true] : ['error', false], name)
      if (!stopped) assert.match(cancelled.error ?? '', /未能确认停止/, name)
      assert.deepEqual(env.app.touchedOutside(MINE), [], name)
      assert.deepEqual(env.app.log.filter((entry) => entry.startsWith('allow:')), [], name)
    } finally {
      env.cleanup()
    }
  }
})

test('cancel also stops a reply that goes on a moment after its card was refused', async () => {
  const env = createEnv('ask', unrelated(3))
  try {
    const task = await env.start()
    const mine = env.app.conversation(MINE)
    mine.state = 'waiting'
    let resumesAt = Infinity
    env.app.onDeny = () => {
      resumesAt = env.app.clock + 1_500
    }
    const render = env.app.render.bind(env.app)
    env.app.render = () => {
      if (env.app.clock >= resumesAt) {
        mine.state = 'running'
        resumesAt = Infinity
      }
      return render()
    }
    env.app.log.length = 0
    assert.equal((await env.orch.cancel(task.id)).error, null)
    assert.deepEqual([env.app.log, mine.state], [[`deny:${MINE}`, `stop:${MINE}`], 'idle'])
  } finally {
    env.cleanup()
  }
})

test('cancel does not claim a stop while a card is open that cannot be refused', async () => {
  const env = createEnv('ask', unrelated(3))
  try {
    const task = await env.start()
    const render = env.app.render.bind(env.app)
    const card = ['container 要运行“write_file”吗？', '\theading 要运行“write_file”吗？', '\tbutton 允许']
    env.app.render = () => [render(), ...card.map((line, i) => `\t\t${line.replace(/^(\t*)/, `$1${900 + i} `)}`)].join('\n')
    env.app.conversation(MINE).state = 'idle'
    assert.match((await env.orch.cancel(task.id)).error ?? '', /未能确认停止/)
  } finally {
    env.cleanup()
  }
})

test('only one 允许 next to one 取消 inside the conversation makes a card', () => {
  const tree = (...card: string[]) =>
    parseTreeText(
      [
        '0 standard window Gemini - 闲聊',
        '\t1 split group',
        '\t\t2 scroll area',
        '\t\t\t3 列表 边栏',
        '\t\t\t\t4 outline row',
        '\t\t\t\t\t5 cell',
        '\t\t\t\t\t\t6 button 允许',
        '\t\t\t\t7 outline row',
        '\t\t\t\t\t8 cell',
        '\t\t\t\t\t\t9 button 取消',
        '\t\t10 scroll area',
        '\t\t\t11 table row',
        '\t\t\t\t12 cell',
        ...card.map((line, i) => `\t\t\t\t\t${line.replace(/^(\t*)/, `$1${20 + i} `)}`),
      ].join('\n'),
    )
  const seen = (...card: string[]) => {
    const hit = findDetectedConfirmation(tree(...card))
    return hit && [hit.kind, hit.title, hit.button.index, hit.denyButton?.index]
  }
  // Two chats titled 允许 and 取消 are no card.
  assert.equal(seen('text 你好'), null)
  assert.deepEqual(seen('container 定位', '\theading 定位', '\ttext 要共享位置吗？', '\tbutton 拒绝', '\tbutton 允许'), [
    'unknown', '定位 要共享位置吗？', 24, 23,
  ])
  assert.equal(seen('container 定位', '\ttext 要共享位置吗？', '\tbutton 允许'), null)
  assert.equal(seen('container 定位', '\ttext 要共享位置吗？', '\tbutton 取消', '\tbutton 允许', '\tbutton 允许'), null)
  assert.equal(seen('container 定位', '\ttext 要共享位置吗？', '\tbutton 取消', '\tbutton (disabled) 允许'), null)
})
