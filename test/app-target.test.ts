// The user may be at work in the window of Gemini.app as well: a message goes to its own conversation or nowhere, and a
// text that the bridge did not write is never touched. Commands, pollers and drivers are the real ones: see outside.ts.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { t as texts, type BridgeLanguage } from '../src/core/i18n.ts'
import { reasonText } from '../src/core/reasons.ts'
import type { FakeConversation } from './support/fake-gemini-app.ts'
import { withOutside, type Outside } from './support/outside.ts'

const DRAFT = 'and what about June'
/** A conversation of the user. That of the task may have the same title. */
const mine = (title = 'Holiday plans'): FakeConversation => ({
  name: 'mine', title, sent: ['where to go in May'], reply: 'South.', state: 'idle',
})

interface Way {
  /** The conversation that the message is for. */
  to: string
  send: (over?: 'cli' | 'mcp') => Promise<Record<string, any>>
}

const dispatch = ({ cli, call, projectDir }: Outside, t: TestContext) => (over = 'cli') =>
  over === 'cli'
    ? cli(t, 'dispatch', '--target', 'app', '--dir', projectDir, '--brief-text', 'the task', '--background')
    : call('dispatch', { target: 'app', dir: projectDir, brief: 'the task', background: true })

/** Everything up to where the message is sent, for each of the three ways into a conversation. */
const WAYS: Array<[string, (world: Outside, t: TestContext) => Promise<Way>]> = [
  ['a new task', async (world, t) => {
    world.app.conversations.push(mine())
    return { to: 'new-1', send: dispatch(world, t) }
  }],
  ['a follow-up', async (world, t) => {
    const { app, cli, call, task } = world
    Object.assign(app, { titleDelayMs: 0, nextTitle: 'Tidy the list' })
    const { task_id: id } = await dispatch(world, t)()
    writeFileSync(task(id).resultPath, 'The answer.\nDONE\n')
    app.conversation('new-1').state = 'idle'
    assert.equal((await cli(t, 'wait', '--task-id', id, '--wait-seconds', '30')).status, 'done')
    app.conversations.push(mine('Tidy the list'))
    return {
      to: 'new-1',
      send: (over = 'cli') =>
        over === 'cli'
          ? cli(t, 'followup', '--task-id', id, '--text', 'go on', '--background')
          : call('followup', { task_id: id, text: 'go on', background: true }),
    }
  }],
  ['a task for a Bridge Slot', async (world, t) => {
    const { app, cli, projectDir } = world
    app.conversations.push(mine(), { ...mine('Bridge Slot 1'), name: 'slot' })
    const { code } = await cli(t, 'prepare-slots', '--count', '1', '--dir', projectDir)
    assert.equal(code, 0)
    return { to: 'slot', send: dispatch(world, t) }
  }],
]

const sentIn = ({ app }: Outside) => Object.fromEntries(app.conversations.map(({ name, sent }) => [name, [...sent]]))

/** The user does something to the window right before or right after a text is written. Returns the texts written. */
function beside({ app }: Outside, when: 'before' | 'after', act: () => unknown): string[] {
  const { setValue } = app
  const written: string[] = []
  app.setValue = async (...args) => {
    const isText = args[2].includes('.gemini-bridge/')
    if (isText) app.setValue = setValue
    if (isText && when === 'before') await act()
    const done = await setValue.apply(app, args)
    if (!isText) return done
    written.push(args[2])
    if (when === 'after') await act()
    return done
  }
  return written
}

function assertNotSent(world: Outside, reply: Record<string, any>, error: string, name = 'what it says'): void {
  assert.deepEqual([reply.status, reply.reason, reply.error], ['failed', 'dispatch_failed', error], name)
  const { code, phase, retry_safe } = reply.attention
  assert.deepEqual([code, phase, retry_safe], ['not_sent', 'before_send', true], name)
  const { status, currentTaskId } = world.slot('app-1')
  assert.deepEqual([status, currentTaskId, world.task(reply.task_id).maybeSent], ['idle', null, false], name)
}

