import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli/gemini-bridge.ts'
import { createMcpHandler } from '../src/cli/mcp-server.ts'
import { loadConfig, saveConfig } from '../src/core/config.ts'
import { t } from '../src/core/i18n.ts'
import { BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { reasonText } from '../src/core/reasons.ts'
import { ensureSlotsLocked, loadSlots, saveSlots, saveTask } from '../src/core/store.ts'
import type { SlotRecord, TaskRecord } from '../src/core/types.ts'
import { withStateSandbox } from './support/sandbox.ts'

// Han characters and the full-width punctuation that would be left behind by a half translated line.
const CHINESE = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u
const ID = '20270101-000000-abcdef'

async function cli(...argv: string[]): Promise<{ code: number; text: string }> {
  let text = ''
  const originals = [process.stdout.write, process.stderr.write] as const
  const capture = ((chunk: unknown) => ((text += String(chunk)), true)) as typeof process.stdout.write
  process.stdout.write = capture
  process.stderr.write = capture
  try {
    return { code: await runCli(argv), text }
  } finally {
    ;[process.stdout.write, process.stderr.write] = originals
  }
}

function mcp(stateDir: string) {
  const orchestrator = new BridgeOrchestrator({ stateDir, appDriver: {} as never, webDriver: {} as never })
  const handle = createMcpHandler({ orchestrator, stateDir })
  return {
    list: async () => {
      const reply = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      return (reply!.result as { tools: Record<string, unknown>[] }).tools
    },
    /** The text a client would show: the error message, or what the tool answered. */
    call: async (name: string, args: Record<string, unknown>) => {
      const reply = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      const result = reply!.result as { content: { text: string }[] } | undefined
      return reply!.error?.message ?? result!.content[0].text
    },
  }
}

const record = (over: Partial<TaskRecord> = {}): TaskRecord => ({
  id: ID,
  title: 'plain task',
  target: 'web',
  mode: 'readonly_text',
  webMode: 'chat',
  status: 'running',
  projectDir: '/tmp/project',
  mountDir: null,
  slotId: 'web-1',
  convId: null,
  convTitle: null,
  taskSpaceName: 's',
  briefPath: '/tmp/brief.md',
  resultPath: '/tmp/none.md',
  model: 'auto',
  thinkingLevel: 'medium',
  workType: null,
  permissionRequested: null,
  permissionEffective: 'ask',
  permissionClamped: false,
  createdAt: 1000,
  updatedAt: 1000,
  startedAt: 1000,
  finishedAt: null,
  approvalRequiredAt: null,
  approvalPrompt: null,
  approvalReason: null,
  error: null,
  reason: null,
  maybeSent: false,
  workerPid: process.pid,
  followups: [],
  resultPreview: '',
  overflowedFromApp: false,
  routedReason: 'test',
  ...over,
})

async function withState(
  language: 'zh' | 'en',
  run: (stateDir: string, slots: (over: Record<string, Partial<SlotRecord>>) => void) => Promise<void>,
): Promise<void> {
  await withStateSandbox(async (stateDir) => {
    saveConfig({ language, maxAppSlots: 2, maxWebSlots: 1 }, stateDir)
    await ensureSlotsLocked(loadConfig(stateDir), stateDir)
    await run(stateDir, (over) => {
      saveSlots(loadSlots(stateDir).map((slot) => ({ ...slot, ...(over[slot.id] ?? {}) })), stateDir)
    })
  })
}

const BAD_ARGUMENTS: string[][] = [
  ['dispatch', '--brief-text', 'x', '--target'],
  ['dispatch', '--brief-text=', '--target', 'web'],
  ['dispatch', '--brief-text', 'x', '--model', 'x'],
  ['dispatch', '--brief-text', 'x', '--effort', 'x'],
  ['dispatch', '--brief-text', 'x', '--target', 'x'],
  ['dispatch', '--brief-text', 'x', '--mode', 'x'],
  ['dispatch', '--brief-text', 'x', '--work-type', 'x'],
  ['dispatch', '--brief-text', 'x', '--permission-cap', 'x'],
  ['dispatch', '--brief-text', 'x', '--dir', '-x'],
  ['followup'],
  ['followup', '--task-id=-x'],
  ['followup', '--task-id', ID, '--work-type', 'x'],
  ['followup', '--task-id', ID, '--permission-cap', 'x'],
  ['cancel'],
  ['wait'],
  ['prepare-slots'],
  ['doctor', '--target', 'x'],
  ['doctor', '--redact', 'yes'],
  ['config', '--set-language', 'fr'],
  ['config', '--set-permission', 'x'],
  ['config', '--set-model', 'x'],
  ['config', '--set-effort', 'x'],
  ['config', '--set-approval-timeout', 'x'],
  ['prune', '--keep', 'x'],
  ['prune', '--max-age-days', 'x'],
]

test('English: nothing the command line words itself holds Chinese', async (tc) => {
  await withState('en', async (stateDir, slots) => {
    const chinese: string[] = []
    const run = async (argv: string[], code: number) => {
      const out = await cli(...argv)
      assert.equal(out.code, code, `${argv.join(' ')}\n${out.text}`)
      if (CHINESE.test(out.text)) chinese.push(`${argv.join(' ')}: ${out.text}`)
      return out.text
    }

    for (const argv of BAD_ARGUMENTS) await run(argv, 2)
    assert.equal(await run(['nope'], 1), 'Error [unknown_command]: Unknown command: nope\n')
    assert.match(await run(['status', '--task-id', 'nope'], 1), /Task not found: nope/)
    assert.match(await run(['--help'], 0), /^Usage: orca-gemini-bridge <command> \[options\]/)
    assert.match(await run(['config'], 0), /^Language: en\n/)
    await run(['config', '--set-approval-timeout', '10'], 0)
    await run(['status'], 0)
    await run(['slots'], 0)
    await run(['prune'], 0)
    await run(['prune', '--dry-run'], 0)

    slots({ 'web-1': { status: 'error', lastError: reasonText('en').stopUnconfirmed.web } })
    await run(['slots', '--release', 'web-1'], 0)

    saveTask(record({ status: 'queued', slotId: null }), stateDir)
    await run(['cancel', '--task-id', ID], 0)
    saveTask(
      record({ status: 'needs_approval', target: 'app', slotId: 'app-1', approvalPrompt: 'Terminal: npm test' }),
      stateDir,
    )
    assert.match(await run(['status', '--task-id', ID], 0), /\nWaiting for approval: Terminal: npm test\n/)

    tc.mock.method(BridgeOrchestrator.prototype, 'cancel', async () =>
      record({ status: 'cancelled', reason: 'user_cancelled', error: 'it may still run' }),
    )
    assert.match(await run(['cancel', '--task-id', ID], 0), /may not have stopped: it may still run/)

    tc.mock.method(BridgeOrchestrator.prototype, 'prepareAppSlots', async () => {
      const [app] = loadSlots(stateDir).filter((slot) => slot.target === 'app')
      return [{ ...app, status: 'needs_approval' as const, currentTaskId: ID }]
    })
    await run(['prepare-slots', '--dir', '/tmp/project'], 0)

    assert.deepEqual(chinese, [])
  })
})

test('English: nothing the MCP server words itself holds Chinese', async () => {
  await withState('en', async (stateDir) => {
    const server = mcp(stateDir)
    const calls: [string, Record<string, unknown>][] = [
      ['dispatch', {}],
      ['dispatch', { brief: 'x', dir: 1 }],
      ['dispatch', { brief: 'x', dir: '-x' }],
      ['dispatch', { brief: 'x', dir: 'x' }],
      ['dispatch', { brief: 'x', model: 1 }],
      ['dispatch', { brief: 'x', model: 'x' }],
      ['dispatch', { brief: 'x', effort: 1 }],
      ['dispatch', { brief: 'x', effort: 'x' }],
      ['dispatch', { brief: 'x', work_type: 'x' }],
      ['dispatch', { brief: 'x', target: 'x' }],
      ['dispatch', { brief: 'x', mode: 'x' }],
      ['dispatch', { brief: 'x', permission_cap: 'x' }],
      ['dispatch', { brief: 'x', allow_web_fallback: 'true' }],
      ['dispatch', { brief: 'x', wait_seconds: -1 }],
      ['dispatch', { brief: 'x', timeout_min: -1 }],
      ['followup', { task_id: '-x', text: 'x' }],
      ['status', { task_id: 'nope' }],
    ]
    for (const [name, args] of calls) {
      const said = await server.call(name, args)
      assert.doesNotMatch(said, CHINESE, `${name} ${JSON.stringify(args)}`)
    }
    assert.equal(await server.call('status', { task_id: 'nope' }), 'Task not found: nope')
    assert.match(await server.call('cancel', { task_id: 'nope' }), /^Failed \[task_not_found\]: /)

    for (const [status, message] of [
      ['running', /do not send it again/i],
      ['needs_approval', /Open Gemini to Approve/],
    ] as const) {
      saveTask(record({ status, target: 'app', slotId: 'app-1' }), stateDir)
      const payload = JSON.parse(await server.call('status', { task_id: ID })) as { message: string }
      assert.match(payload.message, message)
      assert.doesNotMatch(payload.message, CHINESE)
    }
  })
})

test('tools/list takes the configured language at each call, and only the descriptions differ', async () => {
  await withState('zh', async (stateDir) => {
    const server = mcp(stateDir)
    const descriptions: string[] = []
    const bare = (tools: unknown) =>
      JSON.parse(
        JSON.stringify(tools, (key, value) => {
          if (key !== 'description') return value
          descriptions.push(value as string)
          return ''
        }),
      )

    const zh = bare(await server.list())
    const chinese = descriptions.splice(0)
    saveConfig({ language: 'en' }, stateDir)
    const en = bare(await server.list())
    const english = descriptions.splice(0)

    assert.deepEqual(en, zh)
    assert.equal(english.length, chinese.length)
    assert.ok(english.length > 20)
    for (const [i, text] of english.entries()) {
      assert.match(chinese[i], /\p{Script=Han}/u)
      // The one Chinese word a user may need: none. Parameter values and codes are the same in both.
      assert.doesNotMatch(text, CHINESE)
      assert.ok(text.trim(), `empty description at ${i}`)
    }
    saveConfig({ language: 'zh' }, stateDir)
    assert.deepEqual(bare(await server.list()), zh)
    assert.deepEqual(descriptions, chinese)
  })
})

const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')) as {
  description: string
  contributes: {
    panels: { id: string; title: string }[]
    statusBarItems: { id: string; text: string; tooltip: string }[]
    commands: { id: string; title: string }[]
    settings: {
      key: string
      title: string
      description: string
      type: string
      enum?: string[]
      enumLabels?: string[]
      placeholder?: string
      default: unknown
      minimum?: number
      maximum?: number
    }[]
  }
}

