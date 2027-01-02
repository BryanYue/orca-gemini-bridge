import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { saveDoctorCache } from '../src/core/store.ts'
import {
  findComposerTextArea,
  findDetectedConfirmation,
  findFolderButton,
  findModelSelectorButton,
  findNewChatButton,
  findSelectedSidebarConversation,
  findSendButton,
  findSidebarConversationButton,
  findStopButton,
  findTaskModeButton,
  GeminiAppDriver,
  isComposerEmpty,
  normalizeSidebarTitle,
} from '../src/drivers/gemini-app-driver.ts'
import {
  buildWebDispatchScript,
  buildWebPollScript,
  buildWebStopScript,
  captureGeminiWebBaseline,
  cleanAppliedModeLabel,
  extractGeminiWebState,
  GeminiWebDriver,
  inspectGeminiWebPage,
  makePromptAnchor,
  parseEgoJsonResult,
  serializeGeminiMessageElement,
} from '../src/drivers/gemini-web-driver.ts'
import { parseTreeText, type OrcaComputerRunner } from '../src/drivers/orca-computer.ts'
import type { SlotRecord } from '../src/core/types.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_TREE = readFileSync(path.join(__dirname, 'fixtures', 'gemini-1.159-tree.txt'), 'utf8')

test('parses real Gemini.app 1.159.5 Task mode AX tree fixture accurately', () => {
  const nodes = parseTreeText(FIXTURE_TREE)
  assert.ok(nodes.length >= 90)
  assert.equal(findNewChatButton(nodes)?.index, 5)
  assert.equal(findTaskModeButton(nodes)?.selected, true)
  assert.equal(findComposerTextArea(nodes)?.index, 84)
  assert.equal(findFolderButton(nodes)?.index, 104)
  assert.match(findModelSelectorButton(nodes)?.label ?? '', /Pro/)

  assert.ok(findSidebarConversationButton(nodes, 'Demo Task Alpha'))
  assert.ok(findSidebarConversationButton(nodes, 'API Pagination Notes'))
})

for (const { name, find, labels, titles } of [
  {
    name: 'Send',
    find: findSendButton,
    labels: ['提交', '发送', 'Submit', 'Send', 'Send message', '发送，⌘↩', 'Arrow up, Secondary Actions: send'],
    titles: ['提交', '提交 周报模板', '发送，然后归档', 'Submit', 'Send the invoices'],
  },
  {
    name: 'Stop',
    find: findStopButton,
    labels: ['停止回答', '停止', '停止生成', 'Stop', 'Stop generating', 'Stop response', 'Square, Secondary Actions: stop'],
    titles: ['停止', '停止 定时任务', '停止回答', 'Stop', 'Stop the timer'],
  },
])
  test(`${name} is found next to the input box of the real window, and never in its sidebar`, () => {
    for (const title of titles) {
      const tree = FIXTURE_TREE.replace('button Demo Task Alpha', `button ${title}`)
      assert.ok(findSidebarConversationButton(parseTreeText(tree), title))
      assert.equal(find(parseTreeText(tree)), null, title)
      for (const label of labels) {
        const shown = parseTreeText(tree.replace('\t\t\t85 button 附加\n', (line) => `${line}\t\t\t106 button ${label}\n`))
        assert.equal(find(shown)?.index, 106, `${label}, with ${title} in the sidebar`)
      }
    }
  })

test('Task mode and New chat are never looked for in the sidebar either', () => {
  for (const [find, real, titles] of [
    [findTaskModeButton, '\t\t\t91 button (selected) 任务\n', ['任务', 'Task']],
    [findNewChatButton, '\t\t5 button (selected) 发起新对话\n', ['发起新对话', 'New chat']],
  ] as const)
    for (const title of titles) {
      const tree = FIXTURE_TREE.replace('button Demo Task Alpha', `button (selected) ${title}`)
      assert.equal(find(parseTreeText(tree))?.index, Number(real.match(/\d+/)![0]), title)
      assert.ok(tree.includes(real))
      assert.equal(find(parseTreeText(tree.replace(real, ''))), null, title)
    }
})

test('a card that has no buttons yet is not answered with conversations titled like them', () => {
  for (const [asks, allow, deny] of [
    ['要运行 “run_command” 吗？', '允许', '取消'],
    ['Do you want to run "run_command"?', 'Allow', 'Cancel'],
    ['要授予对“demo-app”的访问权限吗？', '允许', '取消'],
    ['Backup can’t be completed', 'Continue', 'Cancel'],
  ]) {
    const card = (...buttons: string[]) =>
      parseTreeText(
        FIXTURE_TREE.replace('button Demo Task Alpha', `button ${allow}`)
          .replace('button Sample Video Outline', `button ${deny}`)
          .replace('\t\t\t85 button 附加\n', (line) => `${line}\t\t\t106 container ${asks}\n\t\t\t\t107 text ${asks}\n${buttons.join('')}`),
      )
    assert.equal(findDetectedConfirmation(card()), null, asks)
    const hit = findDetectedConfirmation(card(`\t\t\t\t108 button ${deny}\n`, `\t\t\t\t109 button ${allow}\n`))
    assert.deepEqual([hit?.button.index, hit?.denyButton?.index], [109, 108], asks)
  }
})

test('detects Chinese/English confirmation cards and enforces bound-slot isolation', async () => {
  const confirmTreeBound = [
    '0 standard window Gemini',
    '\t1 列表 边栏',
    '\t\t2 button (selected) Bridge Slot 1',
    '\t\t3 button Bridge Slot 10',
    '\t9 heading 读 .gemini-bridge/t1/brief.md',
    '\t4 group',
    '\t\t5 text 要运行 “run_command” 吗？',
    '\t\t6 button 允许',
    '\t\t7 button 拒绝',
    '\t8 button 停止',
  ].join('\n')
  const parsedConfirm = parseTreeText(confirmTreeBound)
  const hit = findDetectedConfirmation(parsedConfirm)
  assert.equal(hit?.kind, 'tool_confirmation')
  assert.equal(hit?.toolName, 'run_command')
  assert.equal(hit?.button.index, 6)

  // Exact match: Bridge Slot 1 must NOT fuzzy-match Bridge Slot 10
  const onlySlot10 = parseTreeText([
    '0 standard window Gemini',
    '\t1 列表 边栏',
    '\t\t2 button Bridge Slot 10',
  ].join('\n'))
  assert.equal(findSidebarConversationButton(onlySlot10, 'Bridge Slot 1'), null)

  const clicked: number[] = []
  const mockComputer: OrcaComputerRunner = {
    async launchAppBackground() {
      return { ok: true, delivery: 'background' }
    },
    async launchAppActivate() {
      return { ok: true }
    },
    async getAppState() {
      return {
        ok: true,
        snapshot: {
          snapshotId: 's1',
          windowTitle: 'Gemini',
          windowId: 1,
          pid: 1,
          bundleId: 'com.google.GeminiMacOS',
          focusedElementId: null,
          disabledIndexes: new Set(),
          treeText: confirmTreeBound,
          nodes: parsedConfirm,
        },
      }
    },
    async click(_app, idx) {
      clicked.push(idx)
      return { ok: true, delivery: 'background' }
    },
    async setValue() {
      return { ok: true }
    },
  }

  const slotBound: SlotRecord = {
    id: 'app-1',
    target: 'app',
    index: 1,
    status: 'busy',
    convTitle: 'Bridge Slot 1',
    convId: null,
    mountDir: '/tmp',
    taskSpaceName: null,
    currentTaskId: 't1',
    leasePid: null,
    leaseStartedAt: null,
    lastError: null,
    updatedAt: 0,
  }
  const slotUnbound: SlotRecord = { ...slotBound, convTitle: null, currentTaskId: null }
  const slotOther: SlotRecord = { ...slotBound, id: 'app-2', index: 2, convTitle: 'Bridge Slot 2', currentTaskId: 't2' }

  const driver = new GeminiAppDriver({ computer: mockComputer, sleep: async () => {} })
  // Unbound slot must NEVER auto-click even under full_access
  const resUnbound = await driver.poll(slotUnbound, 'full_access')
  assert.equal(resUnbound.needsApproval, true)
  assert.equal(clicked.length, 0)
  assert.equal(await driver.stopTask(slotUnbound), false)

  // Wrong slot must NEVER click Allow or Stop on Bridge Slot 1's popup
  const resOther = await driver.poll(slotOther, 'full_access')
  assert.equal(resOther.needsApproval, false)
  assert.equal(clicked.length, 0)
  assert.equal(await driver.stopTask(slotOther), false)
  assert.equal(clicked.length, 0)

  // Bound & selected slot enforces safe_auto vs full_access strictly
  const resSafe = await driver.poll(slotBound, 'safe_auto')
  assert.equal(resSafe.needsApproval, true)
  assert.equal(clicked.length, 0)

  const resFull = await driver.poll(slotBound, 'full_access')
  assert.equal(resFull.needsApproval, false)
  assert.deepEqual(clicked, [6])
})

