import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import * as panel from '../src/panel.tsx'
import * as workerMain from '../src/worker.ts'
import type { BridgeStateView } from '../src/protocol.ts'
import { withStateSandbox } from './support/sandbox.ts'

function sampleState(withApproval: boolean): BridgeStateView {
  return {
    updatedAt: 1_700_000_000_000,
    config: {
      language: 'zh',
      defaultPermission: 'safe_auto',
      defaultModel: 'auto',
      defaultThinkingLevel: 'medium',
      modelMenuKeywords: '',
      maxAppSlots: 5,
      maxWebSlots: 5,
      approvalTimeoutMin: 0,
      webEnabled: true,
      webAllowOverflow: true,
      egoServerName: '',
      systemNotifications: true,
    },
    counts: {
      appBusy: withApproval ? 1 : 0,
      appTotal: 5,
      webBusy: 0,
      webTotal: 5,
      needsApproval: withApproval ? 1 : 0,
      running: withApproval ? 0 : 1,
      queued: 0,
      done: 1,
      failed: 0,
    },
    tasks: [
      {
        id: 't-approval',
        title: '补齐 parser 单元测试',
        target: 'app',
        webMode: null,
        status: withApproval ? 'needs_approval' : 'running',
        projectName: 'my-app',
        projectDir: '/Users/me/my-app',
        slotId: 'app-1',
        model: 'thinking',
        thinkingLevel: 'high',
        workType: 'code',
        appliedModeLabel: 'Pro 高',
        caller: {
          agent: 'claude',
          sessionId: 'sess-1',
          terminalId: 'term-1',
          paneKey: 'pane-1',
          workspaceId: 'ws-1',
          title: 'Refactor parser',
          repo: 'my-app',
          cwd: '/Users/me/my-app',
        },
        resultPath: '/Users/me/my-app/.gemini-bridge/t-approval/result.md',
        resultBytes: 2048,
        resultPreview: '已完成 2 个测试用例',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        startedAt: 1_700_000_000_000,
        finishedAt: null,
        approvalRequiredAt: withApproval ? 1_700_000_000_000 : null,
        approvalPrompt: withApproval ? '要运行 “run_command” 吗？' : null,
        approvalReason: withApproval ? '涉及命令执行，已暂停等待人工确认' : null,
        error: null,
        reason: null,
        overflowedFromApp: false,
        routedReason: '自动路由至 Gemini.app',
        workspaceChanged: null,
      },
    ],
    slots: [
      {
        id: 'app-1',
        target: 'app',
        index: 1,
        status: withApproval ? 'needs_approval' : 'busy',
        convTitle: 'Bridge Slot 1',
        mountDir: '/Users/me/my-app',
        taskSpaceName: null,
        currentTaskId: 't-approval',
        lastError: null,
      },
      {
        id: 'web-1',
        target: 'web',
        index: 1,
        status: 'idle',
        convTitle: null,
        mountDir: null,
        taskSpaceName: 'gemini-bridge-web-1',
        currentTaskId: null,
        lastError: null,
      },
    ],
    doctor: {
      checkedAt: 1_700_000_000_000,
      ok: true,
      connectedFolders: ['/Users/me/Downloads'],
      items: [
        {
          id: 'connected_folders',
          label: 'Gemini 关联文件夹',
          status: 'ok',
          detail: '已关联：/Users/me/Downloads',
          steps: [],
        },
      ],
    },
    telemetry: {
      sampledAt: 1_700_000_000_000,
      memory: {
        available: true,
        geminiAppMb: 90,
        geminiAppProcs: 4,
        egoBrowserMb: 850,
        egoBrowserProcs: 20,
        mcpServersMb: 60,
        mcpServerCount: 2,
        pollersMb: 12,
        pollerCount: 1,
        totalRssMb: 1012,
        systemTotalMb: 16384,
        systemPct: 6.2,
      },
      storage: {
        stateDirBytes: 150_000,
        tasksCount: 27,
        tasksBytes: 60_000,
        taskFilesDirs: 27,
        taskFilesBytes: 80_000,
        eventsBytes: 10_000,
        eventsLimitBytes: 5 * 1024 * 1024,
        projectHandoffDirs: 1,
        projectHandoffBytes: 40_000,
        totalBytes: 190_000,
      },
    },
  }
}

