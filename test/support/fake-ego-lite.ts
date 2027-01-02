// The ego lite browser with its Spaces and tabs, for whole scripts of the bridge. What it does with a tab that was
// closed is in fixtures/ego-lite-tabs.json, as the real one did it on 2027-01-01. Every tab can show Gemini: the page
// has an input box, a Send button, and what was asked and answered, and the functions of the scripts run on it.
import { readFileSync } from 'node:fs'
import { El, parse, stoppedNote } from './fake-gemini-tab.ts'

const HOME = 'https://gemini.google.com/app'

/**
 * How a page opens: how long after goto() each of these is there. What goto() then does was seen in the real ego lite
 * with local pages on 2027-01-01.
 */
export interface Opening {
  /** The document. Until then the tab shows the page before, and goes on showing it if this takes too long. */
  committed: number
  /** The input box of Gemini. */
  box: number
  /** The buttons for the model and for Task mode. */
  buttons: number
  /** Everything else, which is when `load` comes. */
  loaded: number
  /** Where it ends up, if not where it was sent. */
  leadsTo?: string
  /** It cannot be opened at all, for this reason. */
  fails?: string
}
const AT_ONCE: Opening = { committed: 0, box: 0, buttons: 0, loaded: 0 }

interface Conversation {
  url: string
  asked: string[]
  /** Gemini is at work, whether any tab shows it or not. */
  writing: boolean
  /** What was asked first was sent in this mode. */
  mode?: 'chat' | 'task'
  /** Which of its answers was told to stop. In Task mode the page shows nothing of it until `backAt`. */
  stopped?: number
  backAt?: number
  /** What the page shows of it, if not that each question has its answer. See showMoment(). */
  turns?: El[]
  /** When the address of the tab begins to name it. Until then that is the one of a new chat. */
  namedAt?: number
}

/**
 * The page at one moment of a real task, as it was recorded on 2027-01-02, once a second: its elements are real, what
 * they say is made up. `stop` says whether the Stop button was there.
 */
const MOMENTS = readFileSync(new URL('../fixtures/web-turns.html', import.meta.url), 'utf8')
const QUESTION = readFileSync(new URL('../fixtures/web-question.html', import.meta.url), 'utf8')

/**
 * How the page shows a question, recorded on 2027-01-02 with up to 2446 characters: first its beginning, as a title for
 * screen readers, and then all of it, line by line. It is only folded.
 */
export function shownQuestion(words: string): El {
  const question = parse(QUESTION)
  const title = question.querySelector('h5')!
  title.textContent = `你说 ${words.slice(0, 100)}${words.length > 100 ? '…' : ''}`
  for (const line of words.split('\n'))
    title.parentElement!.append(new El('p', { class: 'query-text-line' }, [line ? new El('span', {}, [line]) : new El('br')]))
  return question
}

export interface Tab {
  label: string
  openedBy: 'agent' | 'unknown'
  url: string
  closed: boolean
  /** These stay the same elements, with all that scripts have marked, until the tab opens another page. */
  input: El
  buttons: { model: El; task: El; send: El; stop: El }
  shows: Conversation | null
  /** What scripts did to it, for the tabs that are none of their business. */
  touched: string[]
  /** How the page in it opens, and since when. */
  opening: Opening
  openedAt: number
  /** What was chosen on the page: the mode, and the model and how long it thinks in the menus that one of its buttons opens. */
  mode: 'chat' | 'task'
  model: string
  level: string
  menuOpen: 'models' | 'levels' | null
}

export interface Space {
  id: number
  name: string
  tabs: Tab[]
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...vals: unknown[]) => Promise<void>

export class FakeEgoLite {
  spaces: Space[] = []
  nextSpaceId = 1
  conversations: Conversation[] = []
  /** false: Gemini writes on until it is told to stop. */
  answersAtOnce = true
  /**
   * A script waits for these: when it opens a page or the menu of models, when the text is in the input box, and when it
   * presses Send.
   */
  onGoto = async () => {}
  onMenu = async () => {}
  onFilled = async () => {}
  onPress = async () => {}
  /** How long the address of a new conversation takes to name it: 3 to 16 seconds in the recordings of 2027-01-02. */
  namedAfter = 3000
  /** How long a task is gone from its page after it was stopped, as seen on 2027-01-02. */
  goneFor = 2000
  /** The input box cannot be emptied any more. */
  keepsText = false
  /** false: whatever is put into the input box is gone at once. */
  takesText = true
  /** false: the browser does not get to the input box, and only the page itself can write there. */
  canFill = true
  /** false: there is no Send button, and only Enter sends. */
  hasSendButton = true
  /** What else is on the page: above the conversation, and to the right of the Send button. */
  above: El[] = []
  beside: El[] = []
  /** What lies over the page. Gemini sends nothing as long as it is open. */
  dialog: El | null = null
  /** What is there in place of the account picture, for example to sign in. There is no input box then. */
  accountLink: El | null = null
  /** What was written into an input box, sent or not. */
  written: string[] = []
  /** How pages open from now on. */
  opening = AT_ONCE
  clock = 1_000_000

