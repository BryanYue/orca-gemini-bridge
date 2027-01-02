// The Gemini page opens slowly, somewhere else, or not at all. A task is sent as soon as the page can be used, and is not
// sent if it did not open. Commands, pollers and scripts are the real ones: see outside.ts.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import type { BridgeLanguage } from '../src/core/i18n.ts'
import { getEventsPath } from '../src/core/paths.ts'
import { reasonText } from '../src/core/reasons.ts'
import type { Opening } from './support/fake-ego-lite.ts'
import { El } from './support/fake-gemini-tab.ts'
import { withOutside, type Outside } from './support/outside.ts'

const SPACE = 'gemini-bridge-web-1'
const ROUNDS = ['first round', 'follow-up'] as const
type Round = (typeof ROUNDS)[number]

/** An image or a script that never comes. Everything that is needed is there long before. */
const NEVER_LOADED: Opening = { committed: 300, box: 2_500, buttons: 2_500, loaded: Infinity }
/** How long ego-browser may take for a whole script before it is killed. */
const KILLED_AFTER = 60_000

/** Sends a round while pages open like that. Says what came back, and how long the script took. */
async function send(world: Outside, t: TestContext, round: Round, opening: Opening, ...options: string[]) {
  const { cli, lite } = world
  const before = await cli(t, 'dispatch', '--target', 'web', '--brief-text', 'the one before', '--wait-seconds', '30')
  assert.equal(before.status, 'done')
  const asked = lite.conversations.length
  const written = lite.written.length
  const since = lite.clock
  lite.opening = opening
  const reply = await (round === 'first round'
    ? cli(t, 'dispatch', '--target', 'web', '--brief-text', 'the task', '--wait-seconds', '30', ...options)
    : cli(t, 'followup', '--task-id', before.task_id, '--text', 'the task', '--wait-seconds', '30', ...options))
  return { reply, took: lite.clock - since, asked: lite.conversations.slice(asked), written: lite.written.slice(written) }
}

for (const round of ROUNDS) {
  test(`a page that can be used is used, even if it never finishes loading (${round})`, async (t) => {
    await withOutside({}, async (world) => {
      const { reply, took, asked } = await send(world, t, round, NEVER_LOADED)
      assert.deepEqual([reply.code, reply.status, reply.error, reply.attention], [0, 'done', undefined, undefined])
      assert.equal(reply.result, 'The answer 1 to its end.\n')
      // In a conversation of its own, once.
      assert.deepEqual(asked.map((one) => one.asked.length), [1])
      assert.match(asked[0].asked[0], /the task/)
      assert.ok(took < 15_000, `${took} ms`)
    })
  })

  test(`the buttons come after the input box: Task mode and the model are still chosen (${round})`, async (t) => {
    await withOutside({}, async (world) => {
      const { lite } = world
      const opening = { ...NEVER_LOADED, box: 1_000, buttons: 7_000 }
      const options = round === 'first round' ? ['--mode', 'web_task', '--model', 'pro'] : ['--model', 'pro']
      const { reply, asked } = await send(world, t, round, opening, ...options)
      assert.deepEqual([reply.status, reply.error, asked.length], ['done', undefined, 1])
      const [tab] = lite.tabs(SPACE)
      assert.deepEqual([tab.mode, tab.model], [round === 'first round' ? 'task' : 'chat', 'Neon'])
    })
  })
}

const TASK_MODE = ['--mode', 'web_task', '--model', 'pro']
const ON_ITS_WAY: Opening = { committed: 300, box: 1_000, loaded: 6_000, buttons: 7_100 }

test('the Task button comes only after the page has finished loading: it is waited for', async (t) => {
  await withOutside({}, async (world) => {
    const { reply, asked } = await send(world, t, 'first round', ON_ITS_WAY, ...TASK_MODE)
    assert.deepEqual([reply.status, reply.error, asked.length], ['done', undefined, 1])
    const [tab] = world.lite.tabs(SPACE)
    assert.deepEqual([tab.mode, tab.model], ['task', 'Neon'])
  })
})