test('panel renders approval alert, chunks >16 KiB full results as Markdown, preserves preview on empty result, and switches tabs cleanly', async () => {
  let focused = 0
  let cancelledId = ''
  let lastPerm = ''
  let readMode: 'big' | 'empty' = 'big'
  const bigMarkdown = `${'# 大结果标题\n\n'}${'这是一段包含中文的多字节测试内容，用于验证超过 16 KiB 时会自动安全分片。\n'.repeat(260)}`
  const state = sampleState(true)

  const host = mockHost({
    requests: {
      'bridge.getState': () => state,
      'bridge.refresh': () => state,
      'bridge.focusGemini': () => {
        focused += 1
        return { ok: true }
      },
      'bridge.focusCaller': () => ({ ok: true, mode: 'terminal', message: '已跳回终端' }),
      'bridge.openResult': () => ({ ok: true, mode: 'editor', message: '已打开结果' }),
      'bridge.copyPath': () => ({ ok: true, path: '/Users/me/my-app/.gemini-bridge/t-approval/result.md' }),
      'bridge.pruneHistory': () => ({
        ok: true,
        result: { dryRun: false, prunedTasks: 0, prunedWebDirs: 0, prunedAppDirs: 0, prunedOrphanWebDirs: 0, keptTasks: 1 },
        state,
      }),
      'bridge.cancelTask': ({ taskId }) => {
        cancelledId = taskId
        return { ok: true, state: sampleState(false) }
      },
      'bridge.setPermission': ({ permission }) => {
        lastPerm = permission
        return {
          ok: true,
          state: { ...state, config: { ...state.config, defaultPermission: permission } },
        }
      },
      'bridge.runDoctor': () => state,
      'bridge.releaseSlot': () => ({ ok: true, state }),
      'bridge.readResult': () =>
        readMode === 'big'
          ? {
              ok: true,
              exists: true,
              content: bigMarkdown,
              totalChars: bigMarkdown.length,
              totalBytes: new TextEncoder().encode(bigMarkdown).length,
              offset: 0,
              nextOffset: new TextEncoder().encode(bigMarkdown).length,
              hasMore: false,
              path: '/tmp/r.md',
            }
          : {
              ok: true,
              exists: false,
              content: '',
              totalChars: 0,
              totalBytes: 0,
              offset: 0,
              nextOffset: 0,
              hasMore: false,
              path: '/tmp/r.md',
              message: 'result.md 尚未生成或为空',
            },
    },
  })

  const view = await mount(panel, { host })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  assert.ok(JSON.stringify(view.tree()).includes('已关闭'))

  // Expand task card if collapsed, then load large >16 KiB markdown result cleanly
  const loadBtn = view.find({ text: '加载完整结果' })
  if (!loadBtn) {
    await view.toggle({ label: '补齐 parser 单元测试' })
  }
  await view.press({ text: '加载完整结果' })
  assert.deepEqual(view.errors, [])
  assert.ok(JSON.stringify(view.tree()).includes('大结果标题'))

  // Collapse loaded result, then re-load empty readResult -> must NOT erase preview
  await view.press({ text: '收起结果' })
  readMode = 'empty'
  await view.press({ text: '加载完整结果' })
  const treeAfterEmpty = JSON.stringify(view.tree())
  assert.ok(treeAfterEmpty.includes('result.md 尚未生成或为空'))
  assert.ok(treeAfterEmpty.includes('已完成 2 个测试用例'))

  await view.press({ text: '切去 Gemini 审批' })
  assert.equal(focused, 1)

  await view.select({ label: '默认权限档位' }, 'ask')
  assert.equal(lastPerm, 'ask')

  await view.select({ label: 'Gemini Bridge 视图' }, 'slots')
  assert.ok(JSON.stringify(view.tree()).includes('App 槽位 #1'))

  await view.select({ label: 'Gemini Bridge 视图' }, 'safety')
  const safetyTree = JSON.stringify(view.tree())
  assert.ok(safetyTree.includes('/Users/me/Downloads'))
  assert.ok(safetyTree.includes('1012 MB'))
  assert.ok(safetyTree.includes('清理过期历史'))

  await view.press({ text: '停止任务' })
  assert.equal(cancelledId, 't-approval')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel invalidates cached full result after followup updates resultPath/updatedAt and splitMarkdownChunks avoids exact-boundary false truncation', async () => {
  const exact4 = 'a'.repeat(12_000 * 4)
  const exactSplit = panel.splitMarkdownChunks(exact4)
  assert.equal(exactSplit.chunks.length, 4)
  assert.equal(exactSplit.truncated, false)

  let currentState = sampleState(false)
  currentState.tasks[0] = {
    ...currentState.tasks[0],
    resultPath: '/tmp/turn-1.md',
    resultPreview: 'TURN-1-PREVIEW',
    updatedAt: 100,
  }
  const host = mockHost({
    requests: {
      'bridge.getState': () => currentState,
      'bridge.refresh': () => currentState,
      'bridge.focusGemini': () => ({ ok: true }),
      'bridge.focusCaller': () => ({ ok: true, mode: 'terminal' }),
      'bridge.openResult': () => ({ ok: true, mode: 'editor' }),
      'bridge.copyPath': () => ({ ok: true, path: '/tmp/turn-1.md' }),
      'bridge.pruneHistory': () => ({
        ok: true,
        result: { dryRun: false, prunedTasks: 0, prunedWebDirs: 0, prunedAppDirs: 0, prunedOrphanWebDirs: 0, keptTasks: 1 },
        state: currentState,
      }),
      'bridge.cancelTask': () => ({ ok: true, state: currentState }),
      'bridge.setPermission': () => ({ ok: true, state: currentState }),
      'bridge.runDoctor': () => currentState,
      'bridge.releaseSlot': () => ({ ok: true, state: currentState }),
      'bridge.readResult': () => ({
        ok: true,
        exists: true,
        content: 'OLD-TURN-1-FULL',
        totalChars: 15,
        totalBytes: 15,
        offset: 0,
        nextOffset: 15,
        hasMore: false,
        path: '/tmp/turn-1.md',
      }),
    },
  })

  const view = await mount(panel, { host })
  if (!view.find({ text: '实时查看输出' })) {
    await view.toggle({ label: '补齐 parser 单元测试' })
  }
  await view.press({ text: '实时查看输出' })
  assert.ok(JSON.stringify(view.tree()).includes('OLD-TURN-1-FULL'))

  // Simulate followup update pushed from worker
  currentState = {
    ...currentState,
    tasks: [
      {
        ...currentState.tasks[0],
        resultPath: '/tmp/turn-2.md',
        resultPreview: 'NEW-TURN-2-PREVIEW',
        updatedAt: 200,
      },
    ],
  }
  await view.post('bridge.stateChanged', currentState)
  const treeAfterFu = JSON.stringify(view.tree())
  assert.ok(!treeAfterFu.includes('OLD-TURN-1-FULL'))
  assert.ok(treeAfterFu.includes('NEW-TURN-2-PREVIEW'))
  await view.unmount()
})

test('panel keeps loaded full result across updatedAt-only pushes and evicts removed tasks from cache', async () => {
  let readCalls = 0
  let currentState = sampleState(false)
  currentState.tasks[0] = {
    ...currentState.tasks[0],
    status: 'running',
    resultPath: '/tmp/live.md',
    resultBytes: 15,
    resultPreview: 'LIVE-PREVIEW',
    updatedAt: 100,
    finishedAt: null,
  }
  const host = mockHost({
    requests: {
      'bridge.getState': () => currentState,
      'bridge.refresh': () => currentState,
      'bridge.focusGemini': () => ({ ok: true }),
      'bridge.focusCaller': () => ({ ok: true, mode: 'terminal' }),
      'bridge.openResult': () => ({ ok: true, mode: 'editor' }),
      'bridge.copyPath': () => ({ ok: true, path: '/tmp/turn-1.md' }),
      'bridge.pruneHistory': () => ({
        ok: true,
        result: { dryRun: false, prunedTasks: 0, prunedWebDirs: 0, prunedAppDirs: 0, prunedOrphanWebDirs: 0, keptTasks: 1 },
        state: currentState,
      }),
      'bridge.cancelTask': () => ({ ok: true, state: currentState }),
      'bridge.setPermission': () => ({ ok: true, state: currentState }),
      'bridge.runDoctor': () => currentState,
      'bridge.releaseSlot': () => ({ ok: true, state: currentState }),
      'bridge.readResult': () => {
        readCalls += 1
        return {
          ok: true,
          exists: true,
          content: readCalls === 1 ? 'OLD-FULL-RESULT' : 'RELOADED-FULL-RESULT',
          totalChars: readCalls === 1 ? 15 : 20,
          totalBytes: readCalls === 1 ? 15 : 20,
          offset: 0,
          nextOffset: readCalls === 1 ? 15 : 20,
          hasMore: false,
          path: '/tmp/live.md',
        }
      },
    },
  })

  const view = await mount(panel, { host })
  if (!view.find({ text: '实时查看输出' })) {
    await view.toggle({ label: '补齐 parser 单元测试' })
  }
  await view.press({ text: '实时查看输出' })
  assert.ok(JSON.stringify(view.tree()).includes('OLD-FULL-RESULT'))

  // Push updatedAt-only update -> cache must stay intact
  currentState = {
    ...currentState,
    tasks: [{ ...currentState.tasks[0], updatedAt: 999 }],
  }
  await view.post('bridge.stateChanged', currentState)
  assert.ok(JSON.stringify(view.tree()).includes('OLD-FULL-RESULT'))

  // Remove task then add it back -> cache must have been evicted
  await view.post('bridge.stateChanged', { ...currentState, tasks: [] })
  await view.post('bridge.stateChanged', currentState)
  assert.ok(!JSON.stringify(view.tree()).includes('OLD-FULL-RESULT'))
  await view.unmount()
})

