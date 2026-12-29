import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface AxNode {
  index: number
  depth: number
  role: string
  selected: boolean
  settable: boolean
  disabled: boolean
  label: string
  value: string | null
  secondaryActions: string | null
  rawLine: string
  parentIndex: number | null
}

export interface AppSnapshot {
  snapshotId: string | null
  windowTitle: string | null
  windowId: number | null
  pid: number | null
  bundleId: string | null
  focusedElementId: number | null
  disabledIndexes: Set<number>
  treeText: string
  nodes: AxNode[]
}

export interface OrcaComputerRunner {
  launchAppBackground(app: string): Promise<{ ok: boolean; delivery?: string; error?: string }>
  launchAppActivate(app: string): Promise<{ ok: boolean; error?: string }>
  getAppState(app: string, options?: { maxElements?: number; query?: string }): Promise<{
    ok: boolean
    snapshot?: AppSnapshot
    error?: string
  }>
  click(app: string, elementIndex: number): Promise<{ ok: boolean; delivery?: string; error?: string }>
  setValue(app: string, elementIndex: number, value: string): Promise<{ ok: boolean; error?: string }>
  scroll(app: string, elementIndex: number, direction: 'up' | 'down', pages?: number): Promise<{
    ok: boolean
    error?: string
  }>
}

const KNOWN_ROLES: readonly string[] = [
  'standard window',
  'text entry area',
  'value indicator',
  'increment arrow button',
  'decrement arrow button',
  'increment page button',
  'decrement page button',
  'full screen button',
  'minimize button',
  'close button',
  'split group',
  'scroll area',
  'scroll bar',
  'outline row',
  'menu button',
  'menu item',
  'popup button',
  'text field',
  'button',
  'group',
  'cell',
  'text',
  'toolbar',
  'container',
  'splitter',
  'sheet',
  'dialog',
  'alert',
  'heading',
  'link',
  'list',
  '列表',
]

export function parseTreeText(
  treeText: string,
  disabledIndexes: Set<number> = new Set(),
): AxNode[] {
  const nodes: AxNode[] = []
  const stack: { depth: number; index: number }[] = []

  for (const rawLine of treeText.split(/\r?\n/)) {
    if (!rawLine.trim()) continue
    const indentMatch = rawLine.match(/^(\t*)/)
    const depth = indentMatch ? indentMatch[1].length : 0
    const body = rawLine.slice(depth)
    const idxMatch = body.match(/^(\d+)\s+(.+)$/)
    if (!idxMatch) continue

    const index = Number(idxMatch[1])
    let rest = idxMatch[2]

    let secondaryActions: string | null = null
    const secIdx = rest.indexOf(', Secondary Actions:')
    if (secIdx !== -1) {
      secondaryActions = rest.slice(secIdx + ', Secondary Actions:'.length).trim()
      rest = rest.slice(0, secIdx)
    }

    let value: string | null = null
    const valIdx = rest.indexOf(', Value:')
    if (valIdx !== -1) {
      value = rest.slice(valIdx + ', Value:'.length).trim()
      rest = rest.slice(0, valIdx)
    }

    let role = ''
    let afterRole = rest
    for (const candidate of KNOWN_ROLES) {
      if (rest === candidate || rest.startsWith(`${candidate} `)) {
        role = candidate
        afterRole = rest.slice(candidate.length).trim()
        break
      }
    }
    if (!role) {
      const firstSpace = rest.indexOf(' ')
      if (firstSpace === -1) {
        role = rest.trim()
        afterRole = ''
      } else {
        role = rest.slice(0, firstSpace)
        afterRole = rest.slice(firstSpace + 1).trim()
      }
    }

    let selected = false
    let settable = false
    let disabled = disabledIndexes.has(index)
    let label = afterRole

    let flagMatch: RegExpMatchArray | null
    while ((flagMatch = label.match(/^\((selected|settable|disabled)\)\s*/))) {
      const flag = flagMatch[1]
      if (flag === 'selected') selected = true
      if (flag === 'settable') settable = true
      if (flag === 'disabled') disabled = true
      label = label.slice(flagMatch[0].length)
    }

    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) {
      stack.pop()
    }
    const parentIndex = stack.length > 0 ? stack[stack.length - 1].index : null
    stack.push({ depth, index })

    nodes.push({
      index,
      depth,
      role,
      selected,
      settable,
      disabled,
      label: label.trim(),
      value,
      secondaryActions,
      rawLine,
      parentIndex,
    })
  }

  return nodes
}

function getOrcaBin(): string {
  return process.env.ORCA_CLI_COMMAND?.trim() || 'orca'
}