for (const [name, start] of WAYS) {
  test(`${name} is not sent once the user has opened another conversation, and may be sent again`, async (t) => {
    await withOutside({}, async (world) => {
      const { app } = world
      const { to, send } = await start(world, t)
      const before = sentIn(world)
      const openMine = (draft = app.draft) => Object.assign(app, { open: app.conversation('mine'), draft })

      let text = ''
      for (const [what, when, act, isLeft] of [
        ['with a draft in it', 'after', () => openMine(DRAFT), false],
        ['with nothing in its input box', 'after', () => openMine(''), false],
        ['and the text comes along', 'after', () => openMine(), true],
        ['while the text is being written', 'before', () => openMine(''), true],
      ] as const) {
        const written = beside(world, when, act)
        const reply = await send()
        assert.equal(written.length, 1, what)
        text = written[0]
        assert.deepEqual(sentIn(world), before, what)
        // Only said, not done: by now that box is the user's.
        assert.equal(app.draft, isLeft ? text : what === 'with a draft in it' ? DRAFT : '', what)
        assertNotSent(world, reply, reasonText('zh').appSwitchedAway(isLeft), what)
      }

      // The text of the last try may still be where it was meant to go. It is the bridge's own, and makes way.
      Object.assign(app, { open: app.conversations.find((one) => one.name === to) ?? null, draft: text })
      const again = await send('mcp')
      assert.deepEqual([again.status, again.error], ['running', undefined])
      const last = app.conversation(to).sent.at(-1)!
      assert.deepEqual(sentIn(world), { ...before, [to]: [...(before[to] ?? []), last] })
      assert.notEqual(last, text)
    })
  })

  test(`${name} is not written over a text of the user, and is sent when that is gone`, async (t) => {
    await withOutside({}, async (world) => {
      const { app } = world
      const { to, send } = await start(world, t)
      const before = sentIn(world)
      const target = app.conversations.find((one) => one.name === to) ?? null
      const reason = reasonText('zh')
      for (const over of ['cli', 'mcp'] as const) {
        Object.assign(app, { open: target, draft: DRAFT })
        app.log.length = 0
        const reply = await send(over)
        assert.deepEqual([sentIn(world), app.draft], [before, DRAFT])
        assert.deepEqual(app.log.filter((entry) => /^(write|send):/.test(entry)), [])
        assertNotSent(world, reply, target ? reason.appDraftInTheWay : reason.appTextInTheWay)
      }
      // Send is there without a text: something else waits to be sent, and it would go along.
      app.draft = ''
      const { render } = app
      app.render = () => render.call(app).replace(/^(\t*)\d+ button 附加$/m, (line, tabs) => `${line}\n${tabs}990 button 提交`)
      assertNotSent(world, await send(), target ? reason.appDraftInTheWay : reason.appNewChatFailed)
      assert.deepEqual(app.log.filter((entry) => /^(write|send):/.test(entry)), [])
      // The other way round: one day Send may be called something else, and the text stand in the box itself.
      app.draft = DRAFT
      app.render = () => render.call(app).replace(/ button 提交$/m, ' button 发出').replace(/scroll area, Value: .*?, /, 'scroll area, ')
      assertNotSent(world, await send(), reason.appDraftInTheWay)
      assert.deepEqual([app.draft, app.log.filter((entry) => /^(write|send):/.test(entry))], [DRAFT, []])
      app.render = render

      // Blanks are nothing to lose.
      app.draft = '   '
      const reply = await send()
      assert.deepEqual([reply.status, reply.error], ['running', undefined])
      assert.deepEqual(app.log.filter((entry) => /^(write|send):/.test(entry)), [`write:${target ? to : 'new-chat'}`, `send:${to}`])
      const sent = app.conversation(to).sent
      assert.equal(sent.length, (before[to]?.length ?? 0) + 1)
      assert.match(sent.at(-1)!, /^(读 |【追问】).*DONE/)
      assert.deepEqual(sentIn(world).mine, before.mine)
    })
  })

  test(`cancelled before Send is pressed: only what the bridge wrote is taken out of the input box (${name})`, async (t) => {
    await withOutside({}, async (world) => {
      const { app, cli, slot, task } = world
      const { send } = await start(world, t)
      const before = sentIn(world)
      for (const [what, act, expected, isLeft] of [
        ['the user has opened a conversation with a draft', () => Object.assign(app, { open: app.conversation('mine'), draft: DRAFT }), () => DRAFT, false],
        ['the user has added to the text', () => (app.draft += ` ${DRAFT}`), (text: string) => `${text} ${DRAFT}`, true],
        ['the user has done nothing', () => {}, () => '', false],
      ] as const) {
        let cancelling: Promise<Record<string, any>> | undefined
        const written = beside(world, 'after', async () => {
          act()
          const id = slot('app-1').currentTaskId!
          cancelling = cli(t, 'cancel', '--task-id', id)
          while (task(id).status !== 'cancelled') await setTimeout(5)
        })
        // Only one command at a time can be caught, so this one is not one.
        const sent = await send('mcp')
        const cancelled = await cancelling!
        assert.deepEqual([sentIn(world), app.draft], [before, expected(written[0])], what)
        for (const reply of [sent, cancelled])
          assert.deepEqual(
            [reply.status, reply.message, reply.error],
            ['cancelled', texts('zh').nothingSent, isLeft ? reasonText('zh').textLeft.app : undefined],
            what,
          )
        assert.equal(slot('app-1').status, 'idle', what)
        app.draft = ''
        app.open = null
      }
    })
  })
}