test('worker caps task previews so 25 long Chinese tasks stay well under 256 KiB', () => {
  const longChinese = '中'.repeat(4000)
  const sampleTask = {
    id: 't-big',
    title: '长文本任务',
    target: 'web' as const,
    mode: 'readonly_text' as const,
    webMode: 'chat' as const,
    status: 'done' as const,
    projectDir: null,
    mountDir: null,
    slotId: 'web-1',
    convId: null,
    convTitle: null,
    taskSpaceName: 'gemini-bridge-web-1',
    briefPath: '/tmp/b.md',
    resultPath: '/tmp/r.md',
    model: 'fast' as const,
    thinkingLevel: 'medium' as const,
    workType: 'extract' as const,
    appliedModeLabel: null,
    caller: null,
    permissionRequested: null,
    permissionEffective: 'safe_auto' as const,
    permissionClamped: false,
    createdAt: 1,
    updatedAt: 1,
    startedAt: 1,
    finishedAt: 2,
    approvalRequiredAt: null,
    approvalPrompt: null,
    approvalReason: null,
    error: null,
    reason: null,
    maybeSent: false,
    workerPid: null,
    followups: [],
    resultPreview: longChinese,
    overflowedFromApp: false,
    routedReason: 'test',
  }
  const tasks = Array.from({ length: workerMain.PANEL_MAX_TASKS }, (_, idx) =>
    workerMain.toTaskView({ ...sampleTask, id: `t-${idx}` }),
  )
  assert.ok(tasks[0].resultPreview.length <= workerMain.PANEL_PREVIEW_MAX_CHARS + 1)
  const payloadBytes = new TextEncoder().encode(JSON.stringify({ tasks })).length
  assert.ok(payloadBytes < 100_000)
})

test('worker activates with 5+5 default slots, answers requests, and updates status bar without refusals', async () => {
  await withStateSandbox(async () => {
    const host = mockHost({
      settings: {
        language: 'zh',
        defaultPermission: 'ask',
        defaultModel: 'auto',
        defaultThinkingLevel: 'medium',
        modelMenuKeywords: '',
        maxAppSlots: 5,
        maxWebSlots: 5,
        approvalTimeoutMin: 0,
        webEnabled: true,
        webAllowOverflow: true,
        egoServerName: '',
        systemNotifications: false,
      },
    })
    const worker = await mountWorker(workerMain, { host })
    const state = (await worker.request('bridge.refresh')) as BridgeStateView
    assert.equal(state.config.defaultPermission, 'ask')
    assert.equal(state.config.maxAppSlots, 5)
    assert.equal(state.config.maxWebSlots, 5)
    assert.ok(host.callsOf('statusBar.update').length >= 1)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })
})

