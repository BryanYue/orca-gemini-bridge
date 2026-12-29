import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { captureCallerContext } from '../src/core/caller.ts'
import { collectResourceTelemetry, parsePsRssOutput } from '../src/core/telemetry.ts'

test('parsePsRssOutput aggregates Gemini.app, ego-browser, MCP servers, and pollers accurately', () => {
  const sample = [
    '  101  20480 /Applications/Gemini.app/Contents/MacOS/Gemini',
    '  102  10240 /Applications/Gemini.app/Contents/Frameworks/Helper',
    '  201 102400 /Applications/ego lite.app/Contents/MacOS/ego lite',
    '  202  51200 /usr/local/bin/ego-browser nodejs',
    '  301  40960 node /Users/dev/.local/bin/gemini-bridge-mcp',
    '  302  20480 node /opt/app/dist/cli/mcp-server.js',
    '  401  12288 node /Users/dev/.local/bin/gemini-bridge _poll --task-id t1',
    '  999 999999 /usr/bin/unrelated',
  ].join('\n')

  const parsed = parsePsRssOutput(sample)
  assert.equal(parsed.geminiAppProcs, 2)
  assert.equal(parsed.geminiAppMb, 30)
  assert.equal(parsed.egoBrowserProcs, 2)
  assert.equal(parsed.egoBrowserMb, 150)
  assert.equal(parsed.mcpServerCount, 2)
  assert.equal(parsed.mcpServersMb, 60)
  assert.equal(parsed.pollerCount, 1)
  assert.equal(parsed.pollersMb, 12)
  assert.equal(parsed.totalRssMb, 252)
})

test('collectResourceTelemetry sums state dir and project handoff storage without scanning processes when skipped', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-tel-'))
  try {
    const stateDir = path.join(tmp, 'state')
    const projDir = path.join(tmp, 'repo')
    mkdirSync(path.join(stateDir, 'tasks'), { recursive: true })
    mkdirSync(path.join(stateDir, 'task-files', 't1'), { recursive: true })
    mkdirSync(path.join(projDir, '.gemini-bridge', 't2'), { recursive: true })
    writeFileSync(path.join(stateDir, 'tasks', 't1.json'), 'a'.repeat(100))
    writeFileSync(path.join(stateDir, 'task-files', 't1', 'result.md'), 'b'.repeat(250))
    writeFileSync(path.join(stateDir, 'events.jsonl'), 'c'.repeat(50))
    writeFileSync(path.join(projDir, '.gemini-bridge', 't2', 'result.md'), 'd'.repeat(400))

    const snap = collectResourceTelemetry({
      stateDir,
      skipProcessScan: true,
      tasks: [
        {
          id: 't2',
          title: 't2',
          target: 'app',
          mode: 'workspace',
          webMode: null,
          status: 'done',
          projectDir: projDir,
          mountDir: projDir,
          slotId: 'app-1',
          convId: null,
          convTitle: null,
          taskSpaceName: null,
          briefPath: path.join(projDir, '.gemini-bridge', 't2', 'brief.md'),
          resultPath: path.join(projDir, '.gemini-bridge', 't2', 'result.md'),
          model: 'fast',
          thinkingLevel: 'medium',
          workType: 'extract',
          permissionRequested: null,
          permissionEffective: 'safe_auto',
          permissionClamped: false,
          createdAt: 1,
          updatedAt: 1,
          startedAt: 1,
          finishedAt: 1,
          approvalRequiredAt: null,
          approvalPrompt: null,
          approvalReason: null,
          error: null,
          reason: null,
          maybeSent: false,
          workerPid: null,
          followups: [],
          resultPreview: '',
          overflowedFromApp: false,
          routedReason: 'test',
        },
      ],
    })

    assert.equal(snap.memory.available, false)
    assert.equal(snap.storage.tasksCount, 1)
    assert.equal(snap.storage.tasksBytes, 100)
    assert.equal(snap.storage.taskFilesDirs, 1)
    assert.equal(snap.storage.taskFilesBytes, 250)
    assert.equal(snap.storage.eventsBytes, 50)
    assert.equal(snap.storage.projectHandoffDirs, 1)
    assert.equal(snap.storage.projectHandoffBytes, 400)
    assert.equal(snap.storage.totalBytes, 800)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('captureCallerContext extracts Orca env vars and merges lookup session metadata', () => {
  const caller = captureCallerContext({
    env: {
      ORCA_AGENT_SESSION_ID: 'sess-123',
      ORCA_ACP_DIRECT_MCP_AGENT: 'antigravity',
      ORCA_PANE_KEY: 'pane-abc',
    },
    cwd: '/Users/dev/demo',
    lookupSession: (id) => {
      assert.equal(id, 'sess-123')
      return {
        title: 'Demo Review Session',
        workspaceId: 'ws-99',
        repo: 'demo-repo',
        terminalId: 'term-42',
      }
    },
  })
  assert.deepEqual(caller, {
    agent: 'antigravity',
    sessionId: 'sess-123',
    terminalId: 'term-42',
    paneKey: 'pane-abc',
    workspaceId: 'ws-99',
    title: 'Demo Review Session',
    repo: 'demo-repo',
    cwd: '/Users/dev/demo',
  })

  const cliOnly = captureCallerContext({
    env: { CODEX_HOME: '/Users/dev/.codex', GEMINI_BRIDGE_SKIP_CALLER_LOOKUP: '1' },
    cwd: '/tmp/proj',
  })
  assert.equal(cliOnly.agent, 'cli')
  assert.equal(cliOnly.sessionId, null)

  const codexLive = captureCallerContext({
    env: { CODEX_THREAD_ID: 'thread-1', GEMINI_BRIDGE_SKIP_CALLER_LOOKUP: '1' },
    cwd: '/tmp/proj',
  })
  assert.equal(codexLive.agent, 'codex')
  assert.equal(codexLive.sessionId, null)
})