test('GeminiWebDriver uses ego-browser API safely and requires two stable reads to finish', async (t) => {
  const script = buildWebDispatchScript({
    taskSpaceName: 'gemini-bridge-web-1',
    prompt: 'hello',
    webMode: 'task',
    model: 'fast',
    thinkingLevel: 'medium',
    stagePath: '/tmp/unused/.web-stage.json',
  })
  assert.ok(script.includes('listTaskSpaces()'))
  assert.ok(script.includes('createTaskSpace'))
  assert.ok(script.includes('const WEB_MODE = "task"'))
  assert.ok(script.includes('const MODEL_KEYWORDS = ["Fast","Flash","Helium","快速"]'))
  assert.ok(script.includes('const THINKING_ZH = "中"'))
  assert.ok(script.includes('split(/\\s+/)[0]'))
  assert.ok(!script.includes('getByRole'))
  assert.ok(!script.includes('.locator('))

  const parsed = parseEgoJsonResult<{ ok: boolean }>('noise\n__GEMINI_BRIDGE_JSON__:{"ok":true}\n[1 "x" ready]')
  assert.deepEqual(parsed, { ok: true })

  let calls = 0
  const driver = new GeminiWebDriver({
    runner: {
      async runScript() {
        calls += 1
        return {
          ok: true,
          stdout: '__GEMINI_BRIDGE_JSON__:{"reachable":true,"ending":"written","responseText":"最终结论"}',
          stderr: '',
        }
      },
    },
  })
  const slot: SlotRecord = {
    id: 'web-1',
    target: 'web',
    index: 1,
    status: 'busy',
    convTitle: null,
    convId: null,
    mountDir: null,
    taskSpaceName: 'gemini-bridge-web-1',
    currentTaskId: 'w1',
    leasePid: null,
    leaseStartedAt: null,
    lastError: null,
    updatedAt: 0,
  }

  // What a dispatch leaves. Without it there is no round whose reply this could be.
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gb-web-stable-'))
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }))
  const resultPath = path.join(tmpDir, 'result.md')
  const sent = () => writeFileSync(path.join(tmpDir, '.web-baseline.json'), '{"prevCount":0,"prevLastText":""}')

  sent()
  const p1 = await driver.poll(slot, resultPath, '')
  assert.equal(p1.ending, undefined)
  const p2 = await driver.poll(slot, resultPath, '')
  assert.equal(p2.ending, 'written')
  assert.equal(p2.responseText, '最终结论')
  assert.equal(calls, 2)

  // Verify stderr JSON marker parsing (matching ego-browser nodejs live behavior)
  const stderrDriver = new GeminiWebDriver({
    runner: {
      async runScript() {
        return {
          ok: true,
          stdout: '',
          stderr: '[ego-browser:notice] update\n__GEMINI_BRIDGE_JSON__:{"reachable":true,"ending":"written","responseText":"来自stderr"}\n[1 "s" ready]',
        }
      },
    },
  })
  sent()
  const sp1 = await stderrDriver.poll(slot, resultPath, '')
  assert.equal(sp1.ending, undefined)
  const sp2 = await stderrDriver.poll(slot, resultPath, '')
  assert.equal(sp2.ending, 'written')
  assert.equal(sp2.responseText, '来自stderr')
})

test('GeminiAppDriver starts new chat for unbound dispatch and does not misjudge 分配任务 label as submitted', async () => {
  const clicked: number[] = []
  let phase: 'initial' | 'after_new' | 'after_write' | 'after_send' = 'initial'
  const treeInitial = [
    '0 standard window Gemini',
    '\t1 button 发起新对话',
    '\t2 button (selected) 对话',
    '\t3 button 任务',
    '\t4 text entry area (settable) 问问 Gemini',
  ].join('\n')
  const treeAfterNew = [
    '0 standard window Gemini',
    '\t1 button (selected) 发起新对话',
    '\t2 button 对话',
    '\t3 button (selected) 任务',
    '\t4 text entry area (settable) 分配任务',
  ].join('\n')
  const treeAfterWrite = [
    '0 standard window Gemini',
    '\t1 button (selected) 发起新对话',
    '\t2 button (selected) 任务',
    '\t4 text entry area (settable) 分配任务, Value: test prompt',
    '\t5 button 发送',
  ].join('\n')

  const makeSnap = (treeText: string) => ({
    ok: true,
    snapshot: {
      snapshotId: 's',
      windowTitle: 'Gemini',
      windowId: 1,
      pid: 1,
      bundleId: 'com.google.GeminiMacOS',
      focusedElementId: null,
      disabledIndexes: new Set<number>(),
      treeText,
      nodes: parseTreeText(treeText),
    },
  })

  const mockComputer: OrcaComputerRunner = {
    async launchAppBackground() {
      return { ok: true, delivery: 'background' }
    },
    async launchAppActivate() {
      return { ok: true }
    },
    async getAppState() {
      if (phase === 'initial') return makeSnap(treeInitial)
      if (phase === 'after_new') return makeSnap(treeAfterNew)
      // Keep non-empty Value + 分配任务 label after send to verify maybeSent triggers.
      return makeSnap(treeAfterWrite)
    },
    async click(_app, idx) {
      clicked.push(idx)
      if (idx === 1) phase = 'after_new'
      if (idx === 5) phase = 'after_send'
      return { ok: true, delivery: 'background' }
    },
    async setValue() {
      phase = 'after_write'
      return { ok: true }
    },
  }

  const slot: SlotRecord = {
    id: 'app-1',
    target: 'app',
    index: 1,
    status: 'busy',
    convTitle: null,
    convId: null,
    mountDir: '/tmp',
    taskSpaceName: null,
    currentTaskId: 't-guard',
    leasePid: null,
    leaseStartedAt: null,
    lastError: null,
    updatedAt: 0,
  }

  const driver = new GeminiAppDriver({ computer: mockComputer, sleep: async () => {} })
  const res = await driver.dispatch({
    taskId: 't-guard',
    slot,
    prompt: 'test prompt',
    mountDir: '/tmp',
    model: null,
    isFollowup: false,
    permission: 'safe_auto',
  })

  assert.deepEqual(clicked, [1, 5])
  assert.equal(res.ok, false)
  assert.equal(res.maybeSent, true)

  // Verify real Gemini.app 1.159.5 pattern where Value sits on parent scroll area and button label is 提交
  const realAfterWrite = parseTreeText([
    '0 standard window Gemini - 新对话',
    '\t83 scroll area, Value: 【探针测试，勿发送】测试后台写入与发送按钮 AX 标签, Secondary Actions: scroll up, scroll down',
    '\t\t84 text entry area (settable) 分配任务 【探针测试，勿发送】测试后台写入与发送按钮 AX 标签',
    '\t106 button 提交',
  ].join('\n'))
  const realTa = findComposerTextArea(realAfterWrite)
  assert.ok(realTa)
  assert.equal(isComposerEmpty(realAfterWrite, realTa!), false)
  assert.equal(findSendButton(realAfterWrite)?.index, 106)

  const realEmpty = parseTreeText([
    '0 standard window Gemini - 新对话',
    '\t83 scroll area, Value: 分配任务, Secondary Actions: scroll up, scroll down',
    '\t\t84 text entry area (settable) 分配任务',
  ].join('\n'))
  const emptyTa = findComposerTextArea(realEmpty)
  assert.ok(emptyTa)
  assert.equal(isComposerEmpty(realEmpty, emptyTa!), true)
})

test('GeminiAppDriver rejects unbound dispatch without new-chat button and unbound followup', async () => {
  let clicked = false
  const privateChatTree = [
    '0 standard window Gemini - 私聊',
    '\t1 button (selected) 对话',
    '\t2 text entry area (settable) 问问 Gemini',
  ].join('\n')
  const mockComputer: OrcaComputerRunner = {
    async launchAppBackground() {
      return { ok: true, delivery: 'background' }
    },
    async launchAppActivate() {
      return { ok: true }
    },
    async getAppState() {
      return {
        ok: true,
        snapshot: {
          snapshotId: 's',
          windowTitle: 'Gemini - 私聊',
          windowId: 1,
          pid: 1,
          bundleId: 'com.google.GeminiMacOS',
          focusedElementId: null,
          disabledIndexes: new Set(),
          treeText: privateChatTree,
          nodes: parseTreeText(privateChatTree),
        },
      }
    },
    async click() {
      clicked = true
      return { ok: true }
    },
    async setValue() {
      return { ok: true }
    },
  }
  const unboundSlot: SlotRecord = {
    id: 'app-1',
    target: 'app',
    index: 1,
    status: 'busy',
    convTitle: null,
    convId: null,
    mountDir: '/tmp',
    taskSpaceName: null,
    currentTaskId: 't-priv',
    leasePid: null,
    leaseStartedAt: null,
    lastError: null,
    updatedAt: 0,
  }
  const driver = new GeminiAppDriver({ computer: mockComputer, sleep: async () => {} })
  const rInit = await driver.dispatch({
    taskId: 't-priv',
    slot: unboundSlot,
    prompt: 'hi',
    mountDir: '/tmp',
    model: null,
    isFollowup: false,
    permission: 'safe_auto',
  })
  assert.equal(rInit.ok, false)
  assert.equal(clicked, false)

  const rFu = await driver.dispatch({
    taskId: 't-priv',
    slot: unboundSlot,
    prompt: 'hi',
    mountDir: '/tmp',
    model: null,
    isFollowup: true,
    permission: 'safe_auto',
  })
  assert.equal(rFu.ok, false)
  assert.equal(clicked, false)
})

