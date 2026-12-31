import { existsSync } from 'node:fs'

/** Points where a dispatch can be cut off, in the order the script reaches them. */
export type CutPoint = 'before_fill' | 'marked' | 'clicked' | 'entered'

export interface FakePageOptions {
  needsLogin?: boolean
  composerFound?: boolean
  fillWorks?: boolean
  /** false: no send button, so the script has to fall back to Enter. */
  sendFound?: boolean
  /** false: the native click and the DOM click both fail without sending. */
  clickWorks?: boolean
  /** false: pressing Enter fails without sending. */
  enterWorks?: boolean
  /** Probes after the first send that still see nothing. null: never visible. */
  missedProbes?: number | null
  dialog?: boolean
  /** When given, a send action that happens while this file is missing is logged as "unmarked-…". */
  stagePath?: string
  cutAt?: CutPoint
  /** Runs at the cut point. Throw synchronously: the script swallows rejected page calls. */
  onCut?: () => Promise<never>
}

export interface FakePageRun {
  /** Printed lines and send actions ("click", "dom-click", "enter") in the order they happened. */
  log: string[]
  lines: string[]
}

export const SEND_ACTIONS = ['click', 'dom-click', 'enter']

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...vals: unknown[]) => Promise<void>

export interface FakeStopOptions {
  url?: string
  /** false: there is no Stop button. */
  stopFound?: boolean
  /** What a look at the page brings after the click. `lost`: it cannot be looked at. */
  then?: 'idle' | 'busy' | 'lost'
  /** false: the page cannot be left. */
  leaves?: boolean
}

/** Executes a whole stop script, without real waiting. Returns what it printed and whether it left the page. */
export async function runStopScript(
  script: string,
  { url = 'https://gemini.google.com/app/c0ffee', stopFound = true, then = 'idle', leaves = true }: FakeStopOptions,
): Promise<{ lines: string[]; left: boolean }> {
  const run = { lines: [] as string[], left: false }
  const page = {
    evaluate: async (fn: unknown) => {
      if (String(fn).includes('stopBtn.click()')) return { clicked: stopFound, url }
      if (then === 'lost') throw new Error('Execution context was destroyed')
      return { busy: then === 'busy', url }
    },
    goto: async () => {
      if (!leaves) throw new Error('page gone')
      run.left = true
    },
  }
  const name = JSON.parse(script.match(/^const NAME = (".*");$/m)![1]) as string
  await new AsyncFunction('listTaskSpaces', 'useTaskSpace', 'setTimeout', 'console', script)(
    async () => [{ name, ownership: 'agent' }],
    async () => ({ page: () => page }),
    (fn: () => void) => setImmediate(fn),
    { log: (line: string) => run.lines.push(line) },
  )
  return run
}

/** Executes a whole dispatch script against a stateful fake page, without real waiting. */
export async function runDispatchScript(
  script: string,
  options: FakePageOptions,
  run: FakePageRun = { log: [], lines: [] },
): Promise<FakePageRun> {
  const url = 'https://gemini.google.com/app'
  const missedProbes = options.missedProbes === undefined ? 0 : options.missedProbes
  let probes = 0
  const cut = (at: CutPoint) => (options.cutAt === at ? options.onCut?.() : undefined)
  const send = (action: string) => {
    const marked = options.stagePath === undefined || existsSync(options.stagePath)
    run.log.push(marked ? action : `unmarked-${action}`)
  }

  const answer = (source: string, arg: unknown): unknown => {
    if (source.includes('markTargets')) {
      return {
        needsLogin: Boolean(options.needsLogin),
        composerFound: options.composerFound !== false,
        composerInShadow: false,
        composerLabel: '问问 Gemini',
        sendFound: options.sendFound !== false,
        sendInShadow: false,
        pickerFound: false,
        pickerLabel: '',
        taskFound: false,
        taskSelected: false,
        busy: false,
        url,
      }
    }
    if (source.includes('[role="dialog"]')) return { found: Boolean(options.dialog) }
    if (source.includes('promptAppeared')) {
      probes += 1
      const submitted =
        missedProbes !== null &&
        probes > missedProbes &&
        run.log.some((entry) => SEND_ACTIONS.includes(entry))
      return { submitted, url }
    }
    if (source.includes('target.click')) {
      if (arg !== 'data-gb-send' || options.clickWorks === false) return false
      send('dom-click')
      return true
    }
    if (source.includes('prevBlockSignatures')) {
      return { prevCount: 0, prevLastText: '', prevBlockSignatures: [] }
    }
    if (source.includes('needle')) return { ok: options.fillWorks !== false, text: '' }
    if (source.includes('location.href')) return url
    return false
  }

  const page = {
    goto: async () => {},
    fill: () => cut('before_fill') ?? Promise.resolve(),
    click: (selector: string) => {
      // Before the text is entered, the script also clicks in the model menu.
      if (!selector.includes('data-gb-send')) return Promise.reject(new Error('click failed'))
      const pending = cut('marked')
      if (pending) return pending
      if (options.clickWorks === false) return Promise.reject(new Error('click failed'))
      send('click')
      return Promise.resolve()
    },
    evaluate: (fn: unknown, arg: unknown) => {
      const last = run.log.at(-1)
      const pending = last === 'click' ? cut('clicked') : last === 'enter' ? cut('entered') : undefined
      return pending ?? Promise.resolve(answer(String(fn), arg))
    },
    keyboard: {
      press: async (key: string) => {
        if (key !== 'Enter') return
        if (options.enterWorks === false) throw new Error('enter failed')
        send('enter')
      },
    },
  }

  const names = ['listTaskSpaces', 'createTaskSpace', 'claimTaskSpace', 'takeOverTaskSpace', 'useTaskSpace']
  const task = { page: () => page }
  await new AsyncFunction(...names, 'setTimeout', 'console', script)(
    async () => [],
    ...names.slice(1).map(() => async () => task),
    (fn: () => void) => setImmediate(fn),
    {
      log: (line: string) => {
        run.lines.push(line)
        run.log.push(line)
      },
    },
  )
  return run
}
