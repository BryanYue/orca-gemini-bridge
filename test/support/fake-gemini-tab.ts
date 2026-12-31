// A Gemini tab in which a reply is being written, for the scripts that look at it and stop it. It does what the real
// page was seen to do on 2027-01-01: in Task mode Stop only opens a box that asks again, Gemini writes on until its
// second button is pressed, and stopping then takes up to 6 seconds, in which the conversation cannot be read. Leaving
// the page stops nothing. The words of the box in English are made up, nobody has seen them yet.
import type { EgoCommandRunner } from '../../src/drivers/gemini-web-driver.ts'

const WORDS = {
  zh: { stop: '停止回答', ask: '要取消生成回答吗？', box: ['不要', '是，取消'], ended: { chat: '你已让系统停止这条回答', task: '你已停止此任务' } },
  en: { stop: 'Stop response', ask: 'Cancel this response?', box: ['No', 'Yes, cancel'], ended: { chat: 'You stopped this response', task: 'You stopped this task' } },
}
const CONVERSATION = 'https://gemini.google.com/app/c0ffee'
/** What one look at the page takes. */
const LOOK_MS = 50

export interface FakeTabOptions {
  mode?: 'chat' | 'task'
  language?: 'zh' | 'en'
  /** The label of the Stop button, when it is not the one the bridge knows. */
  stopLabel?: string
  /** `thinking`: no word of the reply is there yet. `finished`: it has just been written to its end. */
  reply?: 'writing' | 'thinking' | 'finished'
  /** The buttons of each box that Stop opens. Only `box[1]` of the words above stops Gemini. */
  boxes?: string[][]
  /** The element a box is made of. */
  boxTag?: string
  /** The buttons of a box that is open already. */
  openBefore?: string[]
  /** How long Gemini goes on after it was told to stop. null: it never stops. */
  stopsAfter?: number | null
  /** From when on the conversation can be read again after that. null: never. */
  readableAfter?: number | null
  /** The page cannot be looked at any more once Stop was pressed. */
  lost?: boolean
  /** The question and the reply are elements without a name of their own, as in the other page that Gemini has. */
  plain?: boolean
}

type Words = { nodeType: 3; nodeValue: string; textContent: string }
type Child = El | Words