test('the Task button never comes: nothing is sent, and it takes no longer than for the input box', async (t) => {
  await withOutside({}, async (world) => {
    const { reply, took, written } = await send(world, t, 'first round', { ...ON_ITS_WAY, buttons: Infinity }, ...TASK_MODE)
    assert.deepEqual([reply.status, reply.attention.code, reply.attention.retry_safe], ['failed', 'not_sent', true])
    assert.ok(reply.error.startsWith(reasonText('zh').webTaskModeFailed), reply.error)
    assert.deepEqual([written, world.slot('web-1').status], [[], 'idle'])
    assert.ok(took > 15_000 && took < 25_000, `${took} ms`)
  })
})

test('the model button never comes: the task is sent without it once the page has finished loading', async (t) => {
  await withOutside({}, async (world) => {
    const { reply, took, asked } = await send(world, t, 'first round', { ...ON_ITS_WAY, buttons: Infinity }, '--model', 'pro')
    assert.deepEqual([reply.status, asked.length], ['done', 1])
    assert.ok(took < 12_000, `${took} ms`)
  })
})

test('the input box is that of Task mode already: there is no Task button to wait for', async (t) => {
  await withOutside({}, async (world) => {
    const { lite } = world
    lite.onGoto = async () => lite.tabs(SPACE)[0].input.setAttribute('aria-label', 'Describe a task')
    const { reply, took, asked } = await send(world, t, 'first round', { ...ON_ITS_WAY, buttons: Infinity }, '--mode', 'web_task')
    assert.deepEqual([reply.status, asked.length], ['done', 1])
    assert.ok(took < 12_000, `${took} ms`)
  })
})

const NOT_OPENED: Array<[what: string, opening: Opening, raw: RegExp]> = [
  ['no network', { ...NEVER_LOADED, fails: 'net::ERR_INTERNET_DISCONNECTED' }, /net::ERR_INTERNET_DISCONNECTED/],
  ['the tab still shows the conversation before', { ...NEVER_LOADED, committed: Infinity }, /had not committed/],
]
for (const [what, opening, raw] of NOT_OPENED)
  for (const round of ROUNDS)
    for (const language of ['zh', 'en'] as BridgeLanguage[])
      test(`a page that did not open gets nothing, and the task may be sent again: ${what} (${round}, ${language})`, async (t) => {
        await withOutside({ language }, async (world) => {
          const { lite, cli, call, say, slot, stateDir } = world
          const { reply, took, asked, written } = await send(world, t, round, opening)
          assert.deepEqual([asked, written, lite.conversations.map((one) => one.asked.length)], [[], [], [1]])
          assert.ok(took < KILLED_AFTER, `${took} ms`)

          const { task_id: id } = reply
          for (const seen of [reply, await cli(t, 'status', '--task-id', id), await call('status', { task_id: id })]) {
            assert.deepEqual(
              [seen.status, seen.reason, seen.error, seen.attention.code, seen.attention.phase, seen.attention.retry_safe],
              ['failed', 'dispatch_failed', reasonText(language).webNotOpened, 'not_sent', 'before_send', true],
            )
          }
          const { status, currentTaskId, lastError } = slot('web-1')
          assert.deepEqual([status, currentTaskId, lastError], ['idle', null, null])
          // What the browser said is only where somebody looks for the cause.
          assert.doesNotMatch((await say(t, 'status', '--task-id', id)) + JSON.stringify(await call('status', { task_id: id })), raw)
          const last = JSON.parse(readFileSync(getEventsPath(stateDir), 'utf8').trim().split('\n').at(-1)!)
          assert.deepEqual([last.taskId, last.kind, last.message], [id, 'task_failed', reasonText(language).webNotOpened])
          assert.match(last.detail, raw)

          lite.opening = NEVER_LOADED
          const again = await cli(t, 'dispatch', '--target', 'web', '--brief-text', 'once more', '--wait-seconds', '30')
          assert.deepEqual([again.status, lite.conversations.map((one) => one.asked.length)], ['done', [1, 1]])
        })
      })

const ELSEWHERE = [
  ['the sign-in page', 'https://accounts.google.com/v3/signin/identifier', 'needs_login', 'needs_login'],
  ['the page about unusual traffic', 'https://www.google.com/sorry/index', 'dispatch_failed', 'not_sent'],
]
for (const [what, leadsTo, reason, code] of ELSEWHERE)
  test(`it opened ${what} instead: nothing is sent, and it does not wait for an input box there`, async (t) => {
    await withOutside({}, async (world) => {
      const { reply, took, written } = await send(world, t, 'first round', { ...NEVER_LOADED, leadsTo })
      assert.deepEqual([reply.status, reply.reason, reply.attention.code, reply.attention.retry_safe], ['failed', reason, code, true])
      assert.deepEqual([written, world.slot('web-1').status], [[], 'idle'])
      assert.ok(took < 5_000, `${took} ms`)
    })
  })