test('buildWebDispatchScript fails cleanly when task mode or send clicks all fail', async (t) => {
  const stageDir = mkdtempSync(path.join(os.tmpdir(), 'gb-stage-'))
  t.after(() => rmSync(stageDir, { recursive: true, force: true }))
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...vals: unknown[]) => Promise<void>

  const runScript = async (webMode: 'chat' | 'task', opts?: { sendFound?: boolean; dialog?: boolean; taskSelected?: boolean }) => {
    const logs: string[] = []
    const script = buildWebDispatchScript({
      taskSpaceName: 'gemini-bridge-web-1',
      prompt: 'hello world',
      webMode,
      stagePath: path.join(stageDir, '.web-stage.json'),
    })
    assert.equal(script.includes('eval('), false)
    const fakePage = {
      goto: async () => {},
      snapshot: async () => '问问 Gemini',
      fill: async () => true,
      click: async () => {
        if (opts?.sendFound) return
        throw new Error('button unavailable')
      },
      evaluate: async (fn: unknown) => {
        const src = String(fn)
        if (src.includes('markTargets')) {
          return {
            needsLogin: false,
            composerFound: true,
            composerInShadow: false,
            composerLabel: opts?.taskSelected ? '描述任务' : '问问 Gemini',
            composerText: 'hello world',
            sendFound: Boolean(opts?.sendFound),
            sendInShadow: false,
            pickerFound: false,
            pickerInShadow: false,
            pickerLabel: '',
            taskFound: false,
            taskInShadow: false,
            taskSelected: Boolean(opts?.taskSelected),
            stopFound: false,
            busy: false,
            url: 'https://gemini.google.com/app',
          }
        }
        if (src.includes('[role="dialog"]')) {
          return { found: Boolean(opts?.dialog) }
        }
        if (src.includes('promptAppeared')) {
          return {
            submitted: false,
            url: 'https://gemini.google.com/app',
            hasStop: false,
            msgCount: 0,
            composerCleared: false,
            promptAppeared: false,
          }
        }
        if (src.includes('prevBlockSignatures')) {
          return { prevCount: 0, prevLastText: '', prevBlockSignatures: [] }
        }
        if (src.includes('needle')) return { ok: true, text: 'hello world' }
        if (src.includes('location.href')) return 'https://gemini.google.com/app'
        return false
      },
      keyboard: {
        press: async () => {
          throw new Error('enter failed')
        },
      },
    }
    const fakeConsole = { log: (msg: string) => logs.push(msg) }
    await new AsyncFunction('listTaskSpaces', 'createTaskSpace', 'setTimeout', 'console', script)(
      async () => [],
      async () => ({ page: () => fakePage }),
      (fn: () => void) => fn(),
      fakeConsole,
    )
    return parseEgoJsonResult<{ ok: boolean; maybeSent?: boolean; error?: string }>(logs.join('\n'))
  }

  // No send button, and Enter fails: it was tried, and a failed press does not prove that nothing went out.
  const chatRes = await runScript('chat')
  assert.equal(chatRes?.ok, false)
  assert.equal(chatRes?.maybeSent, true)

  const taskRes = await runScript('task')
  assert.equal(taskRes?.ok, false)
  assert.equal(taskRes?.maybeSent, false)

  // Fail-closed: send clicked but submission never confirmed -> ok: false, maybeSent: true
  const maybeSentRes = await runScript('chat', { sendFound: true })
  assert.equal(maybeSentRes?.ok, false)
  assert.equal(maybeSentRes?.maybeSent, true)

  // Blocking dialog (e.g. Task mode onboarding consent modal): what counts is whether anything was pressed before.
  for (const sendFound of [true, false]) {
    const dialogRes = await runScript('chat', { sendFound, dialog: true })
    assert.equal(dialogRes?.ok, false)
    assert.equal(dialogRes?.maybeSent, sendFound)
    assert.match(dialogRes?.error ?? '', /对话框/)
  }
})

test('GeminiAppDriver captures newly created sidebar conversation title after unbound dispatch', async () => {
  type Phase = 'init' | 'after_new' | 'after_write' | 'after_send'
  let phase: Phase = 'init'
  const trees: Record<Phase, string> = {
    init: [
      '0 standard window Gemini - 新对话',
      '\t1 button 发起新对话',
      '\t2 列表 边栏',
      '\t\t3 button 旧对话',
      '\t4 button (selected) 任务',
      '\t5 text entry area (settable) 分配任务',
    ].join('\n'),
    after_new: [
      '0 standard window Gemini - 新对话',
      '\t1 button (selected) 发起新对话',
      '\t2 列表 边栏',
      '\t\t3 button 旧对话',
      '\t4 button (selected) 任务',
      '\t5 text entry area (settable) 分配任务',
    ].join('\n'),
    after_write: [
      '0 standard window Gemini - 新对话',
      '\t1 button (selected) 发起新对话',
      '\t2 列表 边栏',
      '\t\t3 button 旧对话',
      '\t4 button (selected) 任务',
      '\t5 text entry area (settable) 分配任务, Value: audit prompt',
      '\t6 button 提交',
    ].join('\n'),
    after_send: [
      '0 standard window Gemini - 状态机审计核验',
      '\t1 button 发起新对话',
      '\t2 列表 边栏',
      '\t\t7 button (selected) 状态机审计核验',
      '\t\t3 button 旧对话',
      '\t4 button (selected) 任务',
      '\t5 text entry area (settable) 分配任务',
      '\t8 button 停止',
      '\t9 heading 读 .gemini-bridge/t-cap/brief.md 照做',
    ].join('\n'),
  }
  assert.equal(findSelectedSidebarConversation(parseTreeText(trees.after_send)), '状态机审计核验')
  const driver = new GeminiAppDriver({
    sleep: async () => {},
    computer: {
      async launchAppBackground() {
        return { ok: true, delivery: 'background' }
      },
      async launchAppActivate() {
        return { ok: true }
      },
      async getAppState() {
        return {
          ok: true,
          snapshot: {
            snapshotId: phase,
            windowTitle: 'Gemini',
            windowId: 1,
            pid: 1,
            bundleId: 'com.google.GeminiMacOS',
            focusedElementId: null,
            disabledIndexes: new Set(),
            treeText: trees[phase],
            nodes: parseTreeText(trees[phase]),
          },
        }
      },
      async click(_app, idx) {
        if (idx === 1) phase = 'after_new'
        if (idx === 6) phase = 'after_send'
        return { ok: true, delivery: 'background' }
      },
      async setValue() {
        phase = 'after_write'
        return { ok: true }
      },
    },
  })
  const res = await driver.dispatch({
    taskId: 't-cap',
    slot: {
      id: 'app-1',
      target: 'app',
      index: 1,
      status: 'busy',
      convTitle: null,
      convId: null,
      mountDir: null,
      taskSpaceName: null,
      currentTaskId: 't-cap',
      leasePid: null,
      leaseStartedAt: null,
      lastError: null,
      updatedAt: 0,
    },
    prompt: 'audit prompt',
    mountDir: '/tmp',
    model: null,
    isFollowup: false,
    permission: 'safe_auto',
  })
  assert.equal(res.ok, true)
  assert.equal(res.convTitle, '状态机审计核验')

  // Verify real Gemini.app 1.159.5 live post-send labels
  const livePostSend = parseTreeText([
    '0 standard window Gemini - Demo Repo Task Run',
    '\t7 列表 边栏',
    '\t\t110 button (selected) “Demo Repo Task Run”，进行中',
    '\t89 scroll area, Value: 接下来做什么？',
    '\t\t90 text entry area (settable) 接下来做什么？',
    '\t96 button 停止回答',
  ].join('\n'))
  assert.equal(findStopButton(livePostSend)?.index, 96)
  const postSendTa = findComposerTextArea(livePostSend)
  assert.ok(postSendTa)
  assert.equal(isComposerEmpty(livePostSend, postSendTa!), true)
  assert.equal(normalizeSidebarTitle('“Demo Repo Task Run”，进行中'), 'Demo Repo Task Run')
  assert.equal(normalizeSidebarTitle('“Demo Repo Task Run”，需要注意'), 'Demo Repo Task Run')
  assert.equal(findSelectedSidebarConversation(livePostSend), 'Demo Repo Task Run')
  assert.equal(findSidebarConversationButton(livePostSend, 'Demo Repo Task Run')?.index, 110)

  // Verify real Backup can't be completed confirmation card matches safe_auto backup_continue
  const liveBackupCard = parseTreeText([
    '0 standard window Gemini',
    '\t83 container Backup can’t be completed',
    '\t\t84 heading Backup can’t be completed',
    '\t\t85 text “demo-repo” is over the 100,000-file backup limit',
    '\t\t87 button 停止',
    '\t\t88 button 继续',
  ].join('\n'))
  const backupHit = findDetectedConfirmation(liveBackupCard)
  assert.equal(backupHit?.kind, 'backup_continue')
  assert.equal(backupHit?.button.index, 88)

  // Verify real folder-access confirmation card with Unicode bidi marks + task-ID active check after title rename
  const liveFolderAccessTree = [
    '0 standard window Gemini - Demo Repo Audit Task',
    '\t7 列表 边栏',
    '\t\t8 button (selected) “Demo Repo Audit Task”，需要注意',
    '\t77 heading 读 .gemini-bridge/20261229-092329-41c383/brief.md 照做（工作目录 /Users/dev/workspace/demo-repo）。',
    '\t83 container 要授予对“\u2068demo-repo\u2069”的访问权限吗？',
    '\t\t84 heading 要授予对“\u2068demo-repo\u2069”的访问权限吗？',
    '\t\t85 text 要允许 Gemini 为完成任务而查看和控制“\u2068demo-repo\u2069”吗？了解详情',
    '\t\t86 button 取消',
    '\t\t87 button 允许',
  ].join('\n')
  const folderNodes = parseTreeText(liveFolderAccessTree)
  const folderHit = findDetectedConfirmation(folderNodes)
  assert.equal(folderHit?.kind, 'folder_access')
  assert.equal(folderHit?.toolName, 'demo-repo')
  assert.equal(folderHit?.button.index, 87)

  const clickedIndexes: number[] = []
  const renameDriver = new GeminiAppDriver({
    sleep: async () => {},
    computer: {
      async launchAppBackground() {
        return { ok: true, delivery: 'background' }
      },
      async launchAppActivate() {
        return { ok: true }
      },
      async getAppState() {
        return {
          ok: true,
          snapshot: {
            snapshotId: 'fa',
            windowTitle: 'Gemini - Demo Repo Audit Task',
            windowId: 1,
            pid: 1,
            bundleId: 'com.google.GeminiMacOS',
            focusedElementId: null,
            disabledIndexes: new Set(),
            treeText: liveFolderAccessTree,
            nodes: folderNodes,
          },
        }
      },
      async click(_app, idx) {
        clickedIndexes.push(idx)
        return { ok: true, delivery: 'background' }
      },
      async setValue() {
        return { ok: true }
      },
    },
  })
  const pollOut = await renameDriver.poll(
    {
      id: 'app-1',
      target: 'app',
      index: 1,
      status: 'busy',
      convTitle: '读 .gemini-bridge/20261229-092329-41c383/brief.md',
      convId: null,
      mountDir: '/Users/dev/workspace/demo-repo',
      taskSpaceName: null,
      currentTaskId: '20261229-092329-41c383',
      leasePid: null,
      leaseStartedAt: null,
      lastError: null,
      updatedAt: 0,
    },
    'safe_auto',
  )
  assert.equal(pollOut.needsApproval, false)
  assert.equal(pollOut.convTitle, 'Demo Repo Audit Task')
  assert.deepEqual(clickedIndexes, [87])
})