test('manifest: what Orca stores and compares is what 0.2.0 shipped', () => {
  const locked = manifest.contributes.settings.map((s) => [s.key, s.type, s.enum ?? null, s.default, s.minimum, s.maximum])
  assert.deepEqual(locked, [
    ['language', 'string', ['zh', 'en'], 'zh', undefined, undefined],
    ['defaultPermission', 'string', ['ask', 'safe_auto', 'full_access'], 'ask', undefined, undefined],
    ['defaultModel', 'string', ['auto', 'fast', 'thinking', 'pro'], 'auto', undefined, undefined],
    ['defaultThinkingLevel', 'string', ['low', 'medium', 'high', 'xhigh'], 'medium', undefined, undefined],
    ['modelMenuKeywords', 'string', null, '', undefined, undefined],
    ['maxAppSlots', 'integer', null, 5, 1, 10],
    ['maxWebSlots', 'integer', null, 5, 1, 10],
    ['approvalTimeoutMin', 'integer', null, 0, 0, 240],
    ['webEnabled', 'boolean', null, true, undefined, undefined],
    ['webAllowOverflow', 'boolean', null, true, undefined, undefined],
    ['egoServerName', 'string', null, '', undefined, undefined],
    ['systemNotifications', 'boolean', null, true, undefined, undefined],
  ])
  const { panels, statusBarItems, commands } = manifest.contributes
  assert.deepEqual(
    [panels, statusBarItems, commands].map((items) => items.map((item) => item.id)),
    [
      ['gemini-bridge-panel'],
      ['gemini-bridge-status'],
      ['gemini-bridge.openPanel', 'gemini-bridge.runDoctor', 'gemini-bridge.focusGemini'],
    ],
  )
})

