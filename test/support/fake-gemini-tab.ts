// A Gemini tab in which a reply is being written, for the scripts that look at it and stop it. It does what the real
// page was seen to do on 2027-01-01: in Task mode Stop only opens a dialog that asks again, Gemini writes on until that
// is confirmed, and stopping then takes 2 to 6 seconds, in which no reply can be found on the page. A reply that is
// stopped before it began gets its element all the same, but no word. Leaving the page stops nothing. The dialog is the
// real one, in fixtures/stop-dialog-*.html, without its styling.
import { readFileSync, writeFileSync } from 'node:fs'
import { makePromptAnchor, type EgoCommandRunner } from '../../src/drivers/gemini-web-driver.ts'

const WORDS = {
  zh: { stop: '停止回答', ended: { chat: '你已让系统停止这条回答', task: '你已停止此任务' } },
  en: { stop: 'Stop response', ended: { chat: 'You stopped this response', task: 'You stopped this task' } },
}
const dialog = (language: 'zh' | 'en') => readFileSync(new URL(`../fixtures/stop-dialog-${language}.html`, import.meta.url), 'utf8')
export const STOP_DIALOG = { zh: dialog('zh'), en: dialog('en') }
const CONVERSATION = 'https://gemini.google.com/app/c0ffee'
/** What one look at the page takes. */
const LOOK_MS = 50

export interface FakeTabOptions {
  mode?: 'chat' | 'task'
  language?: 'zh' | 'en'
  /** The label of the Stop button, when it is not the one the bridge knows. */
  stopLabel?: string
  /**
   * `thinking`: no word of the reply is there yet. `starting`: the page has no element for it either, only some text
   * that could be one. `finished`: it has just been written to its end.
   */
  reply?: 'writing' | 'thinking' | 'starting' | 'finished'
  /** The dialogs that Stop opens, as HTML. The button that does not just close one stops Gemini. */
  dialogs?: string[]
  /** A dialog that is open already. */
  openBefore?: string
  /** How long Gemini goes on after it was told to stop. null: it never stops. */
  stopsAfter?: number | null
  /** From when on the conversation can be read again after that, or a reply that was `starting` has its element. null: never. */
  readableAfter?: number | null
  /** What the page says where the conversation was, as long as that cannot be read. */
  loading?: string
  /** The page cannot be looked at any more once Stop was pressed. */
  lost?: boolean
  /** The question and the reply are elements without a name of their own, as in the other page that Gemini has. */
  plain?: boolean
}

type Words = { nodeType: 3; nodeValue: string; textContent: string }
type Child = El | Words

/** As much of a DOM element as the scripts use. */
export class El {
  readonly nodeType = 1
  readonly tagName: string
  readonly style = {}
  readonly shadowRoot = null
  parentElement: El | null = null
  childNodes: Child[] = []
  onClick?: () => void
  private readonly attrs: Record<string, string>

  constructor(tag: string, attrs: Record<string, string> = {}, children: Array<El | string> = [], onClick?: () => void) {
    this.tagName = tag.toUpperCase()
    this.attrs = attrs
    this.onClick = onClick
    for (const child of children) this.append(child)
  }
  append(child: El | string) {
    if (child instanceof El) child.parentElement = this
    this.childNodes.push(child instanceof El ? child : { nodeType: 3, nodeValue: child, textContent: child })
  }
  remove() {
    const parent = this.parentElement
    if (parent) parent.childNodes = parent.childNodes.filter((child) => child !== this)
    this.parentElement = null
  }
  get children() {
    return this.childNodes.filter((child): child is El => child instanceof El)
  }
  get nextElementSibling(): El | null {
    const all = this.parentElement?.children ?? []
    return all[all.indexOf(this) + 1] ?? null
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('')
  }
  set textContent(words: string) {
    this.childNodes = []
    if (words) this.append(words)
  }
  get innerText() {
    return this.textContent
  }
  get className() {
    return this.attrs.class ?? ''
  }
  get hidden() {
    return 'hidden' in this.attrs
  }
  get disabled() {
    return 'disabled' in this.attrs
  }
  dispatchEvent() {
    return true
  }
  getRootNode() {
    return {}
  }
  getAttribute(name: string) {
    return this.attrs[name] ?? null
  }
  hasAttribute(name: string) {
    return name in this.attrs
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = String(value)
  }
  removeAttribute(name: string) {
    delete this.attrs[name]
  }
  /** `*`, `tag`, `[name]`, `[name="value"]`, `[name^="value"]`, `tag[name="value"]`, one inside another, and lists of those. */
  querySelectorAll(selector: string): El[] {
    const paths = selector.split(',').map((path) =>
      path.match(/(?:"[^"]*"|\S)+/g)!.map((part) => {
        const [, tag, name, begins, value] = part.match(/^(\*|[\w-]*)(?:\[([\w-]+)(?:(\^)?="([^"]*)")?\])?$/)!
        const fits = (has: string) => value === undefined || (begins ? has.startsWith(value) : has === value)
        return (el: El) =>
          (!tag || tag === '*' || el.tagName === tag.toUpperCase()) &&
          (!name || (el.hasAttribute(name) && fits(el.getAttribute(name)!)))
      }),
    )
    const isAt = (el: El | null, path: Array<(el: El) => boolean>): boolean => {
      if (!el || !path.at(-1)!(el)) return false
      const above = path.slice(0, -1)
      for (let up = el.parentElement; above.length > 0 && !isAt(up, above); up = up.parentElement) if (!up) return false
      return true
    }
    const all = (el: El): El[] => el.children.flatMap((child) => [child, ...all(child)])
    return all(this).filter((el) => paths.some((path) => isAt(el, path)))
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null
  }
  click() {
    if (!this.disabled) this.onClick?.()
  }
}

/** The one element that a piece of well-formed HTML describes. */
export function parse(html: string): El {
  const root = new El('root')
  let at = root
  for (const [, close, tag, attrs, words] of html.matchAll(/<(\/?)([\w-]+)([^>]*)>|([^<]+)/g)) {
    if (words !== undefined) {
      if (words.trim()) at.append(words)
    } else if (close) {
      at = at.parentElement!
    } else {
      const el = new El(tag, Object.fromEntries([...attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, name, value = '']) => [name, value])))
      at.append(el)
      at = el
    }
  }
  return root.children[0]
}