test('GeminiAppDriver safe_auto allows task projectDir and blocks parent connected folder', async () => {
  const tmpState = mkdtempSync(path.join(os.tmpdir(), 'gb-drv-state-'))
  try {
    saveDoctorCache(
      {
        checkedAt: Date.now(),
        ok: true,
        items: [],
        connectedFolders: ['/Users/dev/Downloads'],
        activeUserAlias: 'user1',
        geminiInstalled: true,
        geminiRunning: true,
        geminiVersion: '1.159.5',
        orcaComputerAvailable: true,
        orcaComputerBackground: true,
        egoBrowserPath: null,
      },
      tmpState,
    )

    const makeDriver = (folderName: string, clickedOut: number[]) => {
      const treeText = [
        '0 standard window Gemini - Worktree Task',
        '\t1 heading 读 .gemini-bridge/t-sub/brief.md',
        `\t2 container 要授予对“\u2068${folderName}\u2069”的访问权限吗？`,
        `\t\t3 heading 要授予对“\u2068${folderName}\u2069”的访问权限吗？`,
        '\t\t4 button 取消',
        '\t\t5 button 允许',
      ].join('\n')
      const nodes = parseTreeText(treeText)
      return new GeminiAppDriver({
        stateDir: tmpState,
        sleep: async () => {},
        computer: {
          async launchAppBackground() {
            return { ok: true, delivery: 'background' }
          },
          async launchAppActivate() {
            return { ok: true }
          },
          async getAppState() {
            return {
              ok: true,
              snapshot: {
                snapshotId: 'sub',
                windowTitle: 'Gemini - Worktree Task',
                windowId: 1,
                pid: 1,
                bundleId: 'com.google.GeminiMacOS',
                focusedElementId: null,
                disabledIndexes: new Set(),
                treeText,
                nodes,
              },
            }
          },
          async click(_app, idx) {
            clickedOut.push(idx)
            return { ok: true, delivery: 'background' }
          },
          async setValue() {
            return { ok: true }
          },
        },
      })
    }

    const slot: SlotRecord = {
      id: 'app-1',
      target: 'app',
      index: 1,
      status: 'busy',
      convTitle: 'Worktree Task',
      convId: null,
      mountDir: '/Users/dev/Downloads',
      taskSpaceName: null,
      currentTaskId: 't-sub',
      leasePid: null,
      leaseStartedAt: null,
      lastError: null,
      updatedAt: 0,
    }

    const projectDir = '/Users/dev/Downloads/task-101'
    const clickedProject: number[] = []
    const projectRes = await makeDriver('task-101', clickedProject).poll(slot, 'safe_auto', projectDir)
    assert.equal(projectRes.needsApproval, false)
    assert.deepEqual(clickedProject, [5])

    const clickedParent: number[] = []
    const parentRes = await makeDriver('Downloads', clickedParent).poll(slot, 'safe_auto', projectDir)
    assert.equal(parentRes.needsApproval, true)
    assert.deepEqual(clickedParent, [])
  } finally {
    rmSync(tmpState, { recursive: true, force: true })
  }
})

test('GeminiAppDriver stopTask denies pending confirmation then clicks Stop and isolates wrong slot', async () => {
  const confirmTree = [
    '0 standard window Gemini - Bridge Slot 1',
    '\t1 heading 读 .gemini-bridge/t-1/brief.md',
    '\t2 container 要授予对“\u2068task-101\u2069”的访问权限吗？',
    '\t\t3 heading 要授予对“\u2068task-101\u2069”的访问权限吗？',
    '\t\t4 button 取消',
    '\t\t5 button 允许',
  ].join('\n')
  const generatingTree = [
    '0 standard window Gemini - Bridge Slot 1',
    '\t1 heading 读 .gemini-bridge/t-1/brief.md',
    '\t10 button 停止回答',
  ].join('\n')
  const stoppedTree = generatingTree.split('\n').slice(0, 2).join('\n')
  const confirmNodes = parseTreeText(confirmTree)
  const hit = findDetectedConfirmation(confirmNodes)
  assert.equal(hit?.denyButton?.index, 4)

  const clicks: number[] = []
  let pollCount = 0
  const driver = new GeminiAppDriver({
    sleep: async () => {},
    computer: {
      async launchAppBackground() {
        return { ok: true, delivery: 'background' }
      },
      async launchAppActivate() {
        return { ok: true }
      },
      async getAppState() {
        pollCount += 1
        const treeText = pollCount === 1 ? confirmTree : clicks.includes(10) ? stoppedTree : generatingTree
        return {
          ok: true,
          snapshot: {
            snapshotId: `s-${pollCount}`,
            windowTitle: 'Gemini - Bridge Slot 1',
            windowId: 1,
            pid: 1,
            bundleId: 'com.google.GeminiMacOS',
            focusedElementId: null,
            disabledIndexes: new Set(),
            treeText,
            nodes: parseTreeText(treeText),
          },
        }
      },
      async click(_app, idx) {
        clicks.push(idx)
        return { ok: true, delivery: 'background' }
      },
      async setValue() {
        return { ok: true }
      },
    },
  })

  const slot1: SlotRecord = {
    id: 'app-1',
    target: 'app',
    index: 1,
    status: 'needs_approval',
    convTitle: 'Bridge Slot 1',
    convId: null,
    mountDir: '/Users/dev/Downloads',
    taskSpaceName: null,
    currentTaskId: 't-1',
    leasePid: null,
    leaseStartedAt: null,
    lastError: null,
    updatedAt: 0,
  }
  const wrongSlot: SlotRecord = { ...slot1, id: 'app-2', index: 2, convTitle: 'Bridge Slot 2', currentTaskId: 't-2' }

  const wrongStopped = await driver.stopTask(wrongSlot)
  assert.equal(wrongStopped, false)
  assert.deepEqual(clicks, [])

  pollCount = 0
  const stopped = await driver.stopTask(slot1)
  assert.equal(stopped, true)
  assert.deepEqual(clicks, [4, 10])
})

test('cleanAppliedModeLabel strips accessible picker phrasing cleanly', () => {
  assert.equal(cleanAppliedModeLabel('打开模式选择器，当前模式为“Helium 中”'), 'Helium 中')
  assert.equal(cleanAppliedModeLabel('開啟模式挑選器，目前為「自動」模式'), '自動')
  assert.equal(cleanAppliedModeLabel('已选模型：Helium'), 'Helium')
  assert.equal(cleanAppliedModeLabel('Helium keyboard_arrow_down'), 'Helium')
  assert.equal(cleanAppliedModeLabel('Open mode picker, current mode is "Pro High"'), 'Pro High')
  assert.equal(cleanAppliedModeLabel('Helium\n中'), 'Helium 中')
  assert.equal(cleanAppliedModeLabel('   '), null)
  assert.equal(cleanAppliedModeLabel(null), null)
})

