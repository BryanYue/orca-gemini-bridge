import { parseTreeText, type OrcaComputerRunner } from '../../src/drivers/orca-computer.ts'

export interface FakeConversation {
  /** Label for the log. Titles repeat, this does not. */
  name: string
  title: string
  /** What was sent, oldest first. */
  sent: string[]
  reply?: string
  state: 'idle' | 'running' | 'waiting'
  /** Finished while another conversation was on screen. */
  unread?: boolean
  /** Folder named in the access card while `state` is waiting. */
  folder?: string
}

const STATUS = { idle: '', running: '进行中', waiting: '需要注意' } as const

/**
 * A Gemini.app window that reacts to clicks. The tree has the structure of the real one (1.159.5, Chinese UI);
 * every title and text is made up. What it does was seen in the real app:
 * - only the sidebar rows scrolled into view are in the tree;
 * - a row reads “title”，status while its conversation runs, waits for approval or has unread output;
 * - a conversation shows all its messages at once, what was sent as headings and replies as texts;
 * - clicking an unread row opens it, but the click itself reports a failure;
 * - an element number is never used again for another element.
 */
export class FakeGeminiApp implements OrcaComputerRunner {
  /** Newest first, like the sidebar. */
  conversations: FakeConversation[] = []
  /** null is the new-chat screen. */
  open: FakeConversation | null = null
  /** Title Gemini gives the next new conversation. */
  nextTitle = 'Untitled'
  pageRows = 6
  topRow = 0
  /** Reads during which a conversation that was just opened shows no messages. */
  loadingReads = 0
  /** Runs after a card was answered with 取消. */
  onDeny: (() => void) | null = null
  /** Everything that was done to the window, as `<action>:<conversation name>`. */
  readonly log: string[] = []

  private draft = ''
  private pendingReads = 0
  private created = 0
  private readonly numbers = new Map<string, number>()
  private actions = new Map<number, () => { ok: boolean; error?: string }>()

  conversation(name: string): FakeConversation {
    const hit = this.conversations.find((c) => c.name === name)
    if (!hit) throw new Error(`no conversation ${name}`)
    return hit
  }

  /** What was pressed or typed in conversations other than `name`. */
  touchedOutside(name: string): string[] {
    return this.log.filter((entry) => /^(allow|deny|stop|write|send):/.test(entry) && !entry.endsWith(`:${name}`))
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
    const open = this.open
    const where = open?.name ?? 'new-chat'

    add(0, 'window', `standard window Gemini - ${open?.title ?? '新对话'}`)
    add(1, 'split', 'split group')
    add(2, 'search', 'button 搜索')
    add(2, 'toggle', 'button 打开/关闭边栏')
    add(2, 'new', `button ${open ? '' : '(selected) '}发起新对话`, () => {
      this.log.push('new-chat')
      this.show(null)
    })
    add(2, 'side-scroll', 'scroll area, Secondary Actions: scroll up, scroll down')
    add(3, 'side', '列表 边栏')
    const row = (key: string, text: string, act?: () => { ok: boolean; error?: string } | void) => {
      add(4, `${key}-row`, 'outline row')
      add(5, `${key}-cell`, 'cell')
      add(6, key, text, act)
    }
    if (this.topRow === 0) {
      row('library', 'button 库')
      row('all', 'button 全部, Value: 已展开')
    }
    for (const conv of this.conversations.slice(this.topRow, this.topRow + this.pageRows)) {
      const status = conv.unread ? '准备就绪' : STATUS[conv.state]
      const label = status ? `“${conv.title}”，${status}` : conv.title
      row(`row ${conv.name} ${label}`, `button ${conv === open ? '(selected) ' : ''}${label}`, () => {
        this.log.push(`open:${conv.name}`)
        const wasUnread = conv.unread
        this.show(conv)
        return wasUnread ? { ok: false, error: 'element changed' } : { ok: true }
      })
    }
    add(2, 'account', 'menu button 账号和设置')
    add(2, 'splitter', 'splitter, Value: 229.5')

    const loading = this.pendingReads > 0
    if (loading) this.pendingReads -= 1
    const placeholder = open ? '接下来做什么？' : '分配任务'
    add(2, 'composer-scroll', `scroll area, Value: ${this.draft || placeholder}, Secondary Actions: scroll up, scroll down`)
    add(3, 'composer', `text entry area (settable) ${placeholder}${this.draft ? ` ${this.draft}` : ''}`)
    add(2, 'attach', 'button 附加')
    add(2, 'model', 'button Neon，选择模型, Secondary Actions: Neon')
    if (this.draft) add(2, 'submit', 'button 提交', () => this.send())
    if (open?.state === 'running' && !loading) {
      add(2, 'stop', 'button 停止回答', () => {
        this.log.push(`stop:${where}`)
        open.state = 'idle'
      })
    }
    if (!open) {
      add(2, 'mode-chat', 'button 对话')
      add(2, 'mode-task', 'button (selected) 任务')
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
        const question = `要授予对“\u2068${open.folder ?? 'demo-app'}\u2069”的访问权限吗？`
        add(3, `${where} card-row`, 'table row 正在等待输入')
        add(4, `${where} card-cell`, 'cell 正在等待输入')
        add(5, `${where} card`, `container ${question}`)
        add(6, `${where} card-title`, `heading ${question}`)
        add(6, `${where} card-deny`, 'button 取消', () => {
          this.log.push(`deny:${where}`)
          open.state = 'idle'
          this.onDeny?.()
        })
        add(6, `${where} card-allow`, 'button 允许', () => {
          this.log.push(`allow:${where}`)
          open.state = 'running'
        })
      }
    }
    add(1, 'close', 'close button')
    return lines.join('\n')
  }

  private show(conv: FakeConversation | null): void {
    this.open = conv
    this.draft = ''
    this.pendingReads = conv ? this.loadingReads : 0
    if (conv) conv.unread = false
  }

  private send(): void {
    let conv = this.open
    if (!conv) {
      this.created += 1
      conv = { name: `new-${this.created}`, title: this.nextTitle, sent: [], state: 'idle' }
    }
    conv.sent.push(this.draft)
    conv.state = 'running'
    this.log.push(`send:${conv.name}`)
    this.conversations = [conv, ...this.conversations.filter((c) => c !== conv)]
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
    if (index !== this.numbers.get('composer')) return { ok: false, error: 'not the composer' }
    this.log.push(`write:${this.open?.name ?? 'new-chat'}`)
    this.draft = value
    return { ok: true }
  }

  async scroll(_app: string, index: number, direction: 'up' | 'down') {
    if (index !== this.numbers.get('side-scroll')) return { ok: false, error: 'not the sidebar' }
    this.log.push(`scroll:${direction}`)
    const last = Math.max(0, this.conversations.length - this.pageRows)
    this.topRow = Math.min(last, Math.max(0, this.topRow + (direction === 'up' ? -this.pageRows : this.pageRows)))
    return { ok: true }
  }
}