  space(name: string): Space {
    return this.spaces.filter((space) => space.name === name).at(-1)!
  }
  /** What is open in a Space, in order. */
  tabs(name: string): Tab[] {
    return this.space(name).tabs.filter((tab) => !tab.closed)
  }
  addSpace(name: string): Space {
    const space: Space = { id: this.nextSpaceId++, name, tabs: [] }
    this.spaces.push(space)
    return space
  }
  /** `unknown` is a tab that a person has opened. */
  openTab(space: Space, openedBy: Tab['openedBy'] = 'unknown', url = 'about:blank'): Tab {
    const tab: Tab = {
      ...{ label: `p${space.tabs.length + 1}`, openedBy, url, closed: false, shows: null, touched: [] },
      ...{ opening: AT_ONCE, openedAt: this.clock, mode: 'chat', model: 'Carbon', level: '低', menuOpen: null },
      ...this.controls(() => tab),
    }
    space.tabs.push(tab)
    return tab
  }
  protected controls(tab: () => Tab): Pick<Tab, 'input' | 'buttons'> {
    return {
      input: new El('div', { role: 'textbox', contenteditable: 'true', 'aria-label': 'Ask Gemini' }),
      buttons: {
        model: new El('button', { 'data-test-id': 'bard-mode-menu-button' }, [], () => void (tab().menuOpen = 'models')),
        task: new El('button', { role: 'tab' }, ['任务'], () => void (tab().mode = 'task')),
        send: new El('button', { 'aria-label': '发送' }, [], () => this.send(tab())),
        stop: new El('button', { 'aria-label': '停止回答' }, [], () => this.stop(tab().shows!)),
      },
    }
  }
  closeSpace(name: string): void {
    for (const tab of this.tabs(name)) tab.closed = true
    this.spaces = this.spaces.filter((space) => space.name !== name)
  }

  /** The user opens a conversation in that tab: one of their own, or one that was there before. */
  open(tab: Tab, conversation: Conversation = { url: `${HOME}/own`, asked: ['What is for dinner?'], writing: false }): Conversation {
    Object.assign(tab, { shows: conversation, url: conversation.url })
    return conversation
  }

  /** Stop is pressed, by a script or by the user. */
  stop(conversation = this.conversations.at(-1)!): void {
    const backAt = conversation.mode === 'task' ? this.clock + this.goneFor : 0
    Object.assign(conversation, { writing: false, stopped: conversation.asked.length - 1, backAt })
  }

  /**
   * Lets the page of the last conversation look as it did at that moment, but for the elements `without`. The question on
   * it is the one that was asked.
   */
  showMoment(name: string, ...without: string[]): void {
    const moment = parse(MOMENTS).children.find((one) => one.getAttribute('name') === name)!
    for (const element of without) moment.querySelector(element)!.remove()
    const conversation = this.conversations.at(-1)!
    const question = moment.querySelector('user-query')!
    question.textContent = ''
    for (const part of shownQuestion(conversation.asked[0]).children) question.append(part)
    Object.assign(conversation, { turns: moment.children, writing: moment.getAttribute('stop') === 'yes' })
  }