test('manifest: every visible string reads in both languages, within the limits of Orca', () => {
  const { panels, statusBarItems, commands, settings } = manifest.contributes
  // Names that need no translation.
  assert.equal(panels[0].title, 'Gemini Bridge')
  assert.equal(statusBarItems[0].text, 'Gemini')

  // "中文 / English". Command titles keep the product's name in front.
  const pair = /\p{Script=Han}.* \/ .*[A-Za-z]{3}/u
  const labels = [
    statusBarItems[0].tooltip,
    ...commands.map((c) => c.title),
    ...settings.flatMap((s) => [s.title, ...(s.enumLabels ?? []), ...(s.placeholder ? [s.placeholder] : [])]),
  ]
  for (const label of labels) {
    // Names that are the same in both: each language's own, and the model's.
    if (!['English', '简体中文', 'Pro'].includes(label)) assert.match(label, pair)
    assert.ok(label.length <= 120, label)
  }
  for (const text of [manifest.description, ...settings.map((s) => s.description)]) {
    assert.match(text, /\p{Script=Han}/u)
    assert.match(text, /。\s*[A-Z]/u, `no English sentence after the Chinese one: ${text}`)
    assert.ok(text.length <= 1000, text)
  }
  for (const s of settings) assert.equal(s.enumLabels?.length, s.enum?.length, s.key)
})

