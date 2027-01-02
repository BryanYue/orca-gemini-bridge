// What a dispatch takes for the input box and for the Send button, on a page with more that looks like them, and what it
// does if the browser does not get to them. The driver and its script are the real ones: see outside.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reasonText } from '../src/core/reasons.ts'
import { inspectGeminiWebPage } from '../src/drivers/gemini-web-driver.ts'
import type { FakeEgoLite, Tab } from './support/fake-ego-lite.ts'
import { El, parse } from './support/fake-gemini-tab.ts'
import { byHand, withOutside } from './support/outside.ts'

const SPACE = 'gemini-bridge-web-1'
const SEND = '[data-gb-send="1"]'

/** Sends a task on a page that `prepare` has changed, and says what came of it, and what was done to the page. */
async function send(prepare: (lite: FakeEgoLite, tab: () => Tab) => void, mode?: 'web_task') {
  let seen!: { error: string | null; maybeSent?: boolean; asked: string[][]; written: string[]; did: string[]; tab: Tab }
  await withOutside({}, async (world) => {
    const { lite } = world
    const tab = () => lite.tabs(SPACE)[0]
    prepare(lite, tab)
    const { error, maybeSent } = await byHand(world).startTask({ briefText: 'the task', target: 'web', mode })
    const did = tab().touched.filter((what) => /^(fill|click|press)/.test(what)).map((what) => what.replace('loc=css:', ''))
    seen = { error, maybeSent, asked: lite.conversations.map((one) => one.asked), written: lite.written, did, tab: tab() }
  })
  return seen
}

/** Of what was done to the page, that which sends. */
const SENDS = (what: string) => what === `click ${SEND}` || what === 'press Enter'

const box = (label: string) => new El('div', { role: 'textbox', contenteditable: 'true', 'aria-label': label })
const OTHER_BOXES: Array<[where: string, element: () => El]> = [
  ['in the sidebar', () => new El('nav', {}, [box('Rename')])],
  ['in the header', () => new El('header', {}, [box('Rename')])],
  ['in a dialog', () => new El('div', { role: 'dialog' }, [box('Feedback')])],
  ['to search', () => box('Search for chats')],
]
for (const [where, element] of OTHER_BOXES) {
  test(`an input box ${where} is not the one of Gemini: nothing is written there, also if there is no other`, async () => {
    const other = element()
    const both = await send((lite) => lite.above.push(other))
    assert.deepEqual([both.error, both.asked.length, other.textContent], [null, 1, ''])

    const alone = await send((lite) => {
      lite.above.push(element())
      lite.opening = { committed: 0, box: Infinity, buttons: Infinity, loaded: 0 }
    })
    assert.ok(alone.error?.startsWith(reasonText('zh').webNoInputBox), alone.error ?? '')
    assert.deepEqual([alone.asked, alone.written], [[], []])
  })
}

test('the input box of Gemini cannot be used at first: the text goes there all the same, and not into another one that was found before', async () => {
  const other = box('Rename')
  const { error, asked } = await send((lite, tab) => {
    lite.above.push(new El('div', {}, [other]))
    lite.onGoto = async () => tab().input.setAttribute('aria-disabled', 'true')
    lite.onMenu = async () => tab().input.removeAttribute('aria-disabled')
  })
  assert.deepEqual([error, asked.length, other.textContent], [null, 1, ''])
})

/** Other buttons, which say when they are pressed. */
const others = (pressed: string[], ...labels: string[]) =>
  labels.map((label) => new El('button', { 'aria-label': label }, [], () => void pressed.push(label)))

test('Send is the button that says so, whatever else is next to it', async () => {
  const pressed: string[] = []
  const { error, asked, did } = await send((lite) => lite.beside.push(...others(pressed, '更多选项', '取消发送')))
  assert.deepEqual([error, asked.length, did.filter(SENDS), pressed], [null, 1, [`click ${SEND}`], []])
})

test('a Send button that says nothing is the last one in its row', async () => {
  const { error, asked, did } = await send((lite, tab) => {
    lite.onFilled = async () => tab().buttons.send.removeAttribute('aria-label')
  })
  assert.deepEqual([error, asked.length, did.filter(SENDS)], [null, 1, [`click ${SEND}`]])
})

test('a Send button far from the input box is known by its id', () => {
  const button = new El('button', { 'data-test-id': 'send-button' })
  const far = ['div', 'div', 'div', 'div', 'div', 'div'].reduce((inner, tag) => new El(tag, {}, [inner]), box('Ask Gemini'))
  const body = new El('body', {}, [new El('main', {}, [far, button])])
  assert.equal(inspectGeminiWebPage({ body }, { markTargets: true }).sendFound, true)
  assert.equal(button.getAttribute('data-gb-send'), '1')
})

