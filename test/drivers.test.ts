import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
  listSidebarConversations,
  normalizeSidebarTitle,
} from '../src/drivers/gemini-app-driver.ts'
import {
  buildWebDispatchScript,
  buildWebPollScript,
  buildWebStopScript,
  cleanAppliedModeLabel,
  GeminiWebDriver,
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

  const convs = listSidebarConversations(nodes)
  assert.ok(convs.includes('Demo Task Alpha'))
  assert.ok(convs.includes('API Pagination Notes'))
  assert.ok(!convs.includes('库'))
})

test('detects Chinese/English confirmation cards and enforces bound-slot isolation', async () => {
  const confirmTreeBound = [
    '0 standard window Gemini',
    '\t1 列表 边栏',
    '\t\t2 button (selected) Bridge Slot 1',
    '\t\t3 button Bridge Slot 10',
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
    async scroll() {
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
  const slotOther: SlotRecord = { ...slotBound, id: 'app-2', index: 2, convTitle: 'Bridge Slot 2' }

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

test('GeminiWebDriver uses ego-browser API safely and requires two stable reads to finish', async () => {
  const script = buildWebDispatchScript({
    taskSpaceName: 'gemini-bridge-web-1',
    prompt: 'hello',
    isFollowup: false,
    webMode: 'task',
    model: 'fast',
    thinkingLevel: 'medium',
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
          stdout: '__GEMINI_BRIDGE_JSON__:{"reachable":true,"busy":false,"responseText":"最终结论"}',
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

  const p1 = await driver.poll(slot, '/tmp/r.md', '')
  assert.equal(p1.done, false)
  const p2 = await driver.poll(slot, '/tmp/r.md', '')
  assert.equal(p2.done, true)
  assert.equal(p2.responseText, '最终结论')
  assert.equal(calls, 2)

  // Verify stderr JSON marker parsing (matching ego-browser nodejs live behavior)
  const stderrDriver = new GeminiWebDriver({
    runner: {
      async runScript() {
        return {
          ok: true,
          stdout: '',
          stderr: '[ego-browser:notice] update\n__GEMINI_BRIDGE_JSON__:{"reachable":true,"busy":false,"responseText":"来自stderr"}\n[1 "s" ready]',
        }
      },
    },
  })
  const sp1 = await stderrDriver.poll(slot, '/tmp/nonexistent-baseline-r.md', '')
  assert.equal(sp1.done, false)
  const sp2 = await stderrDriver.poll(slot, '/tmp/nonexistent-baseline-r.md', '')
  assert.equal(sp2.done, true)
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
    async scroll() {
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
    async scroll() {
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

test('buildWebDispatchScript fails cleanly when task mode or send clicks all fail', async () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...vals: unknown[]) => Promise<void>

  const runScript = async (webMode: 'chat' | 'task') => {
    const logs: string[] = []
    const script = buildWebDispatchScript({
      taskSpaceName: 'gemini-bridge-web-1',
      prompt: 'hello',
      isFollowup: false,
      webMode,
    })
    const fakePage = {
      goto: async () => {},
      snapshot: async () => '为 Gemini 输入提示',
      fill: async () => {},
      click: async () => {
        throw new Error('button unavailable')
      },
      evaluate: async (fn: unknown) => {
        const src = String(fn)
        if (src.includes('location.href') && !src.includes('hasStop')) return 'https://gemini.google.com/app'
        if (src.includes('hasStop')) return { hasStop: false, msgCount: 0, hasBox: true, boxText: 'hello', url: 'https://gemini.google.com/app' }
        return { prevCount: 0, prevLastText: '' }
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
    return parseEgoJsonResult<{ ok: boolean; error?: string }>(logs.join('\n'))
  }

  const chatRes = await runScript('chat')
  assert.equal(chatRes?.ok, false)
  const taskRes = await runScript('task')
  assert.equal(taskRes?.ok, false)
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
      async scroll() {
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
      async scroll() {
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
          async scroll() {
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
        const treeText = pollCount === 1 ? confirmTree : generatingTree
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
      async scroll() {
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
      async scroll() {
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