test('manifest: the risk of each permission level is stated in both languages', () => {
  const permission = manifest.contributes.settings.find((s) => s.key === 'defaultPermission')!
  // The default is the level that leaves every confirmation to the user.
  assert.equal(permission.default, 'ask')
  for (const said of [
    /请求批准（默认）：都不点，由你确认/,
    /点掉读写文件和文件夹授权的/,
    /不是沙箱/,
    /Gemini\.app 自己读写文件/,
    /完全访问：风险高，命令、联网、删除也点掉/,
    /Ask \(default\): none, you answer each one/,
    /Safe Auto: reads, edits and folder access/,
    /not a sandbox/i,
    /Gemini\.app.*read(s|ing)? (and|or) writ/i,
    /Full Access: high risk, also commands, network access and deletion/,
  ]) {
    assert.match(permission.description, said)
  }
  assert.doesNotMatch(JSON.stringify(manifest), /强制只读|read-only mode/i)
})

test('what the permission description leaves out is in the table and the settings section of both READMEs', () => {
  const readme = (file: string) => readFileSync(path.join(import.meta.dirname, '..', file), 'utf8')
  const lines = (file: string, start: string) => readme(file).split('\n').filter((line) => line.startsWith(start))
  for (const [file, row, bullet] of [
    ['README.md', [/\(opt-in\)/, /folder name/], [/opt-in/, /folder name only/]],
    ['README.zh-CN.md', [/需手动开启/, /目录名/], [/需要手动开启/, /只比对目录名/]],
  ] as const) {
    const [table] = lines(file, '| `safe_auto`')
    for (const said of row) assert.match(table, said, file)
    const [setting] = lines(file, file === 'README.md' ? '- **Default permission.**' : '- **默认权限档位。**')
    for (const said of bullet) assert.match(setting, said, file)
  }
})

test('the message for a panel that will not open calls it by its title', () => {
  const [{ title }] = manifest.contributes.panels
  assert.equal(t('zh').workerOpenPanelFailed('boom'), `未能打开「${title}」面板：boom（请确认已打开任意工作区）`)
  assert.equal(t('en').workerOpenPanelFailed('boom'), `Failed to open the "${title}" panel: boom (ensure a workspace is open)`)
})

test('the README no longer says that --help stays in Chinese', () => {
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const text = readFileSync(path.join(import.meta.dirname, '..', file), 'utf8')
    assert.doesNotMatch(text, /--help` and some messages stay in Chinese|`--help` 和部分提示始终是中文/, file)
  }
})