const NO_INPUT_BOX: Opening = { committed: 300, box: Infinity, buttons: Infinity, loaded: 3_000 }

for (const language of ['zh', 'en'] as BridgeLanguage[])
  test(`the page has loaded and has no input box: somebody who is signed in is not told to do that (${language})`, async (t) => {
    await withOutside({ language }, async (world) => {
      const { reply, written } = await send(world, t, 'first round', NO_INPUT_BOX)
      assert.deepEqual([reply.status, reply.reason, reply.attention.code, reply.attention.retry_safe], ['failed', 'dispatch_failed', 'not_sent', true])
      assert.ok(reply.error.startsWith(reasonText(language).webNoInputBox), reply.error)
      assert.deepEqual([written, world.slot('web-1').status], [[], 'idle'])
    })
  })

const ACCOUNTS = 'https://accounts.google.com'
const SIGN_IN: Array<[what: string, element: El]> = [
  ['a link', new El('a', { href: `${ACCOUNTS}/ServiceLogin` }, ['Sign in'])],
  ['a button that leads nowhere', new El('button', {}, ['登录'])],
  ['a link in another language', new El('a', { href: `${ACCOUNTS}/ServiceLogin?hl=ko` }, ['로그인'])],
  ['a link without a word', new El('a', { href: `${ACCOUNTS}/v3/signin/identifier` }, [new El('img')])],
  ['a link to the choice of an account', new El('a', { href: `${ACCOUNTS}/AccountChooser` }, ['Konto wählen'])],
  ['a link that leads on to the page for signing out', new El('a', { href: `${ACCOUNTS}/ServiceLogin?continue=${ACCOUNTS}/SignOutOptions` }, ['Anmelden'])],
]
for (const [what, element] of SIGN_IN)
  test(`the page asks to sign in, with ${what}: the task says so`, async (t) => {
    await withOutside({}, async ({ lite, cli, slot }) => {
      Object.assign(lite, { opening: NO_INPUT_BOX, accountLink: element })
      const reply = await cli(t, 'dispatch', '--target', 'web', '--brief-text', 'the task', '--wait-seconds', '30')
      assert.deepEqual([reply.status, reply.reason, reply.attention.code, reply.attention.retry_safe], ['failed', 'needs_login', 'needs_login', true])
      assert.ok(reply.error.startsWith(reasonText('zh').webNotSignedIn), reply.error)
      assert.deepEqual([lite.written, slot('web-1').status], [[], 'idle'])
    })
  })

test('as long as the page is loading, any link to the accounts may be an account picture, and is not taken for one to sign in', async (t) => {
  await withOutside({}, async ({ lite, cli }) => {
    const accountLink = new El('a', { href: `${ACCOUNTS}/` }, [new El('img')])
    Object.assign(lite, { opening: { ...NO_INPUT_BOX, loaded: Infinity }, accountLink })
    const reply = await cli(t, 'dispatch', '--target', 'web', '--brief-text', 'the task', '--wait-seconds', '30')
    assert.deepEqual([reply.status, reply.reason], ['failed', 'dispatch_failed'])
    assert.ok(reply.error.startsWith(reasonText('zh').webNoInputBox), reply.error)
  })
})

test('the input box never comes: nothing is sent, and the script says so before it would be killed', async (t) => {
  await withOutside({}, async (world) => {
    const { reply, took, written } = await send(world, t, 'first round', { ...NEVER_LOADED, committed: 14_000, box: Infinity })
    // Somebody is signed in, and is not told to do that.
    assert.deepEqual([reply.status, reply.reason, reply.attention.code], ['failed', 'dispatch_failed', 'not_sent'])
    assert.ok(reply.error.startsWith(reasonText('zh').webNoInputBox), reply.error)
    assert.deepEqual([written, world.slot('web-1').status], [[], 'idle'])
    assert.ok(took < KILLED_AFTER, `${took} ms`)
  })
})