async function runOrcaComputerJson(args: string[], timeoutMs = 15000): Promise<{
  ok: boolean
  data?: Record<string, unknown>
  error?: string
}> {
  const orcaBin = getOrcaBin()
  try {
    const { stdout } = await execFileAsync(orcaBin, ['computer', ...args, '--json'], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    })
    const parsed = JSON.parse(stdout) as {
      ok?: boolean
      result?: Record<string, unknown>
      error?: { message?: string; code?: string } | string
    }
    if (!parsed.ok) {
      const msg =
        typeof parsed.error === 'string'
          ? parsed.error
          : parsed.error?.message || parsed.error?.code || 'orca computer 调用失败'
      return { ok: false, error: msg }
    }
    return { ok: true, data: parsed.result ?? {} }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string }
    if (e.stdout) {
      try {
        const parsed = JSON.parse(e.stdout) as { error?: { message?: string } | string }
        const msg =
          typeof parsed.error === 'string' ? parsed.error : parsed.error?.message
        if (msg) return { ok: false, error: msg }
      } catch {
        // fall through
      }
    }
    return { ok: false, error: e.stderr?.trim() || e.message || String(err) }
  }
}

export class OrcaComputerClient implements OrcaComputerRunner {
  async launchAppBackground(app: string): Promise<{ ok: boolean; delivery?: string; error?: string }> {
    const res = await runOrcaComputerJson(['launch-app', app])
    if (!res.ok) return { ok: false, error: res.error }
    const delivery = typeof res.data?.delivery === 'string' ? res.data.delivery : undefined
    return { ok: true, delivery }
  }

  async launchAppActivate(app: string): Promise<{ ok: boolean; error?: string }> {
    const res = await runOrcaComputerJson(['launch-app', app, '--activate'])
    if (!res.ok) return { ok: false, error: res.error }
    return { ok: true }
  }

  async getAppState(
    app: string,
    options?: { maxElements?: number; query?: string },
  ): Promise<{ ok: boolean; snapshot?: AppSnapshot; error?: string }> {
    const args = ['get-app-state', '--app', app, '--no-screenshot']
    if (options?.maxElements) {
      args.push('--max-elements', String(options.maxElements))
    }
    if (options?.query) {
      args.push('--query', options.query)
    }
    const res = await runOrcaComputerJson(args, 20000)
    if (!res.ok) return { ok: false, error: res.error }

    const snap = (res.data?.snapshot ?? {}) as {
      id?: string
      treeText?: string
      focusedElementId?: number | null
      disabledElementIndexes?: number[]
      window?: { id?: number; title?: string }
      app?: { pid?: number; bundleId?: string }
    }
    const treeText = typeof snap.treeText === 'string' ? snap.treeText : ''
    const disabledIndexes = new Set<number>(
      Array.isArray(snap.disabledElementIndexes) ? snap.disabledElementIndexes : [],
    )
    return {
      ok: true,
      snapshot: {
        snapshotId: snap.id ?? null,
        windowTitle: snap.window?.title ?? null,
        windowId: snap.window?.id ?? null,
        pid: snap.app?.pid ?? null,
        bundleId: snap.app?.bundleId ?? null,
        focusedElementId: snap.focusedElementId ?? null,
        disabledIndexes,
        treeText,
        nodes: parseTreeText(treeText, disabledIndexes),
      },
    }
  }

  async click(app: string, elementIndex: number): Promise<{ ok: boolean; delivery?: string; error?: string }> {
    const res = await runOrcaComputerJson([
      'click',
      '--app',
      app,
      '--element-index',
      String(elementIndex),
      '--no-screenshot',
    ])
    if (!res.ok) return { ok: false, error: res.error }
    const action = res.data?.action as { delivery?: string } | undefined
    return { ok: true, delivery: action?.delivery }
  }

  async setValue(app: string, elementIndex: number, value: string): Promise<{ ok: boolean; error?: string }> {
    const res = await runOrcaComputerJson([
      'set-value',
      '--app',
      app,
      '--element-index',
      String(elementIndex),
      '--value',
      value,
      '--no-screenshot',
    ])
    if (!res.ok) return { ok: false, error: res.error }
    return { ok: true }
  }

  async scroll(
    app: string,
    elementIndex: number,
    direction: 'up' | 'down',
    pages = 1,
  ): Promise<{ ok: boolean; error?: string }> {
    const res = await runOrcaComputerJson([
      'scroll',
      '--app',
      app,
      '--element-index',
      String(elementIndex),
      '--direction',
      direction,
      '--pages',
      String(pages),
      '--no-screenshot',
    ])
    if (!res.ok) return { ok: false, error: res.error }
    return { ok: true }
  }
}