test('serializeGeminiMessageElement preserves Markdown tables, fenced code indentation, lists, and inline styles', () => {
  type FakeNode = {
    nodeType: number
    tagName?: string
    nodeValue?: string
    className?: string
    textContent?: string
    attrs?: Record<string, string>
    childNodes?: FakeNode[]
    getAttribute?: (name: string) => string | null
    querySelector?: (sel: string) => FakeNode | null
    querySelectorAll?: (sel: string) => FakeNode[]
  }
  const txt = (nodeValue: string): FakeNode => ({ nodeType: 3, nodeValue, textContent: nodeValue })
  const collectText = (n: FakeNode): string => {
    if (n.nodeType === 3) return n.nodeValue ?? ''
    return (n.childNodes ?? []).map(collectText).join('')
  }
  const matchOne = (n: FakeNode, token: string): boolean => {
    if (n.nodeType !== 1) return false
    const tag = (n.tagName ?? '').toUpperCase()
    const cls = n.className ?? ''
    if (token === 'code') return tag === 'CODE'
    if (token === 'pre') return tag === 'PRE'
    if (token === 'table') return tag === 'TABLE'
    if (token === 'th') return tag === 'TH'
    if (token === 'td') return tag === 'TD'
    if (token === 'tr') return tag === 'TR'
    if (token === 'thead tr') return false
    if (token === '.code-block-decoration') return cls.includes('code-block-decoration')
    return false
  }
  const findAll = (n: FakeNode, selector: string, out: FakeNode[] = []): FakeNode[] => {
    const parts = selector.split(',').map((s) => s.trim())
    const walk = (cur: FakeNode, ancestors: FakeNode[]) => {
      if (cur.nodeType === 1) {
        for (const p of parts) {
          if (p.includes(' ')) {
            const [parentTok, childTok] = p.split(/\s+/)
            if (
              matchOne(cur, childTok) &&
              ancestors.some((a) =>
                parentTok.startsWith('.')
                  ? (a.className ?? '').includes(parentTok.slice(1))
                  : (a.tagName ?? '').toUpperCase() === parentTok.toUpperCase(),
              )
            ) {
              out.push(cur)
              break
            }
          } else if (matchOne(cur, p)) {
            out.push(cur)
            break
          }
        }
      }
      for (const ch of cur.childNodes ?? []) {
        walk(ch, [...ancestors, cur])
      }
    }
    walk(n, [])
    return out
  }
  const el = (
    tagName: string,
    childNodes: FakeNode[] = [],
    opts?: { className?: string; attrs?: Record<string, string> },
  ): FakeNode => {
    const node: FakeNode = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      className: opts?.className ?? '',
      attrs: opts?.attrs ?? {},
      childNodes,
      getAttribute: (name) => opts?.attrs?.[name] ?? null,
    }
    node.textContent = collectText(node)
    node.querySelectorAll = (sel) => findAll(node, sel)
    node.querySelector = (sel) => findAll(node, sel)[0] ?? null
    return node
  }

  const root = el('div', [
    el('h2', [txt('重试策略')]),
    el('p', [
      txt('使用 '),
      el('strong', [txt('指数退避')]),
      txt(' 与 '),
      el('code', [txt('429')]),
      txt(' 过滤，参考 '),
      el('a', [txt('文档')], { attrs: { href: 'https://example.com/retry' } }),
      txt('。'),
    ]),
    el('table-block', [
      el('table', [
        el('thead', [el('tr', [el('th', [txt('策略')]), el('th', [txt('公式')])])]),
        el('tbody', [
          el('tr', [el('td', [txt('纯退避')]), el('td', [txt('a|b')])]),
          el('tr', [el('td', [txt('全抖动')]), el('td', [txt('rand(0, cap)')])]),
        ]),
      ]),
      el('div', [el('button', [txt('导出到表格')])], { className: 'table-footer' }),
    ]),
    el('code-block', [
      el('div', [el('span', [txt('Python')]), el('button', [txt('复制代码')])], {
        className: 'code-block-decoration',
      }),
      el('pre', [
        el(
          'code',
          [txt('def demo():\n    x = "```"\n    return x\n')],
          { className: 'language-python' },
        ),
      ]),
    ]),
    el('ul', [
      el('li', [
        txt('外层'),
        el('ul', [el('li', [txt('内层')])]),
      ]),
    ]),
  ])

  const md = serializeGeminiMessageElement(root)
  assert.ok(md.includes('## 重试策略'))
  assert.ok(md.includes('**指数退避**'))
  assert.ok(md.includes('`429`'))
  assert.ok(md.includes('[文档](https://example.com/retry)'))
  assert.ok(md.includes('| 策略 | 公式 |'))
  assert.ok(md.includes('| --- | --- |'))
  assert.ok(md.includes('| 纯退避 | a\\|b |'))
  assert.ok(!md.includes('导出到表格'))
  assert.ok(!md.includes('复制代码'))
  assert.ok(md.includes('````python\ndef demo():\n    x = "```"\n    return x\n````'))
  assert.ok(md.includes('- 外层\n  - 内层'))
})

test('ask mode reads sidebar attention suffix without switching, web scripts handle takeover, and web poll tolerates transient errors', async () => {
  const clicked: number[] = []
  const slot: SlotRecord = {
    id: 'app-1',
    target: 'app',
    index: 1,
    status: 'busy',
    convTitle: 'Task Alpha',
    convId: null,
    mountDir: '/tmp',
    taskSpaceName: null,
    currentTaskId: 't-alpha',
    leasePid: null,
    leaseStartedAt: null,
    lastError: null,
    updatedAt: 0,
  }
  const driver = new GeminiAppDriver({
    sleep: async () => {},
    computer: {
      async launchAppBackground() {
        return { ok: true }
      },
      async launchAppActivate() {
        return { ok: true }
      },
      async getAppState() {
        const treeText = [
          '0 standard window Gemini - Other Chat',
          '\t1 列表 边栏',
          '\t\t2 button Task Alpha，需要注意',
          '\t\t3 button (selected) Other Chat',
        ].join('\n')
        return {
          ok: true,
          snapshot: {
            snapshotId: 'ask-peek',
            windowTitle: 'Gemini - Other Chat',
            windowId: 1,
            pid: 1,
            bundleId: 'com.google.GeminiMacOS',
            focusedElementId: null,
            disabledIndexes: new Set(),
            treeText,
            nodes: parseTreeText(treeText),
          },
        }
      },
      async click(_app, idx) {
        clicked.push(idx)
        return { ok: true }
      },
      async setValue() {
        return { ok: true }
      },
    },
  })

  const peekRes = await driver.poll(slot, 'ask')
  assert.equal(peekRes.reachable, true)
  assert.equal(peekRes.needsApproval, true)
  assert.deepEqual(clicked, [])

  const pollScript = buildWebPollScript('gemini-bridge-web-1')
  const stopScript = buildWebStopScript('gemini-bridge-web-1')
  assert.ok(pollScript.includes('claimTaskSpace') && pollScript.includes('takeOverTaskSpace'))
  assert.ok(stopScript.includes('claimTaskSpace') && stopScript.includes('takeOverTaskSpace'))

  const flakyDriver = new GeminiWebDriver({
    runner: {
      async runScript() {
        return { ok: false, stdout: '', stderr: 'transient timeout' }
      },
    },
  })
  const webSlot: SlotRecord = { ...slot, id: 'web-1', target: 'web', taskSpaceName: 'gemini-bridge-web-1' }
  const r1 = await flakyDriver.poll(webSlot, '/tmp/flaky-res.md', '')
  const r2 = await flakyDriver.poll(webSlot, '/tmp/flaky-res.md', '')
  const r3 = await flakyDriver.poll(webSlot, '/tmp/flaky-res.md', '')
  assert.equal(r1.reachable, true)
  assert.equal(r2.reachable, true)
  assert.equal(r3.reachable, false)
})

type MockDomNode = {
  nodeType: number
  tagName?: string
  nodeValue?: string
  className?: string
  textContent?: string
  innerText?: string
  value?: string
  hidden?: boolean
  disabled?: boolean
  readOnly?: boolean
  attrs: Record<string, string>
  style: Record<string, string>
  childNodes: MockDomNode[]
  children: MockDomNode[]
  parentElement: MockDomNode | null
  parentNode: MockDomNode | null
  nextElementSibling: MockDomNode | null
  shadowRoot: { host: MockDomNode; childNodes: MockDomNode[]; children: MockDomNode[] } | null
  getAttribute: (name: string) => string | null
  hasAttribute: (name: string) => boolean
  setAttribute: (name: string, val: string) => void
  removeAttribute: (name: string) => void
  getRootNode: () => unknown
  getBoundingClientRect?: () => { left: number; top: number; right: number; bottom: number; width: number; height: number }
}

