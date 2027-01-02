import { parseTreeText, type OrcaComputerRunner } from '../../src/drivers/orca-computer.ts'

export interface FakeConversation {
  /** Label for the log. Titles repeat, this does not. */
  name: string
  title: string
  /** Until then Gemini has not named it, and it goes by the start of its first message. */
  titleAt?: number
  /** What was sent, oldest first. */
  sent: string[]
  reply?: string
  state: 'idle' | 'running' | 'waiting'
  /** Finished while another conversation was on screen. */
  unread?: boolean
  /** Folder named in the access card while `state` is waiting. */
  folder?: string
  /** Text of a card that is not about access to a folder. */
  question?: string
  /** Tool named in the card. No such card was ever recorded, so it is built like the one about a folder. */
  tool?: string
  /** What Gemini wrote before it came up with the card, as `<role> <text>`. In the real window both are in one cell. */
  said?: string[]
}

const STATUS = { idle: '', running: '进行中', waiting: '需要注意' } as const
/** How the sidebar reads after its scroll bar was set to 0. */
const AT_TOP = '1.1894533877453011e-07'

/**
 * A Gemini.app window that reacts to clicks. The tree has the structure of the real one (1.159.5, Chinese UI);
 * every title and text is made up. What it does was seen in the real app:
 * - only the sidebar rows scrolled into view are in the tree, and scrolling hands their numbers to other rows;
 * - the sidebar and the conversation each have a scroll bar, whose value indicator can be set;
 * - older conversations are added to the sidebar when its end comes into view, which changes where it stands;
 * - a row reads “title”，status while its conversation runs, waits for approval or has unread output;
 * - a new conversation gets its title seconds after the first message was sent;
 * - a conversation moves to the top of the sidebar when something is sent in it or its card is answered;
 * - a conversation shows all its messages at once, what was sent as headings and replies as texts;
 * - clicking an unread row opens it, but the click itself reports a failure;
 * - a stop puts the last message back into the input box. Before the conversation has its title, the window then looks
 *   like a new chat, 发起新对话 is selected, and yet what is sent next may go into that conversation. Here it always does;
 * - pressing 发起新对话 while it is selected changes nothing, and the text stays in the input box;
 * - that text is there again after a visit to 库, unless it was taken out before.
 * One thing was not seen, because it takes luck to get there: that after such a visit what is sent next goes into a
 * conversation of its own even if the stopped one had got its own by then.
 */
export class FakeGeminiApp implements OrcaComputerRunner {
  /** Newest first, like the sidebar. */
  conversations: FakeConversation[] = []
  /** null is the new-chat screen. */
  open: FakeConversation | null = null
  /** Whether 库 is on screen instead of a conversation or the new-chat screen. */
  private inLibrary = false
  /** The conversation that was stopped and that the new-chat screen still belongs to. */
  private behind: FakeConversation | null = null
  /** Whether 库 is there and can be opened. */
  library: 'opens' | 'missing' | 'stuck' = 'opens'
  /** What is in the input box. */
  draft = ''
  /** Whether 任务 is selected on the new-chat screen. */
  inTaskMode = true
  /** Title Gemini gives the next new conversation. */
  nextTitle = 'Untitled'
  /** How long that takes. */
  titleDelayMs = 2_000
  /** Whether the window goes by the title of the previous conversation meanwhile. */
  keepsOldWindowTitle = false
  pageRows = 6
  /** Rows scrolled off the top of the sidebar. */
  topRow = 0
  /** Conversations in the sidebar so far; as many again are added when the last one comes into view. */
  loadedRows = 40
  /** Reads during which a conversation that was just opened shows no messages. */
  loadingReads = 0
  /** Runs after a card was answered with 取消. */
  onDeny: (() => void) | null = null
  /** Runs after 停止回答 was pressed. */
  onStop: (() => void) | null = null
  /** Everything that was done to the window, as `<action>:<conversation name>`. */
  readonly log: string[] = []
  clock = 1_000_000

  private pendingReads = 0
  private created = 0
  private oldWindowTitle = ''
  private atTop = '0'
  private readonly numbers = new Map<string, number>()
  private actions = new Map<number, () => { ok: boolean; error?: string }>()

  readonly sleep = async (ms: number): Promise<void> => {
    this.clock += ms
  }

  conversation(name: string): FakeConversation {
    const hit = this.conversations.find((c) => c.name === name)
    if (!hit) throw new Error(`no conversation ${name}`)
    return hit
  }

  /** What was pressed or typed in conversations other than `name`. */
  touchedOutside(name: string): string[] {
    return this.log.filter((entry) => /^(allow|deny|stop|write|send):/.test(entry) && !entry.endsWith(`:${name}`))
  }

