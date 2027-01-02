// A new Gemini.app task goes into a new conversation, also right after another was stopped: the window looks like a new
// chat then, and is not one. Commands, pollers and drivers are the real ones: see outside.ts.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { BridgeLanguage } from '../src/core/i18n.ts'
import { reasonText } from '../src/core/reasons.ts'
import type { FakeConversation, FakeGeminiApp } from './support/fake-gemini-app.ts'
import { withOutside, type Outside } from './support/outside.ts'

const MINE: FakeConversation = { name: 'mine', title: 'Holiday plans', sent: ['where to go in May'], reply: 'South.', state: 'idle' }

/** What is done to send a second task right after a first was stopped. The text of that is taken out last. */
const LEFT = ['new-chat', 'library', 'new-chat', 'write:new-chat', 'write:new-chat', 'send:new-2']

const dispatch = ({ cli, projectDir }: Outside, t: TestContext, text: string) =>
  cli(t, 'dispatch', '--target', 'app', '--dir', projectDir, '--brief-text', text, '--background')

/** Sends a task and stops it within seconds. Gemini has not named its conversation by then. */
async function stopOne(world: Outside, t: TestContext) {
  const { app, cli, slot } = world
  app.titleDelayMs = 60_000
  const { task_id: id, status } = await dispatch(world, t, 'the first')
  assert.equal(status, 'running')
  await cli(t, 'cancel', '--task-id', id)
  assert.deepEqual([app.open, app.conversation('new-1').state], [null, 'idle'])
  // Its conversation is not on screen any more, so the bridge may not have seen that it stopped.
  if (slot('app-1').status === 'error') await cli(t, 'slots', '--release', 'app-1')
  app.log.length = 0
  return id
}

/** The tasks each conversation has got something of. */
const tasksIn = ({ app }: Outside) =>
  Object.fromEntries(app.conversations.map((one) => [one.name, one.sent.map((text) => text.match(/\.gemini-bridge\/([\w-]+?)(?:-fu-[\d-]+)?\/brief\.md/)?.[1] ?? text)]))

test('a task that comes right after another was stopped gets a conversation of its own', async (t) => {
  await withOutside({}, async (world) => {
    const { app } = world
    app.conversations.push(structuredClone(MINE))
    const first = await stopOne(world, t)
    const second = await dispatch(world, t, 'the second')
    assert.deepEqual([second.status, second.error], ['running', undefined])
    assert.deepEqual(tasksIn(world), { 'new-2': [second.task_id], 'new-1': [first], mine: MINE.sent })
    // It went there without a look at any other conversation.
    assert.deepEqual(app.log, LEFT)
  })
})

// Word for word what the bridge has written for a task, or else it is the user's.
for (const [whose, draft] of [
  ['of the user', () => 'where to go in May'],
  ['the user went on with', (left: string) => `${left} But in English.`],
  ['the user began with a line of their own', (left: string) => `Please: ${left}`],
  ['for a task the bridge does not know', (left: string) => left.replaceAll(/\d{8}-\d{6}-\w{6}/g, '20260101-080000-abcdef')],
] as const)
  test(`a text in the input box ${whose} stays there, and nothing is sent`, async (t) => {
    await withOutside({}, async (world) => {
      const { app } = world
      const first = await stopOne(world, t)
      const text = draft(app.draft)
      app.draft = text
      const reply = await dispatch(world, t, 'the second')
      assert.deepEqual([reply.status, reply.error, reply.attention.code], ['failed', reasonText('zh').appTextInTheWay, 'not_sent'])
      assert.deepEqual([tasksIn(world), app.log, app.draft], [{ 'new-1': [first] }, ['new-chat'], text])
    })
  })

// Gemini makes titles up from what the user wrote, so they may read like a button of its window.
for (const title of ['提交 周报模板', 'Send the invoices', '任务', 'Task'])
  test(`a new task is sent with a conversation titled “${title}” in the sidebar`, async (t) => {
    await withOutside({}, async (world) => {
      const { app } = world
      app.conversations.push({ ...structuredClone(MINE), title })
      const { task_id: id, status, error } = await dispatch(world, t, 'the task')
      assert.deepEqual([status, error], ['running', undefined])
      assert.deepEqual(tasksIn(world), { 'new-1': [id], mine: MINE.sent })
      // The window was at an empty new chat already.
      assert.deepEqual(app.log, ['write:new-chat', 'send:new-1'])
    })
  })