function makeMockDoc(rootNodes: MockDomNode[], href = 'https://gemini.google.com/app') {
  const linkTree = (node: MockDomNode, parent: MockDomNode | null, root: unknown) => {
    node.parentElement = parent && parent.nodeType === 1 ? parent : null
    node.parentNode = parent
    node.getRootNode = () => root
    const elemKids = node.childNodes.filter((c) => c.nodeType === 1)
    node.children = elemKids
    for (let i = 0; i < elemKids.length; i += 1) {
      elemKids[i].nextElementSibling = elemKids[i + 1] ?? null
      linkTree(elemKids[i], node, root)
    }
    if (node.shadowRoot) {
      const sr = node.shadowRoot
      sr.host = node
      sr.children = sr.childNodes.filter((c) => c.nodeType === 1)
      for (let j = 0; j < sr.children.length; j += 1) {
        sr.children[j].nextElementSibling = sr.children[j + 1] ?? null
        linkTree(sr.children[j], null, sr)
      }
    }
  }
  const collectText = (node: MockDomNode): string => {
    if (node.nodeType === 3) return node.nodeValue ?? ''
    if (node.shadowRoot && node.childNodes.length === 0) {
      return node.shadowRoot.childNodes.map(collectText).join('')
    }
    return node.childNodes.map(collectText).join('')
  }
  const body = mEl('body', rootNodes)
  const doc = {
    location: { href },
    defaultView: { innerHeight: 900 },
    body,
  }
  linkTree(body, null, doc)
  const refreshText = (node: MockDomNode) => {
    if (node.nodeType === 1) {
      node.childNodes.forEach(refreshText)
      node.shadowRoot?.childNodes.forEach(refreshText)
      const t = collectText(node)
      node.textContent = t
      node.innerText = t
    }
  }
  refreshText(body)
  return doc
}

function mTxt(text: string): MockDomNode {
  return {
    nodeType: 3,
    nodeValue: text,
    textContent: text,
    innerText: text,
    attrs: {},
    style: {},
    childNodes: [],
    children: [],
    parentElement: null,
    parentNode: null,
    nextElementSibling: null,
    shadowRoot: null,
    getAttribute: () => null,
    hasAttribute: () => false,
    setAttribute: () => {},
    removeAttribute: () => {},
    getRootNode: () => null,
  }
}

function mEl(
  tagName: string,
  childNodes: MockDomNode[] = [],
  opts?: {
    className?: string
    attrs?: Record<string, string>
    disabled?: boolean
    hidden?: boolean
    shadowChildren?: MockDomNode[]
    rect?: { left: number; top: number; right: number; bottom: number; width: number; height: number }
  },
): MockDomNode {
  const attrs: Record<string, string> = { ...(opts?.attrs ?? {}) }
  const node: MockDomNode = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    className: opts?.className ?? '',
    disabled: opts?.disabled ?? false,
    hidden: opts?.hidden ?? false,
    attrs,
    style: {},
    childNodes,
    children: [],
    parentElement: null,
    parentNode: null,
    nextElementSibling: null,
    shadowRoot: null,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    hasAttribute: (name) => name in attrs,
    setAttribute: (name, val) => {
      attrs[name] = val
    },
    removeAttribute: (name) => {
      delete attrs[name]
    },
    getRootNode: () => null,
    getBoundingClientRect: opts?.rect ? () => opts.rect! : undefined,
  }
  if (opts?.shadowChildren) {
    node.shadowRoot = {
      host: node,
      childNodes: opts.shadowChildren,
      children: [],
    }
  }
  return node
}

test('Route 1 handles redesigned Gemini Web UI with Ask Gemini composer, no message-content, and false login banner', () => {
  const prompt = 'Compare mutex and rwlock for read-heavy cache'
  const preDoc = makeMockDoc([
    mEl('div', [mTxt('登录帮助中心')], { className: 'notice-banner' }),
    mEl('main', [
      mEl('header', [
        mEl('button', [mTxt('Gemini 自动')], { attrs: { 'aria-haspopup': 'menu' } }),
      ]),
      mEl('div', [mTxt('今天想做点什么？')], { className: 'greeting' }),
      mEl('div', [
        mEl('div', [], {
          attrs: { role: 'textbox', contenteditable: 'true', 'aria-label': '问问 Gemini' },
          rect: { left: 100, top: 720, right: 800, bottom: 780, width: 700, height: 60 },
        }),
        mEl('button', [mTxt('对话')], { attrs: { role: 'tab', 'aria-selected': 'true' } }),
        mEl('button', [mTxt('任务')], { attrs: { role: 'tab', 'aria-selected': 'false' } }),
        mEl('button', [], {
          attrs: { 'aria-label': '提交' },
          rect: { left: 760, top: 740, right: 796, bottom: 776, width: 36, height: 36 },
        }),
      ]),
    ]),
  ])

  const inspected = inspectGeminiWebPage(preDoc, { markTargets: true })
  assert.equal(inspected.needsLogin, false)
  assert.equal(inspected.composerFound, true)
  assert.equal(inspected.sendFound, true)
  assert.equal(inspected.taskFound, true)
  assert.equal(inspected.pickerFound, true)
  assert.equal(inspected.pickerLabel, 'Gemini 自动')

  const baseline = captureGeminiWebBaseline(preDoc, serializeGeminiMessageElement)
  const anchor = makePromptAnchor(prompt)
  assert.equal(baseline.prevCount, 0)

  const postDoc = makeMockDoc([
    mEl('div', [mTxt('登录帮助中心')], { className: 'notice-banner' }),
    mEl('main', [
      mEl('header', [
        mEl('button', [mTxt('Gemini 自动')], { attrs: { 'aria-haspopup': 'menu' } }),
      ]),
      mEl('div', [
        mEl('div', [
          mEl('div', [mEl('p', [mTxt(prompt)])], { className: 'new-user-bubble' }),
          mEl(
            'div',
            [
              mEl('p', [mTxt('Use '), mEl('strong', [mTxt('RWLock')]), mTxt(' for read-heavy workloads.')]),
            ],
            { className: 'new-ai-bubble' },
          ),
        ]),
      ]),
      mEl('div', [
        mEl('div', [], {
          attrs: { role: 'textbox', contenteditable: 'true', 'aria-label': '问问 Gemini' },
          rect: { left: 100, top: 720, right: 800, bottom: 780, width: 700, height: 60 },
        }),
      ]),
    ]),
  ])

  const state = extractGeminiWebState(postDoc, { ...baseline, ...anchor }, serializeGeminiMessageElement)
  assert.equal(state.source, 'structural')
  assert.equal(state.busy, false)
  assert.equal(state.responseCount, 1)
  assert.equal(state.text, 'Use **RWLock** for read-heavy workloads.')
})