/** As much of a DOM element as the scripts use. */
class El {
  readonly nodeType = 1
  readonly tagName: string
  readonly style = {}
  readonly shadowRoot = null
  parentElement: El | null = null
  childNodes: Child[] = []
  private readonly attrs: Record<string, string>
  private readonly onClick?: () => void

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
  get innerText() {
    return this.textContent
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
  querySelectorAll(selector: string): El[] {
    const matches = selector.split(',').map((one) => {
      const [, tag, name, value] = one.trim().match(/^(\*|[\w-]*)(?:\[([\w-]+)(?:="([^"]*)")?\])?$/)!
      return (el: El) =>
        (!tag || tag === '*' || el.tagName === tag.toUpperCase()) &&
        (!name || (el.hasAttribute(name) && (value === undefined || el.getAttribute(name) === value)))
    })
    const all = (el: El): El[] => el.children.flatMap((child) => [child, ...all(child)])
    return all(this).filter((el) => matches.some((match) => match(el)))
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null
  }
  click() {
    this.onClick?.()
  }
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...vals: unknown[]) => Promise<void>

/** `time` is the clock of the bridge, so that the reply also grows between two looks of the poller. */
export function openGeminiTab(time: { clock: number }, options: FakeTabOptions = {}) {
  const { mode = 'chat', language = 'zh', stopsAfter = mode === 'task' ? 5000 : 100 } = options
  const words = WORDS[language]
  const { boxes = mode === 'task' ? [words.box] : [], boxTag = 'mat-dialog-container' } = options
  const readableAfter = options.readableAfter === undefined ? stopsAfter : options.readableAfter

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
    /** A dispatch waits for this before it sends anything. */
    beforeSend: async () => {},
    runner: undefined as unknown as EgoCommandRunner,
    /** Lets time pass and says whether the reply has grown. */
    growsIn: (ms: number) => {
      const before = text.textContent.length
      time.clock += ms
      catchUp()
      return text.textContent.length > before
    },
  }

  const [asked, answered, content] = options.plain ? ['div', 'div', 'div'] : ['user-query', 'model-response', 'message-content']
  const question = new El(asked)
  const text = new El(content)
  const answer = new El(answered, {}, [text])
  const conversation = () => (tab.reply === 'thinking' ? [question] : [question, answer])
  const loading = new El('div', {}, ['Loading the conversation'])
  // Something the page keeps hidden for a reason of its own.
  const main = new El('main', {}, [new El('div', { 'aria-hidden': 'true' }, [new El('button', { 'aria-label': words.stop })])])
  const input = new El('div', { role: 'textbox', contenteditable: 'true', 'aria-label': 'Ask Gemini' })
  const composer = new El('form', {}, [input])
  const app = new El('chat-app', {}, [main])
  const overlay = new El('div', { class: 'cdk-overlay-container' })
  const body = new El('body', {}, [app, overlay])
  const show = () => {
    for (const part of [composer, loading, question, answer]) part.remove()
    for (const part of conversation()) main.append(part)
    main.append(composer)
  }

  let last = time.clock
  let due: Array<{ at: number; run: () => void }> = []
  const after = (ms: number, run: () => void) => void due.push({ at: last + ms, run })
  const writeUntil = (at: number) => {
    if (tab.writing && tab.reply !== 'thinking' && at > last) text.append('x'.repeat(Math.ceil((at - last) / 10)))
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

  const button = (label: string, onClick: () => void) =>
    new El('button', {}, [label], () => {
      tab.pressed.push(label)
      onClick()
    })
  /** Angular hides everything next to its overlay from screen readers for as long as a dialog is open. */
  const openBox = (buttons: string[], onConfirm?: () => void) => {
    const box = new El(boxTag, {}, [words.ask])
    const close = () => after(100, () => {
      box.remove()
      if (overlay.children.length === 0) app.removeAttribute('aria-hidden')
    })
    for (const label of buttons) {
      box.append(button(label, () => {
        close()
        if (label === words.box[1]) onConfirm?.()
      }))
    }
    overlay.append(box)
    app.setAttribute('aria-hidden', 'true')
  }
  const obey = () => {
    if (mode === 'task') {
      for (const part of conversation()) part.remove()
      main.append(loading)
    }
    if (stopsAfter !== null) {
      after(stopsAfter, () => {
        tab.writing = false
        stop.remove()
        if (tab.reply !== 'thinking') text.append(words.ended[mode])
      })
    }
    if (mode === 'task' && readableAfter !== null) after(readableAfter, show)
  }
  let pressed = false
  const stop = new El('button', { 'aria-label': options.stopLabel ?? words.stop }, [], () => {
    tab.pressed.push(stop.getAttribute('aria-label')!)
    pressed = true
    if (boxes.length === 0) obey()
    else after(300, () => boxes.forEach((buttons) => openBox(buttons, obey)))
  })

  const send = (prompt: string) => {
    tab.open = true
    tab.left = false
    pressed = false
    due = []
    last = time.clock
    text.childNodes = []
    question.childNodes = []
    question.append(prompt)
    show()
    if (tab.reply !== 'thinking') text.append('The first words.')
    if (tab.reply !== 'finished') {
      tab.writing = true
      composer.append(stop)
    }
    if (options.openBefore) openBox(options.openBefore)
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
      const name = JSON.parse(script.match(/^const NAME = (".*");$/m)![1]) as string
      if (/^const PROMPT = /m.test(script)) {
        await tab.beforeSend()
        send(JSON.parse(script.match(/^const PROMPT = (".*");$/m)![1]) as string)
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