  /** The title on display: the start of the first message until Gemini has come up with one. */
  shownTitle(conv: FakeConversation): string {
    return this.clock < (conv.titleAt ?? 0) ? `${conv.sent[0].slice(0, 60)}…` : conv.title
  }

  /** The furthest the sidebar can be scrolled, in rows. */
  get lastTopRow(): number {
    return Math.max(0, Math.min(this.loadedRows, this.conversations.length) - this.pageRows)
  }

  render(): string {
    this.actions = new Map()
    const lines: string[] = []
    const add = (depth: number, key: string, text: string, act?: () => { ok: boolean; error?: string } | void) => {
      if (!this.numbers.has(key)) this.numbers.set(key, this.numbers.size)
      const index = this.numbers.get(key)!
      lines.push(`${'\t'.repeat(depth)}${index} ${text}`)
      if (act) this.actions.set(index, () => act() ?? { ok: true })
    }
    const scrollBar = (key: string, position: string) => {
      add(3, `${key}-bar`, `scroll bar ${position}`)
      add(4, `${key}-indicator`, `value indicator ${position}`)
      add(4, `${key}-page-up`, 'decrement page button')
    }
    const open = this.open
    const where = open?.name ?? 'new-chat'

    let windowTitle = open ? this.shownTitle(open) : '新对话'
    if (open && this.keepsOldWindowTitle && this.clock < (open.titleAt ?? 0)) windowTitle = this.oldWindowTitle
    add(0, 'window', `standard window Gemini - ${windowTitle}`)
    add(1, 'split', 'split group')
    add(2, 'search', 'button 搜索')
    add(2, 'toggle', 'button 打开/关闭边栏')
    add(2, 'new', `button ${open || this.inLibrary ? '' : '(selected) '}发起新对话`, () => {
      this.log.push('new-chat')
      if (open) this.show(null)
      this.inLibrary = false
    })
    add(2, 'side-scroll', 'scroll area, Secondary Actions: scroll up, scroll down')
    add(3, 'side', '列表 边栏')
    let slot = 0
    const row = (text: string, act?: () => { ok: boolean; error?: string } | void) => {
      slot += 1
      add(4, `row ${slot}`, 'outline row')
      add(5, `row ${slot} cell`, 'cell')
      add(6, `row ${slot} button`, text, act)
    }
    if (this.topRow < 1) {
      if (this.library !== 'missing') {
        row('button 库', () => {
          this.log.push('library')
          if (this.library === 'stuck') return
          if (open) this.show(null)
          this.behind = null
          this.inLibrary = true
        })
      }
      row('button 全部, Value: 已展开')
    }
    for (const conv of this.conversations.slice(Math.floor(this.topRow), Math.ceil(this.topRow + this.pageRows))) {
      const status = conv.unread ? '准备就绪' : STATUS[conv.state]
      const label = status ? `“${this.shownTitle(conv)}”，${status}` : this.shownTitle(conv)
      row(`button ${conv === open ? '(selected) ' : ''}${label}`, () => {
        this.log.push(`open:${conv.name}`)
        const wasUnread = conv.unread
        this.show(conv)
        return wasUnread ? { ok: false, error: 'element changed' } : { ok: true }
      })
    }
    if (this.lastTopRow > 0) scrollBar('side', this.topRow > 0 ? String(this.topRow / this.lastTopRow) : this.atTop)
    add(2, 'account', 'menu button 账号和设置')
    add(2, 'splitter', 'splitter, Value: 229.5')
    if (this.inLibrary) {
      add(1, 'close', 'close button')
      return lines.join('\n')
    }

    const loading = this.pendingReads > 0
    if (loading) this.pendingReads -= 1
    const placeholder = open ? '接下来做什么？' : '分配任务'
    add(2, 'composer-scroll', `scroll area, Value: ${this.draft || placeholder}, Secondary Actions: scroll up, scroll down`)
    add(3, 'composer', `text entry area (settable) ${placeholder}${this.draft ? ` ${this.draft}` : ''}`)
    add(2, 'attach', 'button 附加')
    add(2, 'model', 'button Neon，选择模型, Secondary Actions: Neon')
    // That blanks alone do not bring it up was not seen in the real window.
    if (this.draft.trim()) add(2, 'submit', 'button 提交', () => this.send())
    if (open?.state === 'running' && !loading) {
      add(2, 'stop', 'button 停止回答', () => {
        this.log.push(`stop:${where}`)
        open.state = 'idle'
        this.draft = open.sent.at(-1)!
        if (this.clock < (open.titleAt ?? 0)) {
          this.behind = open
          this.open = null
        }
        this.onStop?.()
      })
    }
    if (!open) {
      add(2, 'mode-chat', `button ${this.inTaskMode ? '' : '(selected) '}对话`)
      add(2, 'mode-task', `button ${this.inTaskMode ? '(selected) ' : ''}任务`, () => {
        this.log.push('task-mode')
        this.inTaskMode = true
      })
    } else if (!loading) {
      add(2, 'chat-scroll', 'scroll area, Secondary Actions: scroll up, scroll down')
      open.sent.forEach((text, turn) => {
        const key = `${where} ${turn}`
        add(3, `${key} row`, 'table row')
        add(4, `${key} cell`, 'cell')
        add(5, `${key} sent`, `heading ${text}, Secondary Actions: 展开`)
      })
      if (open.reply) {
        add(3, `${where} reply-row`, 'table row')
        add(4, `${where} reply-cell`, 'cell')
        add(5, `${where} reply`, `text ${open.reply}, Secondary Actions: 显示菜单`)
      }
      if (open.state === 'waiting') {
        const access = `要授予对“\u2068${open.folder ?? 'demo-app'}\u2069”的访问权限吗？`
        const heading = open.question ? '搜索文件夹' : open.tool ? `要运行“${open.tool}”吗？` : access
        add(3, `${where} card-row`, 'table row 正在等待输入')
        add(4, `${where} card-cell`, 'cell 正在等待输入')
        open.said?.forEach((line, i) => add(5, `${where} said ${i}`, line))
        add(5, `${where} card`, `container ${heading}`)
        add(6, `${where} card-title`, `heading ${heading}`)
        if (open.question) add(6, `${where} card-text`, `text ${open.question}`)
        add(6, `${where} card-deny`, 'button 取消', () => {
          this.log.push(`deny:${where}`)
          this.answer(where, 'idle')
          this.onDeny?.()
        })
        add(6, `${where} card-allow`, 'button 允许', () => {
          this.log.push(`allow:${where}`)
          this.answer(where, 'running')
        })
        add(5, `${where} card-note`, 'text 正在等待输入')
      }
      scrollBar('chat', '1')
    }
    add(1, 'close', 'close button')
    return lines.join('\n')
  }