test('Route 1 keeps classic selector mode with stale guard, handles multi-paragraph follow-ups, truncated prompt diff, shadow DOM, and login states', () => {
  // 1. Classic Gemini Web UI uses selector mode and preserves stale guard
  const classicPre = makeMockDoc([
    mEl('main', [
      mEl('message-content', [mEl('p', [mTxt('Old classic reply')])]),
      mEl('div', [
        mEl('div', [], { attrs: { role: 'textbox', contenteditable: 'true', 'aria-label': '为 Gemini 输入提示' } }),
      ]),
    ]),
  ])
  const classicBase = captureGeminiWebBaseline(classicPre, serializeGeminiMessageElement)
  assert.equal(classicBase.prevCount, 1)
  const classicSame = extractGeminiWebState(classicPre, { ...classicBase, ...makePromptAnchor('new q') }, serializeGeminiMessageElement)
  assert.equal(classicSame.source, 'selector')
  assert.equal(classicSame.responseCount, 1)
  assert.equal(classicSame.text, 'Old classic reply')

  // 2. Multi-paragraph follow-up turn on redesigned UI returns only Turn 2 reply
  const turn2Prompt = 'Paragraph one of question two.\n\nParagraph two of question two.'
  const fuPre = makeMockDoc([
    mEl('main', [
      mEl('div', [
        mEl('div', [
          mEl('div', [mEl('p', [mTxt('Turn 1 question')])]),
          mEl('div', [mEl('p', [mTxt('Turn 1 answer')])]),
        ]),
      ]),
      mEl('div', [mEl('textarea', [], { attrs: { 'aria-label': '问问 Gemini' } })]),
    ]),
  ])
  const fuBase = captureGeminiWebBaseline(fuPre, serializeGeminiMessageElement)
  const fuPost = makeMockDoc([
    mEl('main', [
      mEl('div', [
        mEl('div', [
          mEl('div', [mEl('p', [mTxt('Turn 1 question')])]),
          mEl('div', [mEl('p', [mTxt('Turn 1 answer')])]),
        ]),
        mEl('div', [
          mEl('div', [
            mEl('p', [mTxt('Paragraph one of question two.')]),
            mEl('p', [mTxt('Paragraph two of question two.')]),
          ]),
          mEl('div', [mEl('p', [mTxt('Turn 2 real reply.')])]),
        ]),
      ]),
      mEl('div', [mEl('textarea', [], { attrs: { 'aria-label': '问问 Gemini' } })]),
    ]),
  ])
  const fuState = extractGeminiWebState(fuPost, { ...fuBase, ...makePromptAnchor(turn2Prompt) }, serializeGeminiMessageElement)
  assert.equal(fuState.source, 'structural')
  assert.equal(fuState.text, 'Turn 2 real reply.')

  // 3. Rewritten/truncated prompt falls back to Tier 2b block signature diff
  const diffPre = makeMockDoc([
    mEl('main', [
      mEl('div', [mTxt('Gemini 自动')]),
      mEl('div', [mTxt('对话')]),
      mEl('div', [mTxt('任务')]),
      mEl('div', [mTxt('Previous turn text')]),
      mEl('div', [mEl('textarea', [])]),
    ]),
  ])
  const diffBase = captureGeminiWebBaseline(diffPre, serializeGeminiMessageElement)
  const diffPost = makeMockDoc([
    mEl('main', [
      mEl('div', [mTxt('Gemini 自动')]),
      mEl('div', [mTxt('对话')]),
      mEl('div', [mTxt('任务')]),
      mEl('div', [mTxt('Previous turn text')]),
      mEl('div', [mEl('p', [mTxt('Fresh diff reply after summary')])]),
      mEl('div', [mEl('textarea', [])]),
    ]),
  ])
  const diffState = extractGeminiWebState(
    diffPost,
    { ...diffBase, ...makePromptAnchor('Completely rewritten original user prompt that disappeared') },
    serializeGeminiMessageElement,
  )
  assert.equal(diffState.source, 'structural')
  assert.equal(diffState.text, 'Fresh diff reply after summary')

  // 4. Open Shadow DOM composer and response
  const shadowDoc = makeMockDoc([
    mEl('main', [
      mEl('gemini-turn', [], {
        shadowChildren: [
          mEl('div', [mEl('p', [mTxt('Shadow question')])]),
          mEl('div', [mEl('p', [mTxt('Shadow answer')])]),
        ],
      }),
      mEl('gemini-composer', [], {
        shadowChildren: [
          mEl('div', [], { attrs: { role: 'textbox', contenteditable: 'true' } }),
          mEl('button', [mTxt('Send')], { attrs: { type: 'submit' } }),
        ],
      }),
    ]),
  ])
  const shadowInspect = inspectGeminiWebPage(shadowDoc)
  assert.equal(shadowInspect.composerFound, true)
  assert.equal(shadowInspect.composerInShadow, true)
  assert.equal(shadowInspect.sendFound, true)
  assert.equal(shadowInspect.needsLogin, false)
  const shadowState = extractGeminiWebState(shadowDoc, { prevCount: 0, prevLastText: '', ...makePromptAnchor('Shadow question') }, serializeGeminiMessageElement)
  assert.equal(shadowState.source, 'structural')
  assert.equal(shadowState.text, 'Shadow answer')

  // 5. True logged-out vs missing-composer page
  const loggedOutDoc = makeMockDoc([
    mEl('header', [mEl('a', [mTxt('Sign in')], { attrs: { href: 'https://accounts.google.com/ServiceLogin' } })]),
    mEl('main', [mEl('p', [mTxt('Welcome')])]),
  ])
  const loInspect = inspectGeminiWebPage(loggedOutDoc)
  assert.equal(loInspect.needsLogin, true)
  assert.equal(loInspect.composerFound, false)

  const loadingDoc = makeMockDoc([mEl('main', [mEl('p', [mTxt('Loading workspace...')])])])
  const loadInspect = inspectGeminiWebPage(loadingDoc)
  assert.equal(loadInspect.needsLogin, false)
  assert.equal(loadInspect.composerFound, false)
})

test('Route 1 guards thinking placeholders, never ends a task on structural source, and emits valid JS scripts', async () => {
  const thinkingDoc = makeMockDoc([
    mEl('main', [
      mEl('div', [mEl('p', [mTxt('Explain epoll')])]),
      mEl('div', [mEl('p', [mTxt('正在思考...')])]),
      mEl('div', [mEl('textarea', [])]),
    ]),
  ])
  const thinkingState = extractGeminiWebState(
    thinkingDoc,
    { prevCount: 0, prevLastText: '', ...makePromptAnchor('Explain epoll') },
    serializeGeminiMessageElement,
  )
  assert.equal(thinkingState.busy, true)
  assert.equal(thinkingState.text, '')
  assert.equal(thinkingState.source, 'structural')

  const slot: SlotRecord = {
    id: 'web-1',
    target: 'web',
    index: 1,
    status: 'busy',
    convTitle: null,
    convId: null,
    mountDir: null,
    taskSpaceName: 'gemini-bridge-web-1',
    currentTaskId: 'w-struct',
    leasePid: null,
    leaseStartedAt: null,
    lastError: null,
    updatedAt: 0,
  }
  const structDriver = new GeminiWebDriver({
    runner: {
      async runScript() {
        return {
          ok: true,
          stdout: '__GEMINI_BRIDGE_JSON__:{"reachable":true,"source":"structural","responseText":"结构化结果"}',
          stderr: '',
        }
      },
    },
  })
  // What it can read goes into the result, but on a page it does not know it cannot tell whether that is all.
  for (let read = 0; read < 6; read += 1) {
    const { ending, responseText } = await structDriver.poll(slot, '/tmp/nonexistent-struct-r.md', '')
    assert.deepEqual([ending, responseText], [undefined, '结构化结果'])
  }

  // Verify generated browser-side scripts compile with zero SyntaxError
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...vals: unknown[]) => Promise<void>
  const dispatchScript = buildWebDispatchScript({ taskSpaceName: 's1', prompt: 'hi', webMode: 'task', model: 'fast', thinkingLevel: 'medium', stagePath: '/tmp/unused/.web-stage.json' })
  const pollScript = buildWebPollScript('s1', undefined, { prevCount: 0, prevLastText: '', ...makePromptAnchor('hi'), prevBlockSignatures: ['Gemini 自动'] })
  const stopScript = buildWebStopScript('s1')
  assert.doesNotThrow(() => new AsyncFunction('listTaskSpaces', 'createTaskSpace', 'claimTaskSpace', 'takeOverTaskSpace', 'useTaskSpace', 'setTimeout', 'console', dispatchScript))
  assert.doesNotThrow(() => new AsyncFunction('listTaskSpaces', 'claimTaskSpace', 'takeOverTaskSpace', 'useTaskSpace', 'console', pollScript))
  assert.doesNotThrow(() => new AsyncFunction('listTaskSpaces', 'claimTaskSpace', 'takeOverTaskSpace', 'useTaskSpace', 'console', stopScript))
})

test('new x9f619 UI extracts model-response cleanly without content_copy/edit in both Tier 1 and unlabeled Tier 2', () => {
  const prompt = 'HTTP 404 是什么意思？'
  const answer = 'HTTP 状态码 404 表示服务器未找到请求的资源（Not Found）。'
  const buildTree = (withTestIds: boolean) => {
    const dt = (k: string, v: string): Record<string, string> => (withTestIds ? { [k]: v } : {})
    const userActions = mEl(
      'div',
      [
        mEl('button', [mEl('span', [mTxt('content_copy')])], {
          attrs: dt('data-testid', 'user-turn-copy-button'),
        }),
        mEl('button', [mEl('span', [mTxt('edit')])], {
          attrs: dt('data-testid', 'user-turn-edit-button'),
        }),
      ],
      { className: 'x9f619', attrs: dt('data-testid', 'user-turn-actions') },
    )
    const responseBar = mEl(
      'div',
      [
        mEl('button', [mEl('span', [mTxt('content_copy')])], {
          attrs: dt('data-testid', 'response-copy-button'),
        }),
      ],
      {
        className: 'x9f619',
        attrs: { role: 'toolbar', ...dt('data-testid', 'chat-response-action-bar') },
      },
    )
    const doc = makeMockDoc([
      mEl('main', [
        mEl(
          'article',
          [
            mEl(
              'div',
              [
                mEl(
                  'section',
                  [
                    mEl(
                      'div',
                      [mEl('div', [mEl('p', [mTxt(prompt)])], { attrs: dt('data-testid', 'user-prompt-content') })],
                      { className: 'x9f619', attrs: dt('data-testid', 'user-prompt-bubble') },
                    ),
                    userActions,
                  ],
                  { className: 'x9f619', attrs: { 'aria-label': '你', ...dt('data-test-id', 'user-query') } },
                ),
                mEl(
                  'section',
                  [
                    mEl('div', [mEl('div', [mEl('div', [mEl('div', [mEl('p', [mTxt(answer)])])])])]),
                    responseBar,
                  ],
                  { className: 'x9f619', attrs: { 'aria-label': 'Gemini', ...dt('data-test-id', 'model-response') } },
                ),
              ],
              { className: 'x9f619', attrs: dt('data-testid', 'latest-turn-exchange') },
            ),
          ],
          { attrs: { 'aria-label': '对话' } },
        ),
        mEl('div', [
          mEl('div', [], {
            attrs: { role: 'textbox', contenteditable: 'true', 'aria-label': '问问 Gemini', ...dt('data-testid', 'prompt-input') },
            rect: { left: 100, top: 720, right: 800, bottom: 780, width: 700, height: 60 },
          }),
          mEl('button', [mTxt('Helium keyboard_arrow_down')], {
            attrs: { 'aria-label': '已选模型：Helium', 'aria-haspopup': 'menu', ...dt('data-test-id', 'bard-mode-menu-button') },
          }),
        ]),
      ]),
    ])
    return { doc, userActions }
  }

  // 1. With data-test-id attributes -> Tier 1 selector mode
  const tagged = buildTree(true)
  const inspected = inspectGeminiWebPage(tagged.doc, { markTargets: true })
  assert.equal(inspected.needsLogin, false)
  assert.equal(inspected.composerFound, true)
  assert.equal(inspected.pickerFound, true)
  assert.equal(cleanAppliedModeLabel(inspected.pickerLabel), 'Helium')
  assert.equal(serializeGeminiMessageElement(tagged.userActions), '')

  const base = captureGeminiWebBaseline(tagged.doc, serializeGeminiMessageElement)
  assert.equal(base.prevCount, 1)
  const tier1 = extractGeminiWebState(
    tagged.doc,
    { prevCount: 0, prevLastText: '', ...makePromptAnchor(prompt) },
    serializeGeminiMessageElement,
  )
  assert.equal(tier1.source, 'selector')
  assert.equal(tier1.text, answer)
  assert.equal(tier1.text.includes('content_copy'), false)
  assert.equal(tier1.text.includes('edit'), false)

  // 2. With ALL data-test-id / data-testid attributes stripped -> Tier 2 structural fallback
  const stripped = buildTree(false)
  assert.equal(serializeGeminiMessageElement(stripped.userActions), '')
  const tier2 = extractGeminiWebState(
    stripped.doc,
    { prevCount: 0, prevLastText: '', prevBlockSignatures: [], ...makePromptAnchor(prompt) },
    serializeGeminiMessageElement,
  )
  assert.equal(tier2.source, 'structural')
  assert.equal(tier2.text, answer)
  assert.equal(tier2.text.includes('content_copy'), false)
  assert.equal(tier2.text.includes('edit'), false)
})