test('panel distinguishes terminal vs chat callers, expands finished list, dismisses feedback, cleans mode label, and shows events progress percent', async () => {
  const cleanedView = workerMain.toTaskView({
    id: 't-mode',
    title: 'Mode Cleanup',
    target: 'web',
    mode: 'readonly_text',
    webMode: 'chat',
    status: 'done',
    projectDir: null,
    mountDir: null,
    slotId: 'web-1',
    convId: null,
    convTitle: null,
    taskSpaceName: 'gemini-bridge-web-1',
    briefPath: '/tmp/b.md',
    resultPath: '/tmp/r.md',
    model: 'fast',
    thinkingLevel: 'medium',
    workType: 'extract',
    appliedModeLabel: '打开模式选择器，当前模式为“Helium 中”',
    caller: null,
    permissionRequested: null,
    permissionEffective: 'safe_auto',
    permissionClamped: false,
    createdAt: 1,
    updatedAt: 1,
    startedAt: 1,
    finishedAt: 2,
    approvalRequiredAt: null,
    approvalPrompt: null,
    approvalReason: null,
    error: null,
    reason: null,
    maybeSent: false,
    workerPid: null,
    followups: [],
    resultPreview: 'ok',
    overflowedFromApp: false,
    routedReason: 'test',
  })
  assert.equal(cleanedView.appliedModeLabel, 'Helium 中')

  const base = sampleState(false)
  const finishedTasks = Array.from({ length: 15 }, (_, idx) => ({
    ...base.tasks[0],
    id: `fin-${idx + 1}`,
    title: `完成任务 ${idx + 1}`,
    status: 'done' as const,
    finishedAt: 1_700_000_000_000 + idx,
    caller:
      idx === 0
        ? { ...base.tasks[0].caller!, terminalId: 'term-1' }
        : { ...base.tasks[0].caller!, terminalId: null },
  }))
  const state: BridgeStateView = {
    ...base,
    tasks: finishedTasks,
    telemetry: {
      ...base.telemetry!,
      storage: {
        ...base.telemetry!.storage,
        eventsBytes: 2_500_000,
        eventsLimitBytes: 5_000_000,
      },
    },
  }

  const host = mockHost({
    requests: {
      'bridge.getState': () => state,
      'bridge.refresh': () => state,
      'bridge.focusGemini': () => ({ ok: true }),
      'bridge.focusCaller': () => ({ ok: true, mode: 'workspace', message: '已打开所在工作区' }),
      'bridge.openResult': () => ({ ok: true, mode: 'editor', message: '已打开' }),
      'bridge.copyPath': () => ({ ok: true, path: '/tmp/r.md' }),
      'bridge.pruneHistory': () => ({
        ok: true,
        result: { dryRun: false, prunedTasks: 0, prunedWebDirs: 0, prunedAppDirs: 0, prunedOrphanWebDirs: 0, keptTasks: 15 },
        state,
      }),
      'bridge.cancelTask': () => ({ ok: true, state }),
      'bridge.setPermission': () => ({ ok: true, state }),
      'bridge.runDoctor': () => state,
      'bridge.releaseSlot': () => ({ ok: true, state }),
      'bridge.readResult': () => ({
        ok: true,
        exists: true,
        content: 'ok',
        totalChars: 2,
        totalBytes: 2,
        offset: 0,
        nextOffset: 2,
        hasMore: false,
        path: '/tmp/r.md',
      }),
    },
  })

  const view = await mount(panel, { host })
  assert.ok(JSON.stringify(view.tree()).includes('最近完成 (12/15)'))
  assert.ok(JSON.stringify(view.tree()).includes('展开其余 3 条'))

  // Expand task 1 (terminalId present) and task 2 (chat-only, terminalId null)
  await view.toggle({ label: '完成任务 1' })
  assert.ok(JSON.stringify(view.tree()).includes('跳回主会话'))
  await view.toggle({ label: '完成任务 2' })
  assert.ok(JSON.stringify(view.tree()).includes('打开所在工作区'))

  // Expand remaining finished tasks and collapse back
  await view.press({ text: '展开其余 3 条' })
  assert.ok(JSON.stringify(view.tree()).includes('最近完成 (15)'))
  assert.ok(JSON.stringify(view.tree()).includes('完成任务 15'))
  await view.press({ text: '收起至最近 12 条' })
  assert.ok(JSON.stringify(view.tree()).includes('最近完成 (12/15)'))

  // Trigger feedback, dismiss manually, then trigger again and clear via tab switch
  await view.press({ text: '打开所在工作区' })
  assert.ok(JSON.stringify(view.tree()).includes('已打开所在工作区'))
  await view.press({ text: '关闭' })
  assert.ok(!JSON.stringify(view.tree()).includes('已打开所在工作区'))

  await view.press({ text: '打开所在工作区' })
  assert.ok(JSON.stringify(view.tree()).includes('已打开所在工作区'))
  await view.select({ label: 'Gemini Bridge 视图' }, 'safety')
  const safetyJson = JSON.stringify(view.tree())
  assert.ok(!safetyJson.includes('已打开所在工作区'))
  assert.ok(safetyJson.includes('events.jsonl 轮转水位（50%）'))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('readFileChunkUtf8 streams >90 KiB UTF-8 Chinese and emoji file without replacement chars or lost bytes', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-stream-'))
  try {
    const filePath = path.join(tmp, 'big.md')
    const line = '中文流式测试段落 🚀 with markdown | col1 | col2 |\n'
    const full = line.repeat(2000)
    const fullBytes = Buffer.byteLength(full, 'utf8')
    assert.ok(fullBytes > 90 * 1024)
    writeFileSync(filePath, full, 'utf8')

    let offset = 0
    let pages = 0
    let combined = ''
    while (true) {
      const chunk = workerMain.readFileChunkUtf8(filePath, offset, 36_000)
      pages += 1
      assert.ok(!chunk.content.includes('\uFFFD'), `unexpected U+FFFD at offset ${offset}`)
      assert.equal(chunk.totalBytes, fullBytes)
      assert.ok(chunk.nextOffset > offset || !chunk.hasMore)
      if (chunk.hasMore) {
        assert.ok(chunk.content.endsWith('\n'), 'expected clean newline boundary')
      }
      combined += chunk.content
      offset = chunk.nextOffset
      if (!chunk.hasMore) break
      assert.ok(pages < 20, 'too many stream pages')
    }
    assert.ok(pages >= 3)
    assert.equal(combined, full)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('panel streams multi-page results without 48 KiB truncation and labels bot_chat jump as 跳回主会话', async () => {
  const page1 = '第一段内容\n'.repeat(3000)
  const page2 = '第二段内容_PAGE2_END\n'.repeat(2000)
  const page1Bytes = new TextEncoder().encode(page1).length
  const page2Bytes = new TextEncoder().encode(page2).length
  const totalBytes = page1Bytes + page2Bytes

  const base = sampleState(false)
  const state: BridgeStateView = {
    ...base,
    tasks: [
      {
        ...base.tasks[0],
        id: 'stream-1',
        title: '流式大文件任务',
        status: 'done',
        finishedAt: 1_700_000_000_123,
        resultBytes: totalBytes,
        caller: {
          ...base.tasks[0].caller!,
          terminalId: null,
          sessionId: 'bot-sess-1',
          repo: 'sample-bot',
          jumpKind: 'bot_chat',
        },
      },
    ],
  }

  const requestedOffsets: number[] = []
  const host = mockHost({
    requests: {
      'bridge.getState': () => state,
      'bridge.refresh': () => state,
      'bridge.focusGemini': () => ({ ok: true }),
      'bridge.focusCaller': () => ({ ok: true, mode: 'bot_chat', message: '已跳回 sample-bot 对应会话' }),
      'bridge.openResult': () => ({ ok: true, mode: 'editor' }),
      'bridge.copyPath': () => ({ ok: true, path: '/tmp/r.md' }),
      'bridge.pruneHistory': () => ({
        ok: true,
        result: { dryRun: false, prunedTasks: 0, prunedWebDirs: 0, prunedAppDirs: 0, prunedOrphanWebDirs: 0, keptTasks: 1 },
        state,
      }),
      'bridge.cancelTask': () => ({ ok: true, state }),
      'bridge.setPermission': () => ({ ok: true, state }),
      'bridge.runDoctor': () => state,
      'bridge.releaseSlot': () => ({ ok: true, state }),
      'bridge.readResult': (input) => {
        const off = input?.offset ?? 0
        requestedOffsets.push(off)
        if (off === 0) {
          return {
            ok: true,
            exists: true,
            content: page1,
            totalChars: page1.length,
            totalBytes,
            offset: 0,
            nextOffset: page1Bytes,
            hasMore: true,
            path: state.tasks[0].resultPath,
          }
        }
        return {
          ok: true,
          exists: true,
          content: page2,
          totalChars: page2.length,
          totalBytes,
          offset: page1Bytes,
          nextOffset: totalBytes,
          hasMore: false,
          path: state.tasks[0].resultPath,
        }
      },
    },
  })

  const view = await mount(panel, { host })
  await view.toggle({ label: '流式大文件任务' })
  assert.ok(JSON.stringify(view.tree()).includes('跳回主会话'))

  await view.press({ text: '加载完整结果' })
  assert.deepEqual(requestedOffsets, [0])
  assert.ok(JSON.stringify(view.tree()).includes('继续流式加载'))

  await view.press({ text: /继续流式加载/ })
  assert.deepEqual(requestedOffsets, [0, page1Bytes])
  const afterSecond = JSON.stringify(view.tree())
  assert.ok(afterSecond.includes('第二段内容_PAGE2_END'))
  assert.ok(!afterSecond.includes('继续流式加载'))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

function assertStrictJsonValue(value: unknown, pathLabel = '$'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${pathLabel} contains non-finite number`)
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertStrictJsonValue(value[i], `${pathLabel}[${i}]`)
    }
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assert.notEqual(v, undefined, `${pathLabel}.${k} must not be undefined (host rejects non-JSON)`)
      assertStrictJsonValue(v, `${pathLabel}.${k}`)
    }
    return
  }
  assert.fail(`${pathLabel} has non-JSON type ${typeof value}`)
}

test('real worker readTaskResultRobust returns strict JSON without undefined fields', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const path = await import('node:path')
  await withStateSandbox(async (tmp) => {
    mkdirSync(path.join(tmp, 'tasks'), { recursive: true })
    mkdirSync(path.join(tmp, 'task-files', 't-nonempty'), { recursive: true })
    mkdirSync(path.join(tmp, 'task-files', 't-empty'), { recursive: true })
    const nonEmptyPath = path.join(tmp, 'task-files', 't-nonempty', 'result.md')
    const emptyPath = path.join(tmp, 'task-files', 't-empty', 'result.md')
    writeFileSync(nonEmptyPath, '# OK\n\nhello world\n', 'utf8')
    writeFileSync(emptyPath, '', 'utf8')

    const baseTask = {
      title: 'json check',
      target: 'web',
      mode: 'readonly_text',
      webMode: 'chat',
      status: 'done',
      projectDir: null,
      mountDir: null,
      slotId: 'web-1',
      convId: null,
      convTitle: null,
      taskSpaceName: 'gemini-bridge-web-1',
      briefPath: path.join(tmp, 'b.md'),
      model: 'fast',
      thinkingLevel: 'medium',
      workType: 'extract',
      appliedModeLabel: 'Helium 中',
      caller: null,
      permissionRequested: null,
      permissionEffective: 'safe_auto',
      permissionClamped: false,
      createdAt: 1,
      updatedAt: 1,
      startedAt: 1,
      finishedAt: 2,
      approvalRequiredAt: null,
      approvalPrompt: null,
      approvalReason: null,
      error: null,
      reason: null,
      maybeSent: false,
      workerPid: null,
      followups: [],
      resultPreview: '# OK',
      overflowedFromApp: false,
      routedReason: 'test',
    }
    writeFileSync(
      path.join(tmp, 'tasks', 't-nonempty.json'),
      JSON.stringify({ ...baseTask, id: 't-nonempty', resultPath: nonEmptyPath }),
    )
    writeFileSync(
      path.join(tmp, 'tasks', 't-empty.json'),
      JSON.stringify({ ...baseTask, id: 't-empty', resultPath: emptyPath, resultPreview: '' }),
    )

    const chunkDirect = workerMain.readTaskResultRobust('t-nonempty', { offset: 0, maxBytes: 36_000 })
    assertStrictJsonValue(chunkDirect)
    assert.equal('message' in chunkDirect, false)
    assert.equal(chunkDirect.ok, true)

    const fullDirect = workerMain.readTaskResultRobust('t-nonempty', { full: true })
    assertStrictJsonValue(fullDirect)
    assert.equal('message' in fullDirect, false)
    assert.equal(fullDirect.ok, true)

    const emptyDirect = workerMain.readTaskResultRobust('t-empty', { offset: 0, maxBytes: 36_000 })
    assertStrictJsonValue(emptyDirect)
    assert.equal(typeof emptyDirect.message, 'string')

    const host = mockHost({
      settings: {
        defaultPermission: 'safe_auto',
        defaultModel: 'auto',
        defaultThinkingLevel: 'medium',
        modelMenuKeywords: '',
        maxAppSlots: 5,
        maxWebSlots: 5,
        approvalTimeoutMin: 0,
        webEnabled: true,
        webAllowOverflow: true,
        egoServerName: '',
        systemNotifications: false,
      },
    })
    const worker = await mountWorker(workerMain, { host })
    const chunkRpc = await worker.request('bridge.readResult', {
      taskId: 't-nonempty',
      offset: 0,
      maxBytes: 36_000,
    })
    assertStrictJsonValue(chunkRpc)
    assert.equal('message' in chunkRpc, false)
    const fullRpc = await worker.request('bridge.readResult', { taskId: 't-nonempty', full: true })
    assertStrictJsonValue(fullRpc)
    assert.equal('message' in fullRpc, false)
    await worker.deactivate()
  })
})

test('panel auto-streams from empty state once running task produces first output', async () => {
  let hasOutput = false
  let readCalls = 0
  const base = sampleState(false)
  const makeState = (bytes: number, preview: string): BridgeStateView => ({
    ...base,
    tasks: [
      {
        ...base.tasks[0],
        id: 'empty-to-live',
        title: '等待首段输出任务',
        status: 'running',
        resultBytes: bytes,
        resultPreview: preview,
        finishedAt: null,
      },
    ],
  })

  const host = mockHost({
    requests: {
      'bridge.getState': () => makeState(0, ''),
      'bridge.refresh': () => makeState(hasOutput ? 32 : 0, hasOutput ? 'FIRST_CHUNK_OK' : ''),
      'bridge.focusGemini': () => ({ ok: true }),
      'bridge.focusCaller': () => ({ ok: true, mode: 'workspace' }),
      'bridge.openResult': () => ({ ok: true, mode: 'editor' }),
      'bridge.copyPath': () => ({ ok: true, path: '/tmp/r.md' }),
      'bridge.pruneHistory': () => ({
        ok: true,
        result: { dryRun: false, prunedTasks: 0, prunedWebDirs: 0, prunedAppDirs: 0, prunedOrphanWebDirs: 0, keptTasks: 1 },
        state: makeState(0, ''),
      }),
      'bridge.cancelTask': () => ({ ok: true, state: makeState(0, '') }),
      'bridge.setPermission': () => ({ ok: true, state: makeState(0, '') }),
      'bridge.runDoctor': () => makeState(0, ''),
      'bridge.releaseSlot': () => ({ ok: true, state: makeState(0, '') }),
      'bridge.readResult': () => {
        readCalls += 1
        if (!hasOutput) {
          return {
            ok: true,
            exists: false,
            content: '',
            totalChars: 0,
            totalBytes: 0,
            offset: 0,
            nextOffset: 0,
            hasMore: false,
            path: base.tasks[0].resultPath,
            message: 'result.md 尚未生成或为空',
          }
        }
        const text = '## 首段输出\n\nFIRST_CHUNK_OK\n'
        const b = new TextEncoder().encode(text).length
        return {
          ok: true,
          exists: true,
          content: text,
          totalChars: text.length,
          totalBytes: b,
          offset: 0,
          nextOffset: b,
          hasMore: false,
          path: base.tasks[0].resultPath,
        }
      },
    },
  })

  const view = await mount(panel, { host })
  await view.press({ text: '实时查看输出' })
  assert.equal(readCalls, 1)
  assert.ok(JSON.stringify(view.tree()).includes('正在等待首段输出'))

  hasOutput = true
  await view.post('bridge.stateChanged', makeState(32, 'FIRST_CHUNK_OK'))
  // Flush microtask queue so the async reload triggered by bridge.stateChanged resolves
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(readCalls >= 2)
  assert.ok(JSON.stringify(view.tree()).includes('FIRST_CHUNK_OK'))
  assert.ok(!JSON.stringify(view.tree()).includes('正在等待首段输出'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('splitMarkdownChunks keeps fenced code blocks balanced across chunks and pages', () => {
  const codeBody = '    value = compute_step(1, 2, 3, 4)\n'.repeat(800)
  const md = `\`\`\`python\n${codeBody}\`\`\`\n`
  const split = panel.splitMarkdownChunks(md, 12_000, 24, null)
  assert.ok(split.chunks.length >= 3)
  assert.equal(split.openFence, null)
  for (const ch of split.chunks) {
    assert.ok(ch.startsWith('```python\n'), 'chunk must start with opening fence header')
    assert.ok(ch.trimEnd().endsWith('\n```'), 'chunk must end with closing fence')
  }

  // Simulate page boundary falling right inside an open python code fence
  const page1 = '```python\n' + '    x = 1\n'.repeat(20)
  const s1 = panel.splitMarkdownChunks(page1, 12_000, 24, null)
  assert.ok(s1.openFence)
  assert.equal(s1.openFence?.header, '```python')
  assert.ok(s1.chunks[0].endsWith('\n```'))

  const page2 = '    y = 2\n```\n\n结束段落\n'
  const s2 = panel.splitMarkdownChunks(page2, 12_000, 24, s1.openFence)
  assert.equal(s2.openFence, null)
  assert.ok(s2.chunks[0].startsWith('```python\n    y = 2\n```'))
  assert.ok(s2.chunks[0].includes('结束段落'))
})

test('live running web stream reloads from offset 0 without byte corruption and keeps card open on done', async () => {
  const partial1 =
    '| 策略 | 说明 |\n| --- | --- |\n| 退避 | 按\n\n```python\ndef fn(x: Dict\n```\n'
  const partial2 =
    '| 策略 | 说明 |\n| --- | --- |\n| 退避 | 按窗口平滑 |\n\n```python\ndef fn(x: Dict, List, Optional):\n    return x\n```\n'
  let currentText = partial1
  const requestedOffsets: number[] = []
  const base = sampleState(false)
  const makeState = (status: 'running' | 'done', text: string): BridgeStateView => {
    const bytes = new TextEncoder().encode(text).length
    return {
      ...base,
      tasks: [
        {
          ...base.tasks[0],
          id: 'live-rewrite-1',
          title: '运行中流式重写任务',
          target: 'web',
          webMode: 'chat',
          status,
          resultBytes: bytes,
          resultPreview: text.slice(0, 500),
          finishedAt: status === 'done' ? 1_700_000_000_500 : null,
        },
      ],
    }
  }

  const host = mockHost({
    requests: {
      'bridge.getState': () => makeState('running', currentText),
      'bridge.refresh': () => makeState('running', currentText),
      'bridge.focusGemini': () => ({ ok: true }),
      'bridge.focusCaller': () => ({ ok: true, mode: 'workspace' }),
      'bridge.openResult': () => ({ ok: true, mode: 'editor' }),
      'bridge.copyPath': () => ({ ok: true, path: '/tmp/r.md' }),
      'bridge.pruneHistory': () => ({
        ok: true,
        result: { dryRun: false, prunedTasks: 0, prunedWebDirs: 0, prunedAppDirs: 0, prunedOrphanWebDirs: 0, keptTasks: 1 },
        state: makeState('running', currentText),
      }),
      'bridge.cancelTask': () => ({ ok: true, state: makeState('running', currentText) }),
      'bridge.setPermission': () => ({ ok: true, state: makeState('running', currentText) }),
      'bridge.runDoctor': () => makeState('running', currentText),
      'bridge.releaseSlot': () => ({ ok: true, state: makeState('running', currentText) }),
      'bridge.readResult': (input) => {
        requestedOffsets.push(input?.offset ?? 0)
        const bytes = new TextEncoder().encode(currentText).length
        return {
          ok: true,
          exists: true,
          content: currentText,
          totalChars: currentText.length,
          totalBytes: bytes,
          offset: 0,
          nextOffset: bytes,
          hasMore: false,
          path: base.tasks[0].resultPath,
        }
      },
    },
  })

  const view = await mount(panel, { host })
  await view.press({ text: '实时查看输出' })
  assert.deepEqual(requestedOffsets, [0])

  currentText = partial2
  await view.post('bridge.stateChanged', makeState('running', currentText))
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(requestedOffsets, [0, 0])
  const afterUpdate = JSON.stringify(view.tree())
  assert.ok(afterUpdate.includes('按窗口平滑'))
  assert.ok(afterUpdate.includes('Dict, List, Optional'))
  assert.ok(!afterUpdate.includes('\uFFFD'))

  // Move card from 进行中 to 最近完成 -> must remain open with completed content
  await view.post('bridge.stateChanged', makeState('done', currentText))
  await new Promise((r) => setTimeout(r, 20))
  const afterDone = JSON.stringify(view.tree())
  assert.ok(afterDone.includes('最近完成 (1)'))
  assert.ok(afterDone.includes('Dict, List, Optional'))
  assert.ok(afterDone.includes('收起结果'))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('willNextPageReplaceWindow matches button label before exceeding 200 KiB window', async () => {
  assert.equal(panel.willNextPageReplaceWindow(175_700, 220_932, 175_700), true)
  assert.equal(panel.willNextPageReplaceWindow(108_000, 220_932, 108_000), false)

  const chunk = 'A'.repeat(175_700)
  const totalBytes = 220_932
  const base = sampleState(false)
  const state: BridgeStateView = {
    ...base,
    tasks: [
      {
        ...base.tasks[0],
        id: 'win-label-1',
        title: '滑动窗口文案任务',
        status: 'done',
        finishedAt: 1_700_000_000_123,
        resultBytes: totalBytes,
      },
    ],
  }
  const host = mockHost({
    requests: {
      'bridge.getState': () => state,
      'bridge.refresh': () => state,
      'bridge.focusGemini': () => ({ ok: true }),
      'bridge.focusCaller': () => ({ ok: true, mode: 'workspace' }),
      'bridge.openResult': () => ({ ok: true, mode: 'editor' }),
      'bridge.copyPath': () => ({ ok: true, path: '/tmp/r.md' }),
      'bridge.pruneHistory': () => ({
        ok: true,
        result: { dryRun: false, prunedTasks: 0, prunedWebDirs: 0, prunedAppDirs: 0, prunedOrphanWebDirs: 0, keptTasks: 1 },
        state,
      }),
      'bridge.cancelTask': () => ({ ok: true, state }),
      'bridge.setPermission': () => ({ ok: true, state }),
      'bridge.runDoctor': () => state,
      'bridge.releaseSlot': () => ({ ok: true, state }),
      'bridge.readResult': () => ({
        ok: true,
        exists: true,
        content: chunk,
        totalChars: chunk.length,
        totalBytes,
        offset: 0,
        nextOffset: 175_700,
        hasMore: true,
        path: state.tasks[0].resultPath,
      }),
    },
  })

  const view = await mount(panel, { host })
  await view.toggle({ label: '滑动窗口文案任务' })
  await view.press({ text: '加载完整结果' })
  const treeJson = JSON.stringify(view.tree())
  assert.ok(treeJson.includes('加载下一段（释放前段'))
  assert.ok(!treeJson.includes('继续流式加载'))
  await view.unmount()
})

test('panel supports English i18n toggle, hides release on active slots, keeps single expanded result, and exports via chunks', async () => {
  const requestedLangs: string[] = []
  const exportCalls: Array<{ offset?: number; full?: boolean; currentTurnOnly?: boolean }> = []
  const savedFiles: Array<{ data?: string }> = []
  const base = sampleState(false)
  let currentState: BridgeStateView = {
    ...base,
    config: { ...base.config, language: 'en', defaultPermission: 'ask' },
    tasks: [
      { ...base.tasks[0], id: 'en-1', title: 'Task One', status: 'done', finishedAt: 1_700_000_000_100, resultBytes: 20 },
      { ...base.tasks[0], id: 'en-2', title: 'Task Two', status: 'done', finishedAt: 1_700_000_000_200, resultBytes: 20 },
    ],
    slots: [
      { ...base.slots[0], id: 'app-1', status: 'busy', currentTaskId: 'en-active' },
      { ...base.slots[1], id: 'web-1', status: 'error', currentTaskId: null, lastError: 'boom' },
    ],
  }

  const host = mockHost({
    requests: {
      'bridge.getState': () => currentState,
      'bridge.refresh': () => currentState,
      'bridge.focusGemini': () => ({ ok: true }),
      'bridge.focusCaller': () => ({ ok: true, mode: 'terminal' }),
      'bridge.openResult': () => ({ ok: true, mode: 'editor' }),
      'bridge.copyPath': () => ({ ok: true, path: '/tmp/r.md' }),
      'bridge.pruneHistory': () => ({
        ok: true,
        result: { dryRun: false, prunedTasks: 0, prunedWebDirs: 0, prunedAppDirs: 0, prunedOrphanWebDirs: 0, keptTasks: 2 },
        state: currentState,
      }),
      'bridge.cancelTask': () => ({ ok: true, state: currentState }),
      'bridge.setPermission': () => ({ ok: true, state: currentState }),
      'bridge.setLanguage': ({ language }) => {
        requestedLangs.push(language)
        currentState = { ...currentState, config: { ...currentState.config, language } }
        return { ok: true, state: currentState }
      },
      'bridge.runDoctor': () => currentState,
      'bridge.releaseSlot': () => ({ ok: true, state: currentState }),
      'bridge.readResult': (input) => {
        if (input?.currentTurnOnly) {
          exportCalls.push({ offset: input.offset, full: input.full, currentTurnOnly: input.currentTurnOnly })
          if ((input.offset ?? 0) === 0) {
            return {
              ok: true,
              exists: true,
              content: 'CHUNK-A-',
              totalChars: 8,
              totalBytes: 16,
              offset: 0,
              nextOffset: 8,
              hasMore: true,
              path: '/tmp/r.md',
            }
          }
          return {
            ok: true,
            exists: true,
            content: 'CHUNK-B',
            totalChars: 7,
            totalBytes: 16,
            offset: 8,
            nextOffset: 16,
            hasMore: false,
            path: '/tmp/r.md',
          }
        }
        return {
          ok: true,
          exists: true,
          content: `FULL-${input?.taskId}`,
          totalChars: 10,
          totalBytes: 10,
          offset: 0,
          nextOffset: 10,
          hasMore: false,
          path: '/tmp/r.md',
        }
      },
    },
    results: {
      'files.saveAs': (params: { data?: string }) => {
        savedFiles.push(params)
        return { saved: true }
      },
    },
  })

  const view = await mount(panel, { host })
  const initialJson = JSON.stringify(view.tree())
  assert.ok(initialJson.includes('Tasks'))
  assert.ok(initialJson.includes('Slots'))
  assert.ok(initialJson.includes('Environment'))
  assert.ok(initialJson.includes('中文'))
  assert.ok(!initialJson.includes('「') && !initialJson.includes('」') && !initialJson.includes('（') && !initialJson.includes('）'))

  // Approval banner & telemetry in EN must not leak full-width Chinese punctuation
  const enApprovalState: BridgeStateView = {
    ...currentState,
    tasks: [
      {
        ...currentState.tasks[0],
        status: 'needs_approval',
        approvalPrompt: 'Allow write_file?',
        approvalReason: 'Manual approval required',
      },
    ],
  }
  await view.post('bridge.stateChanged', enApprovalState)
  const enApprovalJson = JSON.stringify(view.tree())
  assert.ok(enApprovalJson.includes('Allow write_file?'))
  assert.ok(!enApprovalJson.includes('「') && !enApprovalJson.includes('」'))
  await view.select({ label: 'Gemini Bridge Views' }, 'safety')
  const enSafetyJson = JSON.stringify(view.tree())
  assert.ok(enSafetyJson.includes('90 MB (4 proc)'))
  assert.ok(!enSafetyJson.includes('（') && !enSafetyJson.includes('）'))
  await view.select({ label: 'Gemini Bridge Views' }, 'tasks')
  await view.post('bridge.stateChanged', currentState)

  // Expanding Task Two replaces Task One's expanded result (single expanded result cap)
  await view.toggle({ label: 'Task One' })
  await view.press({ text: 'Load Full Result' })
  assert.ok(JSON.stringify(view.tree()).includes('FULL-en-1'))

  await view.press({ text: 'Export Result' })
  assert.equal(exportCalls.length, 2)
  assert.equal(exportCalls[0].full, undefined)
  assert.equal(exportCalls[0].currentTurnOnly, true)
  assert.equal(savedFiles.length, 1)
  assert.equal(savedFiles[0].data, 'CHUNK-A-CHUNK-B')

  await view.toggle({ label: 'Task Two' })
  const loadButtons = view.findAll({ text: 'Load Full Result' })
  await view.press(loadButtons[loadButtons.length - 1])
  const afterSecond = JSON.stringify(view.tree())
  assert.ok(afterSecond.includes('FULL-en-2'))
  assert.ok(!afterSecond.includes('FULL-en-1'))

  // Slots tab: Release Slot shown for error slot, NOT for active busy slot with currentTaskId
  await view.select({ label: 'Gemini Bridge Views' }, 'slots')
  const releaseButtons = view.findAll({ text: 'Release Slot' })
  assert.equal(releaseButtons.length, 1)

  // Toggle EN -> zh updates panel immediately
  await view.press({ text: '中文' })
  assert.deepEqual(requestedLangs, ['zh'])
  assert.ok(JSON.stringify(view.tree()).includes('任务'))
  assert.ok(JSON.stringify(view.tree()).includes('EN'))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel offers to copy the install command only while the plugin command is missing', async () => {
  for (const [language, label] of [['zh', '复制安装命令'], ['en', 'Copy Install Command']] as const) {
    const stateWith = (status: 'ok' | 'warn' | 'fail'): BridgeStateView => {
      const base = sampleState(false)
      const item = { id: 'mcp_binary', label: 'entry', status, detail: 'detail', steps: [] }
      // Another failed check must not bring the button up.
      const other = { id: 'gemini_app', label: 'app', status: 'fail' as const, detail: 'detail', steps: [] }
      return {
        ...base,
        config: { ...base.config, language },
        doctor: { ...base.doctor!, items: [item, other] },
      }
    }
    let copies = 0
    let copyWorks = true
    const host = mockHost({
      requests: {
        'bridge.getState': () => stateWith('ok'),
        'bridge.refresh': () => stateWith('ok'),
        'bridge.copyInstallCommand': () => {
          copies += 1
          return { ok: copyWorks, command: 'npm install -g orca-gemini-bridge' }
        },
      },
    })
    const view = await mount(panel, { host })
    await view.select({ label: language === 'zh' ? 'Gemini Bridge 视图' : 'Gemini Bridge Views' }, 'safety')
    assert.equal(view.findAll({ text: label }).length, 0)
    await view.post('bridge.stateChanged', stateWith('warn'))
    assert.equal(view.findAll({ text: label }).length, 0)
    await view.post('bridge.stateChanged', stateWith('fail'))
    assert.equal(view.findAll({ text: label }).length, 1)

    await view.press({ text: label })
    assert.equal(copies, 1)
    assert.ok(JSON.stringify(view.tree()).includes('npm install -g orca-gemini-bridge'))
    copyWorks = false
    await view.press({ text: label })
    assert.ok(JSON.stringify(view.tree()).includes(language === 'zh' ? '复制失败' : 'Copy failed'))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    await view.unmount()
  }
})

test('worker copies exactly the install command and reports a clipboard that refuses it', async () => {
  await withStateSandbox(async (tmp) => {
    // Stand-ins first on PATH: the real tools would overwrite the clipboard of whoever runs the tests.
    const bin = path.join(tmp, 'bin')
    const clipboard = path.join(tmp, 'clipboard.txt')
    const clipboardTools = (script: string) => {
      for (const name of ['pbcopy', 'xclip', 'wl-copy']) writeFileSync(path.join(bin, name), script, { mode: 0o755 })
    }
    mkdirSync(bin)
    const previousPath = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${previousPath}`
    try {
      const worker = await mountWorker(workerMain, { host: mockHost({}) })
      const command = 'npm install -g orca-gemini-bridge'
      clipboardTools(`#!/bin/sh\nexec cat > '${clipboard}'\n`)
      assert.deepEqual(await worker.request('bridge.copyInstallCommand'), { ok: true, command })
      assert.equal(readFileSync(clipboard, 'utf8'), command)
      clipboardTools('#!/bin/sh\nexit 1\n')
      assert.deepEqual(await worker.request('bridge.copyInstallCommand'), { ok: false, command })
      assert.deepEqual(worker.refusals, [])
      await worker.deactivate()
    } finally {
      process.env.PATH = previousPath
    }
  })
})

test('worker start and restart keep what the command line set, and the settings page follows', async () => {
  const { saveConfig } = await import('../src/core/config.ts')
  await withStateSandbox(async (tmp) => {
    const shared = {
      defaultModel: 'auto',
      maxAppSlots: 5,
      maxWebSlots: 5,
      approvalTimeoutMin: 0,
      webEnabled: true,
      webAllowOverflow: true,
      egoServerName: '',
      systemNotifications: false,
    } as const
    const chosen = {
      language: 'en',
      defaultPermission: 'ask',
      modelMenuKeywords: 'fast=2.5 Flash',
      defaultThinkingLevel: 'high',
    } as const
    saveConfig({ ...shared, ...chosen }, tmp)
    const before = readFileSync(path.join(tmp, 'config.json'), 'utf8')

    let settings: Record<string, string | number | boolean> = {
      ...shared,
      language: 'zh',
      defaultPermission: 'full_access',
      modelMenuKeywords: '',
      defaultThinkingLevel: 'medium',
    }
    for (const writes of [4, 0]) {
      const host = mockHost({ settings })
      const worker = await mountWorker(workerMain, { host })
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(host.callsOf('settings.set').length, writes)
      assert.deepEqual(host.data().settings, { ...shared, ...chosen })
      assert.equal(readFileSync(path.join(tmp, 'config.json'), 'utf8'), before)
      const state = (await worker.request('bridge.getState')) as BridgeStateView
      assert.equal(state.config.language, 'en')
      assert.equal(state.config.defaultPermission, 'ask')
      assert.deepEqual(worker.refusals, [])
      await worker.deactivate()
      settings = host.data().settings as typeof settings
    }
  })
})

test('worker refresh preserves CLI config.json and setPermission surfaces settings.set errors', async () => {
  const { loadConfig, saveConfig } = await import('../src/core/config.ts')
  await withStateSandbox(async (tmp) => {
    const host = mockHost({
      settings: {
        language: 'zh',
        defaultPermission: 'ask',
        defaultModel: 'auto',
        defaultThinkingLevel: 'medium',
        modelMenuKeywords: '',
        maxAppSlots: 5,
        maxWebSlots: 5,
        approvalTimeoutMin: 0,
        webEnabled: true,
        webAllowOverflow: true,
        egoServerName: '',
        systemNotifications: false,
      },
    })
    const worker = await mountWorker(workerMain, { host })
    await new Promise((r) => setTimeout(r, 20))

    // Simulate CLI setting safe_auto after worker started -> bridge.refresh must NOT overwrite it back to ask
    saveConfig({ defaultPermission: 'safe_auto' }, tmp)
    const refreshed = (await worker.request('bridge.refresh')) as BridgeStateView
    assert.equal(refreshed.config.defaultPermission, 'safe_auto')
    assert.equal(loadConfig(tmp).defaultPermission, 'safe_auto')

    // Simulate settings.set failure -> bridge.setPermission returns ok: false and does NOT mutate config.json
    host.respond('settings.set', () => {
      throw new Error('host refused write')
    })
    const failRes = (await worker.request('bridge.setPermission', { permission: 'full_access' })) as {
      ok: boolean
      error?: string
    }
    assert.equal(failRes.ok, false)
    assert.ok(failRes.error && failRes.error.includes('host refused write'))
    assert.equal(loadConfig(tmp).defaultPermission, 'safe_auto')

    // English worker responses for focusCaller / openResult / copyPath must contain no CJK chars
    saveConfig({ language: 'en' }, tmp)
    const missingCaller = (await worker.request('bridge.focusCaller', { taskId: 'missing-id' })) as { ok: boolean; error?: string }
    const missingResult = (await worker.request('bridge.openResult', { taskId: 'missing-id' })) as { ok: boolean; error?: string }
    const missingCopy = (await worker.request('bridge.copyPath', { taskId: 'missing-id' })) as { ok: boolean; error?: string }
    assert.equal(missingCaller.ok, false)
    assert.equal(missingResult.ok, false)
    assert.equal(missingCopy.ok, false)
    assert.equal(/[\u4e00-\u9fff]/.test(missingCaller.error ?? ''), false)
    assert.equal(/[\u4e00-\u9fff]/.test(missingResult.error ?? ''), false)
    assert.equal(/[\u4e00-\u9fff]/.test(missingCopy.error ?? ''), false)
    await worker.deactivate()
  })
})