  /** What is left of a card once it was answered, by the bridge or by the user. */
  answer(name: string, state: 'running' | 'idle'): void {
    const conv = this.conversation(name)
    conv.state = state
    this.raise(conv)
  }

  /** Puts a conversation at the top of the sidebar, as activity in it does. */
  raise(conv: FakeConversation): void {
    this.conversations = [conv, ...this.conversations.filter((c) => c !== conv)]
  }

  private show(conv: FakeConversation | null): void {
    this.open = conv
    this.inLibrary = false
    this.behind = null
    this.draft = ''
    this.pendingReads = conv ? this.loadingReads : 0
    if (conv) conv.unread = false
  }

  private send(): void {
    let conv = this.open ?? this.behind
    this.behind = null
    if (!conv) {
      this.created += 1
      conv = {
        name: `new-${this.created}`,
        title: this.nextTitle,
        titleAt: this.clock + this.titleDelayMs,
        sent: [],
        state: 'idle',
      }
      this.oldWindowTitle = this.conversations[0]?.title ?? '新对话'
    }
    conv.sent.push(this.draft)
    conv.state = 'running'
    this.log.push(`send:${conv.name}`)
    this.raise(conv)
    this.draft = ''
    this.open = conv
  }

  async launchAppBackground() {
    return { ok: true, delivery: 'background' }
  }

  async launchAppActivate() {
    return { ok: true }
  }

  async getAppState() {
    const treeText = this.render()
    return {
      ok: true,
      snapshot: {
        snapshotId: null,
        windowTitle: null,
        windowId: 1,
        pid: 1,
        bundleId: 'com.google.GeminiMacOS',
        focusedElementId: null,
        disabledIndexes: new Set<number>(),
        treeText,
        nodes: parseTreeText(treeText),
      },
    }
  }

  async click(_app: string, index: number) {
    return this.actions.get(index)?.() ?? { ok: false, error: `nothing to press at ${index}` }
  }

  async setValue(_app: string, index: number, value: string) {
    if (index === this.numbers.get('side-indicator')) {
      this.log.push(`scroll:to ${value}`)
      this.topRow = Math.min(1, Math.max(0, Number(value))) * this.lastTopRow
      this.atTop = AT_TOP
      // Ten steps of 0.1 end a hair before 1, which shows the last row all the same.
      if (this.lastTopRow - this.topRow < 0.01) this.loadedRows *= 2
      // Orca compares what it wrote with what it reads back, and the top does not read as 0.
      return Number(value) === 0 ? { ok: false, error: 'set-value did not take effect' } : { ok: true }
    }
    if (index !== this.numbers.get('composer')) {
      this.log.push(`set:${[...this.numbers].find(([, n]) => n === index)?.[0]}`)
      return { ok: false, error: 'not the composer' }
    }
    this.log.push(`write:${this.open?.name ?? 'new-chat'}`)
    this.draft = value
    return { ok: true }
  }
}