for (const title of ['提交 周报模板', 'Send the invoices'])
  test(`so is one that comes right after another was stopped (“${title}”)`, async (t) => {
    await withOutside({}, async (world) => {
      const { app } = world
      const first = await stopOne(world, t)
      app.conversations.push({ ...structuredClone(MINE), title })
      const { task_id: id, status, error } = await dispatch(world, t, 'the second')
      assert.deepEqual([status, error], ['running', undefined])
      assert.deepEqual(tasksIn(world), { 'new-2': [id], 'new-1': [first], mine: MINE.sent })
      assert.deepEqual(app.log, LEFT)
    })
  })

/** The error says what to do here. Not every one does, so the next step has something for those as well, after that. */
const FIRST_AS_THE_ERROR_SAYS = {
  zh: /^错误里写了怎么做.*照着做.*没写.*确认 Gemini\.app 已打开并登录.*再发一次/,
  en: /^If the error says what to do, .* first\. If it does not, check that Gemini\.app is open and signed in\. .*send it again/,
}
for (const language of ['zh', 'en'] as BridgeLanguage[])
  test(`Gemini.app does not go to a new chat: nothing is sent, and the task may be sent again (${language})`, async (t) => {
    await withOutside({ language }, async (world) => {
      const { app, cli, call, slot, task } = world
      const first = await stopOne(world, t)
      const left = app.draft
      app.library = 'missing'
      const second = await dispatch(world, t, 'the second')
      const { task_id: id } = second
      // The text is the only sign of the first task, so it is still there for the next try.
      assert.deepEqual([tasksIn(world), app.log, app.draft], [{ 'new-1': [first] }, ['new-chat'], left])
      for (const seen of [second, await cli(t, 'status', '--task-id', id), await call('status', { task_id: id })]) {
        assert.deepEqual(
          [seen.status, seen.reason, seen.error, seen.attention.code, seen.attention.phase, seen.attention.retry_safe],
          ['failed', 'dispatch_failed', reasonText(language).appTextInTheWay, 'not_sent', 'before_send', true],
        )
        assert.match(seen.attention.next_steps[1], FIRST_AS_THE_ERROR_SAYS[language])
      }
      assert.deepEqual([slot('app-1').status, slot('app-1').currentTaskId, task(id).maybeSent], ['idle', null, false])

      // What the error asks for helps.
      app.conversations.push(structuredClone(MINE))
      app.draft = ''
      app.open = app.conversation('mine')
      const again = await dispatch(world, t, 'the second once more')
      assert.deepEqual(tasksIn(world), { 'new-2': [again.task_id], 'new-1': [first], mine: MINE.sent })
    })
  })

// An empty input box would pass for a new chat at the next try, and that would be sent into the conversation of the first.
for (const [what, goesWrong, log, error] of [
  ['Library does not open', (app) => void (app.library = 'stuck'), ['new-chat', 'library'], 'appTextInTheWay'],
  ['New chat does not open after Library', (app, { click }) => {
    app.click = async (...args) => (app.log.at(-1) === 'library' ? { ok: true } : click.apply(app, args))
  }, ['new-chat', 'library'], 'appNewChatFailed'],
  ['the text cannot be taken out', (app, { setValue }) => {
    app.setValue = async (...args) => (args[2] ? setValue.apply(app, args) : { ok: true })
  }, ['new-chat', 'library', 'new-chat'], 'appTextInTheWay'],
  ['the text cannot be taken out, and only the Send button goes', (app, { setValue, render }) => {
    let isGone = false
    app.setValue = async (...args) => (args[2] ? setValue.apply(app, args) : { ok: (isGone = true) })
    app.render = () => (isGone ? render.call(app).replace(/^.*button 提交$/m, '') : render.call(app))
  }, ['new-chat', 'library', 'new-chat'], 'appTextInTheWay'],
] as Array<[string, (app: FakeGeminiApp, real: Pick<FakeGeminiApp, 'click' | 'setValue' | 'render'>) => void, string[], 'appTextInTheWay' | 'appNewChatFailed']>)
  test(`a try that fails on its way to a new chat keeps the text, so that the next one knows as well (${what})`, async (t) => {
    await withOutside({}, async (world) => {
      const { app } = world
      const first = await stopOne(world, t)
      const left = app.draft
      const { click, setValue, render } = app
      goesWrong(app, { click, setValue, render })
      const second = await dispatch(world, t, 'the second')
      assert.deepEqual([second.status, second.error, second.attention.code], ['failed', reasonText('zh')[error], 'not_sent'])
      assert.deepEqual([tasksIn(world), app.log, app.draft], [{ 'new-1': [first] }, log, left])

      Object.assign(app, { library: 'opens', click, setValue, render })
      const again = await dispatch(world, t, 'the second once more')
      assert.deepEqual(tasksIn(world), { 'new-2': [again.task_id], 'new-1': [first] })
    })
  })