  /** Whether that much of its page has come by now. */
  private has(tab: Tab, part: 'box' | 'buttons' | 'loaded'): boolean {
    return this.clock - tab.openedAt >= tab.opening[part]
  }
  private draw(tab: Tab): El {
    if (!tab.url.startsWith(HOME)) return new El('body')
    const shown = tab.shows
    // Of someone who is signed in. It leads to the same host as the one that says Sign in.
    const account = new El('a', { 'aria-label': 'Google Account', href: 'https://accounts.google.com/SignOutOptions' })
    const header = new El('header', {}, [this.accountLink ?? account])
    if (this.accountLink || !this.has(tab, 'box')) return new El('body', {}, [header, ...this.above])
    const { model, task, send, stop } = tab.buttons
    model.textContent = tab.model
    task.setAttribute('aria-selected', String(tab.mode === 'task'))
    const choices = (of: 'model' | 'level', all: string[]) =>
      all.map((one) => new El('div', { role: 'menuitemradio' }, [one], () => void Object.assign(tab, { [of]: one, menuOpen: null })))
    const menus = {
      models: [
        ...choices('model', ['Helium', 'Neon', 'Carbon']),
        new El('div', { role: 'menuitem' }, [`思考等级 ${tab.level}`], () => void (tab.menuOpen = 'levels')),
      ],
      levels: choices('level', ['低', '中', '高']),
    }
    const button = shown?.writing ? [stop] : this.hasSendButton ? [send] : []
    const note = shown?.mode === 'task' ? stoppedNote('task', '你已停止此任务') : stoppedNote('chat', '你已让系统停止这条回答')
    const answers = shown?.turns ?? (shown?.asked ?? []).flatMap((words, turn, all) => {
      const isWriting = shown!.writing && turn === all.length - 1
      const isStopped = shown!.stopped === turn
      return [
        new El('user-query', {}, [words]),
        new El('model-response', {}, [
          new El('message-content', {}, [`The answer ${turn + 1} ${isWriting || isStopped ? 'so far' : 'to its end'}.`]),
          ...(isWriting ? [] : [isStopped ? note : new El('message-actions')]),
        ]),
      ]
    })
    const turns = this.clock < (shown?.backAt ?? 0) ? [] : answers
    const composer = new El('form', {}, [tab.input, ...(this.has(tab, 'buttons') ? [model, task] : []), ...button, ...this.beside])
    const page = [header, ...this.above, new El('main', {}, [...turns, composer]), ...(tab.menuOpen ? menus[tab.menuOpen] : [])]
    if (!this.dialog) return new El('body', {}, page)
    // As Angular does it, for screen readers.
    for (const part of page) part.setAttribute('aria-hidden', 'true')
    return new El('body', {}, [...page, this.dialog])
  }
  /** Send or Enter was pressed. */
  protected send(tab: Tab): void {
    const words = tab.input.textContent
    if (!words || this.dialog) return
    tab.input.textContent = ''
    if (!tab.shows) {
      const url = `${HOME}/c${this.conversations.length + 1}`
      tab.shows = { url, asked: [], writing: false, mode: tab.mode, namedAt: this.clock + this.namedAfter }
      this.conversations.push(tab.shows)
      tab.url = tab.shows.url
    }
    tab.shows.asked.push(words)
    tab.shows.writing = !this.answersAtOnce
  }