test('a message that came back into the input box after a stop makes way for the next one', async (t) => {
  for (const [name, start] of WAYS.slice(1))
    await withOutside({}, async (world) => {
      const { app, cli } = world
      const { to, send } = await start(world, t)
      const conversation = app.conversation(to)
      for (let round = 0; round < 3; round++) {
        const { task_id: id, status, error } = await send()
        assert.deepEqual([status, error], ['running', undefined], `${name}, ${round}`)
        const [came] = conversation.sent.slice(-1)
        assert.deepEqual((await cli(t, 'cancel', '--task-id', id)).error, undefined)
        assert.deepEqual([app.open, app.draft], [conversation, came])
      }
      // Word for word, or else it may be the user's.
      const text = (app.draft += ` ${DRAFT}`)
      const sent = [...conversation.sent]
      assertNotSent(world, await send(), reasonText('zh').appDraftInTheWay)
      assert.deepEqual([app.draft, conversation.sent], [text, sent])
    })
})

test('a new task is not written into a conversation that the user opens while Task mode is being switched on', async (t) => {
  await withOutside({}, async (world) => {
    const { app } = world
    app.conversations.push(mine())
    app.inTaskMode = false
    const { click } = app
    app.click = async (...args) => {
      const done = await click.apply(app, args)
      if (app.log.at(-1) === 'task-mode') Object.assign(app, { click, open: app.conversation('mine'), draft: DRAFT })
      return done
    }
    const reply = await dispatch(world, t)()
    assert.deepEqual([sentIn(world), app.draft, app.log], [{ mine: mine().sent }, DRAFT, ['task-mode']])
    assertNotSent(world, reply, reasonText('zh').appSwitchedAway(false))

    Object.assign(app, { open: null, draft: '', inTaskMode: false })
    assert.equal((await dispatch(world, t)()).status, 'running')
    assert.deepEqual(app.log, ['task-mode', 'task-mode', 'write:new-chat', 'send:new-1'])
  })
})

test('the row of a Bridge Slot is out of view: the task is sent there, and nowhere else', async (t) => {
  await withOutside({}, async (world) => {
    const { app, cli, projectDir } = world
    const others = Array.from({ length: 12 }, (_, i) => ({ ...mine(`Chat ${i}`), name: `chat-${i}` }))
    app.conversations.push(mine(), ...others, { ...mine('Bridge Slot 1'), name: 'slot' })
    assert.equal((await cli(t, 'prepare-slots', '--count', '1', '--dir', projectDir)).code, 0)
    const before = sentIn(world)

    // The user opens another conversation while the sidebar goes back to its top.
    const { setValue } = app
    app.setValue = async (...args) => {
      const done = await setValue.apply(app, args)
      if (app.open?.name === 'slot') Object.assign(app, { setValue, open: app.conversation('mine'), draft: DRAFT })
      return done
    }
    const reply = await dispatch(world, t)()
    assert.deepEqual([sentIn(world), app.draft], [before, DRAFT])
    assert.deepEqual(app.log.filter((entry) => /^(write|send):/.test(entry)), [])
    assertNotSent(world, reply, reasonText('zh').appSwitchedAway(false))

    assert.equal((await dispatch(world, t)()).status, 'running')
    assert.deepEqual(app.log.slice(-2), ['write:slot', 'send:slot'])
    assert.equal(app.conversation('slot').sent.length, 2)
  })
})

for (const language of ['zh', 'en'] as BridgeLanguage[])
  test(`the command says why a follow-up was not sent, and where its text is (${language})`, async (t) => {
    await withOutside({ language }, async (world) => {
      const { app, say } = world
      const { send } = await WAYS[1][1](world, t)
      const said = reasonText(language)
      beside(world, 'after', () => (app.open = app.conversation('mine')))
      const { task_id: id } = await send()
      const shown = await say(t, 'status', '--task-id', id)
      assert.ok(shown.includes(said.appSwitchedAway(true)), shown)
      assert.ok(shown.includes(texts(language).nothingSent), shown)
      assert.notEqual(said.appSwitchedAway(true), said.appSwitchedAway(false))
    })
  })