test('a text of the user that is in the input box after the way over Library is not taken out', async (t) => {
  await withOutside({}, async (world) => {
    const { app } = world
    const first = await stopOne(world, t)
    const { click } = app
    app.click = async (...args) => {
      const wasInLibrary = app.log.at(-1) === 'library'
      const done = await click.apply(app, args)
      if (wasInLibrary) app.draft = 'where to go in May'
      return done
    }
    const reply = await dispatch(world, t, 'the second')
    assert.deepEqual([reply.status, reply.error, reply.attention.code], ['failed', reasonText('zh').appTextInTheWay, 'not_sent'])
    assert.deepEqual([tasksIn(world), app.draft], [{ 'new-1': [first] }, 'where to go in May'])
  })
})

test('a follow-up still goes into the conversation of its task, also right after another was stopped', async (t) => {
  await withOutside({}, async (world) => {
    const { app, cli, slot } = world
    app.titleDelayMs = 0
    app.nextTitle = 'Tidy the list'
    const { task_id: id } = await dispatch(world, t, 'the one to go on with')
    await cli(t, 'cancel', '--task-id', id)
    const own = app.conversation('new-1')
    own.name = 'own'

    app.nextTitle = 'Another one'
    app.titleDelayMs = 60_000
    const other = await dispatch(world, t, 'the one that is stopped')
    await cli(t, 'cancel', '--task-id', other.task_id)
    if (slot('app-1').status === 'error') await cli(t, 'slots', '--release', 'app-1')
    assert.equal(app.open, null)

    const reply = await cli(t, 'followup', '--task-id', id, '--text', 'go on', '--background')
    assert.deepEqual([reply.status, reply.error], ['running', undefined])
    assert.deepEqual(tasksIn(world), { own: [id, id], 'new-2': [other.task_id] })
  })
})

test('the window stays in a conversation of the user: nothing is even written there', async (t) => {
  await withOutside({}, async (world) => {
    const { app } = world
    app.conversations.push(structuredClone(MINE))
    app.open = app.conversation('mine')
    app.click = async () => ({ ok: true })
    const reply = await dispatch(world, t, 'the task')
    assert.deepEqual([tasksIn(world), app.log], [{ mine: MINE.sent }, []])
    assert.deepEqual([reply.status, reply.error, reply.attention.code], ['failed', reasonText('zh').appNewChatFailed, 'not_sent'])
  })
})

test('the user opens a conversation of their own while the text is being written: nothing is sent there', async (t) => {
  await withOutside({}, async (world) => {
    const { app, slot } = world
    app.conversations.push(structuredClone(MINE))
    const { setValue } = app
    app.setValue = async (...args) => {
      app.open = app.conversation('mine')
      return setValue.apply(app, args)
    }
    const reply = await dispatch(world, t, 'the task')
    assert.deepEqual([tasksIn(world), slot('app-1').status], [{ mine: MINE.sent }, 'idle'])
    // The text is in the input box of that conversation now.
    assert.deepEqual([reply.status, reply.reason, reply.error, reply.attention.code], ['failed', 'dispatch_failed', reasonText('zh').appSwitchedAway(true), 'not_sent'])
  })
})