test('without a Send button no other is pressed in its place, only Enter', async () => {
  const pressed: string[] = []
  const { error, asked, did } = await send((lite) => {
    lite.hasSendButton = false
    lite.beside.push(...others(pressed, '上传文件', '麦克风', '取消发送', '发送'))
    lite.beside.at(-1)!.setAttribute('hidden', '')
  })
  assert.deepEqual([error, asked.length, did.filter(SENDS), pressed], [null, 1, ['press Enter'], []])
})

/** What the page does for a while after the text is in the input box. */
const NOT_YET: Array<[what: string, notYet: (lite: FakeEgoLite, tab: Tab, isYet: () => boolean) => void]> = [
  ['is not there', (lite, _tab, isYet) => void Object.defineProperty(lite, 'hasSendButton', { get: isYet })],
  ['cannot be pressed', (_lite, tab, isYet) => void Object.defineProperty(tab.buttons.send, 'disabled', { get: () => !isYet() })],
]
for (const [what, notYet] of NOT_YET)
  test(`the Send button ${what} until a moment after the text is in the input box: it is waited for, and pressed once`, async () => {
    const { error, asked, did } = await send((lite, tab) => {
      let filledAt = Infinity
      lite.onGoto = async () => notYet(lite, tab(), () => lite.clock >= filledAt + 600)
      lite.onFilled = async () => void (filledAt = lite.clock)
    })
    assert.deepEqual([error, asked.length, did.filter(SENDS)], [null, 1, [`click ${SEND}`]])
  })

test('the browser does not get to the Send button: the page itself presses it, and Enter is not pressed as well', async () => {
  const { error, asked, did } = await send((lite) => {
    lite.onPress = async () => {
      throw new Error('something lies over it')
    }
  })
  assert.deepEqual([error, asked.length, did.filter(SENDS)], [null, 1, [`click ${SEND}`]])
})

test('the Send button goes as it is pressed, and the user opens a conversation of their own: nothing is sent there, and the task may have been', async () => {
  const own = { url: 'https://gemini.google.com/app/own', asked: ['What is for dinner?'], writing: false }
  const { error, maybeSent, did } = await send((lite, tab) => {
    lite.onPress = async () => {
      tab().buttons.send.removeAttribute('data-gb-send')
      lite.open(tab(), own)
    }
  })
  assert.deepEqual([own.asked.length, maybeSent, did.filter(SENDS)], [1, true, [`click ${SEND}`]])
  assert.ok(error?.includes(reasonText('zh').webNotAtNewChat), error ?? '')
})

test('the browser does not get to the input box: the page itself writes there, and what stood in it is not sent', async () => {
  const { error, asked, did } = await send((lite, tab) => {
    lite.canFill = false
    lite.onGoto = async () => void (tab().input.textContent = 'where to go in May')
  })
  assert.deepEqual([error, asked.length, did.filter((what) => /^fill|Enter/.test(what))], [null, 1, ['fill']])
  assert.match(asked[0][0], /^the task/)
  assert.doesNotMatch(asked[0][0], /May/)
})

test('a dialog that opens once the message is out does not put that in doubt', async () => {
  const { error, asked } = await send((lite) => {
    lite.onPress = async () =>
      void setImmediate(() => {
        lite.dialog = parse('<mat-dialog-container role="dialog"><h2>What is new</h2><button>OK</button></mat-dialog-container>')
      })
  })
  assert.deepEqual([error, asked.length], [null, 1])
})

test('Task mode does not come on: nothing is written, let alone sent', async () => {
  const { error, asked, written } = await send((lite, tab) => {
    lite.onGoto = async () => void (tab().buttons.task.onClick = () => {})
  }, 'web_task')
  assert.ok(error?.startsWith(reasonText('zh').webTaskModeFailed), error ?? '')
  assert.deepEqual([asked, written], [[], []])
})

test('the model and how long it thinks are chosen, and nothing that was marked on the page stays marked', async () => {
  const { error, asked, tab } = await send(() => {})
  assert.deepEqual([error, asked.length, tab.level, tab.menuOpen], [null, 1, '中', null])
  for (const element of [tab.input, ...Object.values(tab.buttons)])
    for (const name of ['composer', 'send', 'picker', 'task', 'stop']) assert.equal(element.getAttribute(`data-gb-${name}`), null, name)
})