  protected page(space: Space, label: string) {
    const find = (tab: Tab, selector: string): El => {
      const css = selector.match(/^loc=css:(.*)$/)?.[1]
      const found = css && this.draw(tab).querySelector(css)
      if (!found) throw new Error(`nothing on the page is ${selector}`)
      return found
    }
    const look = (what: string): Tab => {
      const tab = space.tabs.find((one) => one.label === label)
      if (tab && !tab.closed) {
        tab.touched.push(what)
        return tab
      }
      if (tab) throw new Error(`page ${label} was closed`)
      const open = this.tabs(space.name).map((one) => one.label).join(', ') || 'none'
      throw new Error(
        `page label not found: ${label}. Managed Pages in task space "${space.name}": ${open}. ` +
          'task.page(label) only refers to an existing Page; create one with await task.newPage()',
      )
    }
    return {
      label,
      spaceId: space.id,
      openedBy: space.tabs.find((one) => one.label === label)?.openedBy,
      goto: async (url: string, { waitUntil = 'load', timeout = 15_000 } = {}) => {
        const tab = look(`goto ${url}`)
        const { opening } = this
        const show = (where: string) => {
          Object.assign(tab, { url: where, opening, openedAt: this.clock, mode: 'chat', menuOpen: null }, this.controls(() => tab))
          tab.shows = this.conversations.find((one) => one.url === where) ?? null
        }
        if (opening.fails) {
          show('chrome-error://chromewebdata/')
          throw new Error(`page.goto failed: ${opening.fails}`)
        }
        const late = `page.goto timed out after ${timeout}ms waiting for ${waitUntil};`
        if (opening.committed > timeout) {
          this.clock += timeout
          throw new Error(
            `${late} the navigation to "${url}" had not committed and was stopped, so the Page still shows its previous ` +
              'document. Retry page.goto(url, { timeout }) with a longer timeout. ' +
              `[timing: setup 1ms, commit ${timeout}ms]`,
          )
        }
        show(opening.leadsTo ?? url)
        const wanted = waitUntil === 'commit' ? opening.committed : Math.max(opening.committed, opening.loaded)
        this.clock += Math.min(wanted, timeout)
        await this.onGoto()
        if (wanted > timeout) {
          throw new Error(
            `${late} navigation committed at "${tab.url}" with document.readyState="interactive". Continue on this Page—the ` +
              'DOM is already readable with page.snapshot() or page.evaluate() (do not call page.goto() again); call ' +
              'page.waitForLoadState("load") only if subresources must finish loading. ' +
              `[timing: setup 1ms, commit ${opening.committed}ms, load ${timeout - opening.committed}ms]`,
          )
        }
      },
      close: async () => void (look('close').closed = true),
      fill: async (selector: string, words: string) => {
        const tab = look('fill')
        if (!this.canFill) throw new Error(`${selector} cannot be filled`)
        find(tab, selector).textContent = this.takesText ? words : ''
        this.written.push(words)
        await this.onFilled()
      },
      click: async (selector: string) => {
        const tab = look(`click ${selector}`)
        const target = find(tab, selector)
        if (target === tab.buttons.send) await this.onPress()
        if (tab.closed) throw new Error('No target with given id found')
        if (find(tab, selector) !== target) throw new Error('it was drawn anew')
        target.click()
        if (target === tab.buttons.model) await this.onMenu()
      },
      keyboard: {
        press: async (key: string) => {
          const tab = look(`press ${key}`)
          if (key === 'Escape') tab.menuOpen = null
          if (key === 'Enter') this.send(tab)
        },
      },
      // The function goes to the page as text, so it cannot use anything of the script around it.
      evaluate: async (fn: unknown, arg?: unknown) => {
        const tab = look('evaluate')
        const body = this.draw(tab)
        const location = { href: this.clock < (tab.shows?.namedAt ?? 0) ? HOME : tab.url }
        const document = {
          body,
          readyState: this.has(tab, 'loaded') ? 'complete' : 'interactive',
          defaultView: null,
          location,
          querySelectorAll: (selector: string) => body.querySelectorAll(selector),
          querySelector: (selector: string) => body.querySelector(selector),
        }
        const words = tab.input.textContent
        let result: unknown
        try {
          const call = new Function('document', 'location', `return (${String(fn)})`)(document, location)
          result = await call(arg === undefined ? undefined : JSON.parse(JSON.stringify(arg)))
        } catch (err) {
          // The scripts take that for a page that cannot be looked at, and go on. It is a mistake in them, so the test fails.
          setImmediate(() => {
            throw err
          })
          throw err
        }
        if (this.keepsText && words && !tab.input.textContent) tab.input.textContent = words
        if (!this.takesText) tab.input.textContent = ''
        return result === undefined ? undefined : JSON.parse(JSON.stringify(result))
      },
    }
  }

  private task(space: Space) {
    return {
      spaceId: space.id,
      name: space.name,
      page: (label: string) => this.page(space, label),
      pages: async () => space.tabs.filter((tab) => !tab.closed).map((tab) => this.page(space, tab.label)),
      newPage: async () => this.page(space, this.openTab(space, 'agent').label),
      finish: async () => this.closeSpace(space.name),
    }
  }

  /** Runs what `ego-browser nodejs` was given and returns what it prints. Nothing waits for real. */
  async run(script: string): Promise<string[]> {
    const lines: string[] = []
    const use = async (name: string) => {
      const space = this.space(name)
      if (!space) throw new Error(`no task space ${name}`)
      return this.task(space)
    }
    await new AsyncFunction(
      ...['listTaskSpaces', 'createTaskSpace', 'claimTaskSpace', 'takeOverTaskSpace', 'useTaskSpace'],
      ...['setTimeout', 'Date', 'console'],
      script,
    )(
      async () => this.spaces.map(({ id, name }) => ({ id, name, ownership: 'agent', createdBy: 'agent' })),
      async (name: string) => {
        const space = this.addSpace(name)
        this.openTab(space, 'agent')
        return this.task(space)
      },
      ...[use, use, use],
      (run: () => void, ms: number) => {
        this.clock += ms
        setImmediate(run)
      },
      { now: () => this.clock },
      { log: (...parts: unknown[]) => lines.push(parts.join(' ')) },
    )
    return lines
  }
}
