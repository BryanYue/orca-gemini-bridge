// Whether a message went out, which the page has to show after Send was pressed. Commands, drivers and scripts are the
// real ones: see outside.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BridgeLanguage } from '../src/core/i18n.ts'
import { reasonText } from '../src/core/reasons.ts'
import type { FakeEgoLite } from './support/fake-ego-lite.ts'
import { El, parse } from './support/fake-gemini-tab.ts'
import { byHand, withOutside } from './support/outside.ts'

const SPACE = 'gemini-bridge-web-1'
const ROUNDS = ['first round', 'follow-up'] as const

/** The bridge adds a line of its own below each of them. */
const SHORT = 'the task'
const WITH_LINES = 'the task:\n\n- this\n- and  that'
const WITH_A_LONG_LINE = 'Which of the lighthouses along the coast are still lit, and since when have they been?'

const DIALOG = '<div><mat-dialog-container role="dialog"><h2>Before you go on</h2><button>OK</button></mat-dialog-container></div>'

for (const [what, brief, language] of [
  ['a short one', SHORT, 'zh'],
  ['a short one', SHORT, 'en'],
  ['one of several lines', WITH_LINES, 'zh'],
  ['one with a long first line', WITH_A_LONG_LINE, 'zh'],
] as Array<[string, string, BridgeLanguage]>)
  for (const round of ROUNDS)
    test(`Gemini asks something instead of sending: the message, ${what}, is still in the input box, and not taken for sent (${round}, ${language})`, async (t) => {
      await withOutside({ language }, async ({ lite, cli, slot }) => {
        const before = await cli(t, 'dispatch', '--target', 'web', '--brief-text', 'the one before', '--wait-seconds', '30')
        assert.equal(before.status, 'done')
        lite.onPress = async () => void (lite.dialog = parse(DIALOG))
        const since = lite.clock
        const reply = await (round === 'first round'
          ? cli(t, 'dispatch', '--target', 'web', '--brief-text', brief, '--wait-seconds', '1')
          : cli(t, 'followup', '--task-id', before.task_id, '--text', brief, '--wait-seconds', '1'))

        assert.deepEqual(lite.conversations.map((one) => one.asked.length), [1])
        assert.match(lite.tabs(SPACE)[0].input.textContent, /the task|lighthouses/)
        const { code, phase, retry_safe } = reply.attention
        assert.deepEqual([reply.code, reply.status, reply.reason], [1, 'failed', 'maybe_sent'])
        assert.deepEqual([code, phase, retry_safe, slot('web-1').status], ['maybe_sent', 'sending', false, 'error'])
        assert.ok(reply.error.includes(reasonText(language).webDialogAfterSend), reply.error)
        // At once, and not when the time of the task is up.
        assert.ok(lite.clock - since < 10_000, `${lite.clock - since} ms`)
      })
    })

// Right after Send the page may show nothing but the question: no answer yet, no Stop button, and the address of a new chat.
const INPUT_BOX: Array<[string, (tab: ReturnType<FakeEgoLite['openTab']>) => void]> = [
  ['was drawn anew', (tab) => void (tab.input = new El('div', { role: 'textbox', contenteditable: 'true', 'aria-label': 'Ask Gemini' }))],
  ['has the next thing in it that the user types', (tab) => void (tab.input.textContent = 'What is for dinner?')],
]
for (const [what, change] of INPUT_BOX)
  for (const [name, brief] of [['a short one', SHORT], ['one of several lines', WITH_LINES], ['one with a long first line', WITH_A_LONG_LINE]])
    test(`the question, ${name}, is in the conversation: it was sent, also if the input box ${what}`, async () => {
      await withOutside({}, async (world) => {
        const { lite } = world
        const orch = byHand(world)
        lite.onPress = async () =>
          void setImmediate(() => {
            const [conversation] = lite.conversations
            conversation.turns = [new El('user-query', {}, conversation.asked)]
            change(lite.tabs(SPACE)[0])
          })
        const { id, status, error } = await orch.startTask({ briefText: brief, target: 'web' })
        assert.deepEqual([status, error, lite.conversations.map((one) => one.asked.length)], ['running', null, [1]])
        lite.conversations[0].turns = undefined
        assert.equal((await orch.pollUntilSettled(id, 1)).status, 'done')
      })
    })