test('the page behind an open dialog counts only for the one who asks for it', () => {
  // Angular marks what is next to its overlay as hidden for as long as a dialog is open.
  const doc = makeMockDoc([
    mEl('chat-app', [mEl('main', [mEl('form', [
      mEl('div', [], { attrs: { role: 'textbox', contenteditable: 'true' } }),
      mEl('button', [], { attrs: { 'aria-label': '停止回答' } }),
    ])])], { attrs: { 'aria-hidden': 'true' } }),
  ])
  const seen = (options?: object) => {
    const { composerFound, stopFound, busy } = inspectGeminiWebPage(doc, options)
    return [composerFound, stopFound, busy]
  }
  // A dispatch does not type into a page that has a dialog in front of it.
  assert.deepEqual(seen(), [false, false, false])
  assert.deepEqual(seen({ behindDialog: true }), [true, true, true])
})

test('v0.1.3 hardening: CSP-safe scripts, side-nav exclusion inside main, toolbar stability, and cross-process poll persistence', async () => {
  // 1. Zero eval() in all generated browser scripts
  const dScript = buildWebDispatchScript({ taskSpaceName: 's1', prompt: 'hi', webMode: 'task', stagePath: '/tmp/unused/.web-stage.json' })
  const pScript = buildWebPollScript('s1')
  const sScript = buildWebStopScript('s1')
  assert.equal(dScript.includes('eval('), false)
  assert.equal(pScript.includes('eval('), false)
  assert.equal(sScript.includes('eval('), false)
  // Leaving the page stops nothing, and takes the Stop button away from the user.
  assert.equal(/goto|about:blank/.test(sScript), false)

  // 2. side-nav inside <main> is completely excluded from baseline and Tier 2 extraction
  const sideNavPre = makeMockDoc([
    mEl('main', [
      mEl('div', [
        mEl('div', [mEl('span', [mTxt('Old History Title')], { attrs: { 'data-test-id': 'conversation-title' } })], {
          attrs: { 'data-test-id': 'conversation' },
        }),
      ], { attrs: { 'data-test-id': 'side-nav' } }),
      mEl('div', [
        mEl('div', [], { attrs: { role: 'textbox', contenteditable: 'true', 'data-test-id': 'prompt-input' } }),
      ]),
    ]),
  ])
  const sideNavBase = captureGeminiWebBaseline(sideNavPre, serializeGeminiMessageElement)
  assert.equal(sideNavBase.prevBlockSignatures.some((s: string) => s.includes('Old History Title')), false)
  const sideNavPost = makeMockDoc([
    mEl('main', [
      mEl('div', [
        mEl('div', [mEl('span', [mTxt('Brand New Sidebar Chat Title')], { attrs: { 'data-test-id': 'conversation-title' } })], {
          attrs: { 'data-test-id': 'conversation' },
        }),
      ], { attrs: { 'data-test-id': 'side-nav' } }),
      mEl('div', [mEl('p', [mTxt('Actual reply body')])]),
      mEl('div', [
        mEl('div', [], { attrs: { role: 'textbox', contenteditable: 'true', 'data-test-id': 'prompt-input' } }),
      ]),
    ]),
  ])
  const sideNavState = extractGeminiWebState(
    sideNavPost,
    { ...sideNavBase, ...makePromptAnchor('Unmatched prompt text') },
    serializeGeminiMessageElement,
  )
  assert.equal(sideNavState.text, 'Actual reply body')
  assert.equal(sideNavState.text.includes('Brand New Sidebar Chat Title'), false)

  // 3. Cross-process poll stability persistence via .web-baseline.json + toolbar threshold
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gb-web-persist-'))
  try {
    const resultPath = path.join(tmpDir, 'result.md')
    const slot: SlotRecord = {
      id: 'web-1',
      target: 'web',
      index: 1,
      status: 'busy',
      convTitle: null,
      convId: null,
      mountDir: null,
      taskSpaceName: 'gemini-bridge-web-1',
      currentTaskId: 'w-persist',
      leasePid: null,
      leaseStartedAt: null,
      lastError: null,
      updatedAt: 0,
    }
    const runnerNoToolbar = {
      async runScript() {
        return {
          ok: true,
          stdout: '__GEMINI_BRIDGE_JSON__:{"reachable":true,"ending":null,"source":"selector","responseText":"部分正文"}',
          stderr: '',
        }
      },
    }
    const dispatchRunner = {
      async runScript() {
        return {
          ok: true,
          stdout: '__GEMINI_BRIDGE_JSON__:{"ok":true,"taskSpaceName":"gemini-bridge-web-1","convUrl":"https://gemini.google.com/app/1","prevCount":0,"prevLastText":"","prevBlockSignatures":[]}',
          stderr: '',
        }
      },
    }
    await new GeminiWebDriver({ runner: dispatchRunner }).dispatch({
      taskId: 'w-persist',
      slot,
      prompt: 'hi',
      resultPath,
      egoServerName: '',
      timeoutSec: 30,
    })

    // Fresh GeminiWebDriver instance per poll (simulating separate CLI poll processes)
    // As long as the page does not say that it has ended, it has not, however often the same text is read
    for (let read = 0; read < 6; read += 1) {
      const { ending, responseText } = await new GeminiWebDriver({ runner: runnerNoToolbar }).poll(slot, resultPath, '')
      assert.deepEqual([ending, responseText], [undefined, '部分正文'])
    }

    // Once it does -> completes on 2nd identical read across fresh instances
    const runnerWithToolbar = {
      async runScript() {
        return {
          ok: true,
          stdout: '__GEMINI_BRIDGE_JSON__:{"reachable":true,"ending":"written","source":"selector","responseText":"完整正文"}',
          stderr: '',
        }
      },
    }
    const t1 = await new GeminiWebDriver({ runner: runnerWithToolbar }).poll(slot, resultPath, '')
    const t2 = await new GeminiWebDriver({ runner: runnerWithToolbar }).poll(slot, resultPath, '')
    assert.equal(t1.ending, undefined)
    assert.equal(t2.ending, 'written')
    assert.equal(t2.responseText, '完整正文')
    // A poller of 0.3.1 that goes on after an update does not find the tab without these two.
    const { prevCount, prevLastText } = JSON.parse(readFileSync(path.join(tmpDir, '.web-baseline.json'), 'utf8'))
    assert.deepEqual([prevCount, prevLastText], [0, ''])
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('an answer that was on the page before a round was sent is not the reply to it', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gb-web-earlier-'))
  try {
    const slot = { id: 'web-1', index: 1, taskSpaceName: 'gemini-bridge-web-1' } as SlotRecord
    const resultPath = path.join(tmpDir, 'result.md')
    let said: object = { ok: true, prevCount: 1, prevLastText: 'an earlier answer', prevBlockSignatures: [] }
    const runScript = async () => ({ ok: true, stdout: `__GEMINI_BRIDGE_JSON__:${JSON.stringify(said)}`, stderr: '' })
    const driver = new GeminiWebDriver({ runner: { runScript } })
    await driver.dispatch({ taskId: 'w-earlier', slot, prompt: 'hi', resultPath, egoServerName: '', timeoutSec: 30 })
    const look = async (responseCount: number, responseText: string) => {
      said = { reachable: true, ending: 'written', source: 'selector', responseCount, responseText }
      const seen = await driver.poll(slot, resultPath, '')
      return [seen.ending, seen.responseText]
    }
    for (let read = 0; read < 3; read += 1) assert.deepEqual(await look(1, 'an earlier answer'), [undefined, ''])
    assert.deepEqual([await look(2, 'the reply'), await look(2, 'the reply')], [[undefined, 'the reply'], ['written', 'the reply']])
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