/** What a reply that was stopped has in place of the toolbar, in a chat and in Task mode, as seen on 2027-01-02. */
export const stoppedNote = (mode: 'chat' | 'task', words: string): El =>
  parse(
    mode === 'chat'
      ? `<div><div><response-info-line><div><div><span>${words}</span></div></div></response-info-line></div></div>`
      : `<div class="response-footer has-thoughts"><div class="stopped-task-message"><span>${words}</span></div></div>`,
  )

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...vals: unknown[]) => Promise<void>

/** `time` is the clock of the bridge, so that the reply also grows between two looks of the poller. */
export function openGeminiTab(time: { clock: number }, options: FakeTabOptions = {}) {
  const { mode = 'chat', language = 'zh', stopsAfter = mode === 'task' ? 4300 : 100 } = options
  // In Task mode the reply comes back a moment after the Stop button is gone.
  const { readableAfter = mode === 'task' && stopsAfter !== null ? stopsAfter + 700 : stopsAfter, loading = '' } = options
  const { dialogs = mode === 'task' ? [STOP_DIALOG[language]] : [] } = options
  const words = WORDS[language]

  const tab = {
    /** false: the tab was closed, or there never was one. */
    open: false,
    /** What was pressed, by its label. */
    pressed: [] as string[],
    /** Gemini is at work, whether anyone looks or not. */
    writing: false,
    left: false,
    reply: options.reply ?? 'writing',
    /** false: the dispatch cannot tell whether the message went out. It does. */
    sendSeen: true,
    /** How long the last stop script ran, and how long it may. */
    took: 0,
    allowed: 0,
    /** A dispatch waits for these, right before it sends and before it says that it has. */
    beforeSend: async () => {},
    afterSend: async () => {},
    runner: undefined as unknown as EgoCommandRunner,
    /** Lets time pass and says whether the reply has grown. */
    growsIn: (ms: number) => {
      const before = text.textContent.length
      time.clock += ms
      catchUp()
      return text.textContent.length > before
    },
    /** What someone does who presses a button in the browser. */
    press: (selector: string) => body.querySelector(selector)!.click(),
  }

  const [asked, answered, content] = options.plain ? ['div', 'div', 'div'] : ['user-query', 'model-response', 'message-content']
  const question = new El(asked)
  const text = new El(content)
  const answer = new El(answered, {}, [text])
  // Below a reply that is written to its end. One that was stopped has none.
  const toolbar = new El(options.plain ? 'div' : 'message-actions')
  const placeholder = new El('div', {}, [loading])
  const notYet = new El('div', {}, ['Gemini has not begun.'])
  // Something the page keeps hidden for a reason of its own.
  const main = new El('main', {}, [new El('div', { 'aria-hidden': 'true' }, [new El('button', { 'aria-label': words.stop })])])
  const input = new El('div', { role: 'textbox', contenteditable: 'true', 'aria-label': 'Ask Gemini' })
  const composer = new El('form', {}, [input])
  const app = new El('chat-app', {}, [main])
  const overlay = new El('div', { class: 'cdk-overlay-container' })
  const body = new El('body', {}, [app, overlay])
  /** `parts` is all that is in the middle of the page. */
  const show = (...parts: El[]) => {
    for (const part of [composer, placeholder, question, notYet, answer]) part.remove()
    for (const part of [...parts, composer]) main.append(part)
  }
  const showConversation = () => show(question, ...{ thinking: [], starting: [notYet], writing: [answer], finished: [answer] }[tab.reply])

  let last = time.clock
  let due: Array<{ at: number; run: () => void }> = []
  const after = (ms: number, run: () => void) => void due.push({ at: last + ms, run })
  const writeUntil = (at: number) => {
    if (tab.writing && tab.reply === 'writing' && at > last) text.append('x'.repeat(Math.ceil((at - last) / 10)))
    last = Math.max(last, at)
  }
  /** What has happened up to now. */
  const catchUp = () => {
    for (;;) {
      const next = due.filter(({ at }) => at <= time.clock).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      due = due.filter((one) => one !== next)
      writeUntil(next.at)
      next.run()
    }
    writeUntil(time.clock)
  }

  /** Angular hides everything next to its overlay from screen readers for as long as a dialog is open. */
  const openDialog = (html: string, onConfirm?: () => void) => {
    const box = parse(html)
    for (const button of box.querySelectorAll('button')) {
      button.onClick = () => {
        tab.pressed.push(button.textContent.trim())
        after(100, () => {
          box.remove()
          if (overlay.children.length === 0) app.removeAttribute('aria-hidden')
        })
        if (!button.hasAttribute('mat-dialog-close')) onConfirm?.()
      }
    }
    overlay.append(box)
    app.setAttribute('aria-hidden', 'true')
  }
  const obey = () => {
    if (mode === 'task') show(placeholder)
    if (stopsAfter !== null) {
      after(stopsAfter, () => {
        tab.writing = false
        stop.remove()
        // Next to the words of the reply, of which there are none if it never began.
        answer.append(options.plain ? new El('div', {}, [words.ended[mode]]) : stoppedNote(mode, words.ended[mode]))
      })
    }
    if ((mode === 'task' || tab.reply === 'starting') && readableAfter !== null) {
      after(readableAfter, () => {
        if (tab.reply === 'starting') tab.reply = 'writing'
        showConversation()
      })
    }
  }
  let pressed = false
  const stop = new El('button', { 'aria-label': options.stopLabel ?? words.stop }, [], () => {
    tab.pressed.push(stop.getAttribute('aria-label')!)
    pressed = true
    if (dialogs.length === 0) obey()
    else after(300, () => dialogs.forEach((html) => openDialog(html, obey)))
  })

  /** The page a dispatch begins with. */
  const goHome = () => {
    tab.left = false
    pressed = false
    due = []
    stop.remove()
    show()
  }
  const send = (prompt: string) => {
    goHome()
    tab.open = true
    last = time.clock
    text.childNodes = []
    answer.childNodes = [text]
    question.childNodes = []
    question.append(prompt)
    showConversation()
    if (tab.reply === 'writing' || tab.reply === 'finished') text.append('The first words.')
    if (tab.reply === 'finished') {
      answer.append(toolbar)
    } else {
      tab.writing = true
      composer.append(stop)
    }
    if (options.openBefore) openDialog(options.openBefore)
  }

  const page = {
    // The function goes to the page as text, so it cannot use anything of the script around it.
    evaluate: async (fn: unknown, arg?: unknown) => {
      time.clock += LOOK_MS
      catchUp()
      if (options.lost && pressed) throw new Error('Execution context was destroyed')
      const document = { body: tab.left ? new El('body') : body, defaultView: null, location: { href: tab.left ? 'about:blank' : CONVERSATION } }
      const query = {
        querySelectorAll: (selector: string) => document.body.querySelectorAll(selector),
        querySelector: (selector: string) => document.body.querySelector(selector),
      }
      const call = new Function('document', 'location', `return (${String(fn)})`)({ ...document, ...query }, document.location)
      const result = await call(arg === undefined ? undefined : JSON.parse(JSON.stringify(arg)))
      return result === undefined ? undefined : JSON.parse(JSON.stringify(result))
    },
    goto: async () => {
      tab.left = true
    },
  }

  tab.runner = {
    runScript: async (script, _server, timeoutMs) => {
      const constant = (name: string) => JSON.parse(script.match(new RegExp(`^const ${name} = (".*");$`, 'm'))?.[1] ?? 'null') as string | null
      const name = constant('NAME')
      const prompt = constant('PROMPT')
      if (prompt !== null) {
        if (tab.open) goHome()
        await tab.beforeSend()
        const stagePath = constant('STAGE_PATH')
        if (stagePath) writeFileSync(stagePath, `${JSON.stringify({ stage: 'sending', ...makePromptAnchor(prompt) })}\n`)
        send(prompt)
        await tab.afterSend()
        const sent = tab.sendSeen
          ? { ok: true, taskSpaceName: name, convUrl: CONVERSATION, done: false }
          : { ok: false, maybeSent: true, error: 'not seen to go out' }
        return { ok: true, stdout: `__GEMINI_BRIDGE_JSON__:${JSON.stringify(sent)}`, stderr: '' }
      }
      const lines: string[] = []
      const began = time.clock
      await new AsyncFunction('listTaskSpaces', 'useTaskSpace', 'setTimeout', 'Date', 'console', script)(
        async () => (tab.open ? [{ name, ownership: 'agent' }] : []),
        async () => ({ page: () => page }),
        (run: () => void, ms: number) => {
          time.clock += ms
          catchUp()
          setImmediate(run)
        },
        { now: () => time.clock },
        { log: (line: string) => lines.push(line) },
      )
      tab.took = time.clock - began
      tab.allowed = timeoutMs
      return tab.took > timeoutMs
        ? { ok: false, stdout: '', stderr: 'timed out' }
        : { ok: true, stdout: lines.join('\n'), stderr: '' }
    },
  }
  return tab
}
