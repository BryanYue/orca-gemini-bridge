// One dispatch script on one page of Gemini. The browser and the page are those of FakeEgoLite, so what the script looks
// for, marks and presses has to be there: each option below is something that this page lacks or does.
import { existsSync } from 'node:fs'
import { FakeEgoLite, type Space, type Tab } from './fake-ego-lite.ts'
import { parse } from './fake-gemini-tab.ts'

/** Points where a dispatch can be cut off, in the order the script reaches them. */
export type CutPoint = 'before_fill' | 'marked' | 'clicked' | 'entered'

export interface FakePageOptions {
  needsLogin?: boolean
  composerFound?: boolean
  fillWorks?: boolean
  /** false: no send button, so the script has to fall back to Enter. */
  sendFound?: boolean
  /** false: the send button is drawn anew right before it is clicked, so what was marked is gone from the page. */
  clickWorks?: boolean
  /** false: pressing Enter fails without sending. */
  enterWorks?: boolean
  /** Probes after the first send that still see nothing. null: never visible. */
  missedProbes?: number | null
  /** One opens when Send is clicked, or as soon as the text is in if there is no send button. */
  dialog?: boolean
  /** When given, a send action that happens while this file is missing is logged as "unmarked-…". */
  stagePath?: string
  cutAt?: CutPoint
  /** Runs at the cut point. Throw synchronously: the script swallows rejected page calls. */
  onCut?: () => Promise<never>
}

export interface FakePageRun {
  /** Send actions ("click", "dom-click", "enter") in the order they happened. */
  log: string[]
  /** Printed lines. */
  lines: string[]
}

export const SEND_ACTIONS = ['click', 'dom-click', 'enter']

/** How long the script waits between two probes. */
const PROBE_MS = 400
const SIGN_IN = '<div><a href="https://accounts.google.com/ServiceLogin">登录</a></div>'
const DIALOG = '<div><mat-dialog-container role="dialog"><h2>Before you go on</h2><button>OK</button></mat-dialog-container></div>'

class OnePage extends FakeEgoLite {
  private readonly options: FakePageOptions
  private readonly log: string[]
  private pressing = 'dom-click'
  /** What was sent is on its way, and the page shows it only after this. */
  private sent: { after: number; show: () => void } | null = null

  constructor(options: FakePageOptions, log: string[]) {
    super()
    this.options = options
    this.log = log
    if (options.needsLogin) this.accountLink = parse(SIGN_IN)
    this.takesText = options.fillWorks !== false
    this.hasSendButton = options.sendFound !== false
    this.opening = { committed: 0, box: options.composerFound === false ? Infinity : 0, buttons: Infinity, loaded: 0 }
    this.onFilled = async () => {
      if (!this.hasSendButton) this.openDialog()
    }
  }

  private openDialog(): void {
    if (this.options.dialog) this.dialog = parse(DIALOG)
  }

  protected override send(tab: Tab): void {
    const { stagePath, missedProbes = 0 } = this.options
    this.log.push(stagePath === undefined || existsSync(stagePath) ? this.pressing : `unmarked-${this.pressing}`)
    this.sent = { after: this.clock + (missedProbes ?? Infinity) * PROBE_MS, show: () => super.send(tab) }
  }

  protected override page(space: Space, label: string) {
    const page = super.page(space, label)
    const cut = (at: CutPoint) => (this.options.cutAt === at ? this.options.onCut?.() : undefined)
    const press = async (how: string, act: () => Promise<void>) => {
      this.pressing = how
      await act().finally(() => (this.pressing = 'dom-click'))
    }
    return {
      ...page,
      fill: (selector: string, words: string) => cut('before_fill') ?? page.fill(selector, words),
      click: (selector: string) => {
        // Before the text is entered, the script also clicks in the model menu.
        const isSend = this.written.length > 0
        if (isSend) {
          this.openDialog()
          const [tab] = space.tabs
          if (this.options.clickWorks === false) tab.buttons = this.controls(() => tab).buttons
        }
        return (isSend ? cut('marked') : undefined) ?? press('click', () => page.click(selector))
      },
      evaluate: (fn: unknown, arg?: unknown) => {
        const last = this.log.at(-1)
        const pending = last === 'click' ? cut('clicked') : last === 'enter' ? cut('entered') : undefined
        if (this.sent && this.clock > this.sent.after) {
          this.sent.show()
          this.sent = null
        }
        return pending ?? page.evaluate(fn, arg)
      },
      keyboard: {
        press: async (key: string) => {
          if (key === 'Enter' && this.options.enterWorks === false) throw new Error('enter failed')
          await press('enter', () => page.keyboard.press(key))
        },
      },
    }
  }
}

/** Executes a whole dispatch script, without real waiting. */
export async function runDispatchScript(
  script: string,
  options: FakePageOptions,
  run: FakePageRun = { log: [], lines: [] },
): Promise<FakePageRun> {
  run.lines.push(...(await new OnePage(options, run.log).run(script)))
  return run
}
