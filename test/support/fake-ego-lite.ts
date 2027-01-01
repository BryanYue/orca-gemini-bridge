// The ego lite browser with its Spaces and tabs, for whole scripts of the bridge. What it does with a tab that was
// closed is in fixtures/ego-lite-tabs.json, as the real one did it on 2027-01-01. Every tab can show Gemini: the page
// has an input box, a Send button, and what was asked and answered, and the functions of the scripts run on it.
import { El } from './fake-gemini-tab.ts'

const HOME = 'https://gemini.google.com/app'

interface Conversation {
  url: string
  asked: string[]
  /** Gemini is at work, whether any tab shows it or not. */
  writing: boolean
}

interface Tab {
  label: string
  openedBy: 'agent' | 'unknown'
  url: string
  closed: boolean
  input: El
  shows: Conversation | null
  /** What scripts did to it, for the tabs that are none of their business. */
  touched: string[]
}

interface Space {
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
  /** A script waits for these: when it opens a page, when the text is in the input box, and when it presses Send. */
  onGoto = async () => {}
  onFilled = async () => {}
  onPress = async () => {}
  /** The input box cannot be emptied any more. */
  keepsText = false
  /** What was written into an input box, sent or not. */
  written: string[] = []
  private clock = 1_000_000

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
    const input = new El('div', { role: 'textbox', contenteditable: 'true', 'aria-label': 'Ask Gemini' })
    const tab: Tab = { label: `p${space.tabs.length + 1}`, openedBy, url, closed: false, input, shows: null, touched: [] }
    space.tabs.push(tab)
    return tab
  }
  closeSpace(name: string): void {
    for (const tab of this.tabs(name)) tab.closed = true
    this.spaces = this.spaces.filter((space) => space.name !== name)
  }

  private draw(tab: Tab): El {
    const shown = tab.shows
    const button = shown?.writing
      ? new El('button', { 'aria-label': '停止回答' }, [], () => void (shown.writing = false))
      : new El('button', { 'aria-label': '发送' }, [], () => this.send(tab))
    const turns = (shown?.asked ?? []).flatMap((words, turn, all) => [
      new El('user-query', {}, [words]),
      new El('model-response', {}, [
        new El('message-content', {}, [`The answer ${turn + 1} ${shown!.writing && turn === all.length - 1 ? 'so far' : 'to its end'}.`]),
      ]),
    ])
    return new El('body', {}, [new El('main', {}, [...turns, new El('form', {}, [tab.input, button])])])
  }
  private send(tab: Tab): void {
    const words = tab.input.textContent
    if (!words) return
    tab.input.textContent = ''
    if (!tab.shows) {
      tab.shows = { url: `${HOME}/c${this.conversations.length + 1}`, asked: [], writing: false }
      this.conversations.push(tab.shows)
      tab.url = tab.shows.url
    }
    tab.shows.asked.push(words)
    tab.shows.writing = !this.answersAtOnce
  }

  private page(space: Space, label: string) {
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
      goto: async (url: string) => {
        const tab = look(`goto ${url}`)
        tab.url = url
        tab.shows = this.conversations.find((one) => one.url === url) ?? null
        tab.input.textContent = ''
        await this.onGoto()
      },
      close: async () => void (look('close').closed = true),
      fill: async (_selector: string, words: string) => {
        look('fill').input.textContent = words
        this.written.push(words)
        await this.onFilled()
      },
      click: async (selector: string) => {
        const mark = selector.match(/^loc=css:\[([\w-]+)="1"\]$/)?.[1]
        const tab = look(`click ${selector}`)
        if (mark !== 'data-gb-send') throw new Error('nothing to click')
        await this.onPress()
        if (tab.closed) throw new Error('No target with given id found')
        this.send(tab)
      },
      keyboard: { press: async (key: string) => void (key === 'Enter' && this.send(look('press Enter'))) },
      // The function goes to the page as text, so it cannot use anything of the script around it.
      evaluate: async (fn: unknown, arg?: unknown) => {
        const tab = look('evaluate')
        const body = tab.url.startsWith(HOME) ? this.draw(tab) : new El('body')
        const location = { href: tab.url }
        const document = {
          body,
          defaultView: null,
          location,
          querySelectorAll: (selector: string) => body.querySelectorAll(selector),
          querySelector: (selector: string) => body.querySelector(selector),
        }
        const words = tab.input.textContent
        const call = new Function('document', 'location', `return (${String(fn)})`)(document, location)
        const result = await call(arg === undefined ? undefined : JSON.parse(JSON.stringify(arg)))
        if (this.keepsText && words && !tab.input.textContent) tab.input.textContent = words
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
