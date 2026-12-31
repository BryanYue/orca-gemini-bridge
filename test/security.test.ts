import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DEFAULT_WAIT_SECONDS, SERVER_INFO } from '../src/cli/mcp-server.ts'
import { DEFAULT_CONFIG, loadConfig, resolveEffectivePermission, saveConfig } from '../src/core/config.ts'
import { checkHostProfilesSync } from '../src/core/doctor.ts'
import { checkResultDone, prepareAppTaskFiles, readResultPreview } from '../src/core/handoff.ts'
import { pruneHistory, saveTask } from '../src/core/store.ts'
import { evaluateConfirmationPolicy } from '../src/core/orchestrator.ts'
import { checkDirectoryAllowed } from '../src/core/security.ts'
import type { TaskRecord } from '../src/core/types.ts'

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gb-sec-'))
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('validates directories, symlinks, files, missing paths, and option-like paths', () => {
  withTempDir((tmp) => {
    const realDir = path.join(tmp, 'Project')
    const linkDir = path.join(tmp, 'link-proj')
    const filePath = path.join(tmp, 'file.txt')
    mkdirSync(realDir, { recursive: true })
    symlinkSync(realDir, linkDir)
    writeFileSync(filePath, 'hi', 'utf8')

    const okRes = checkDirectoryAllowed(realDir)
    assert.equal(okRes.allowed, true)
    assert.equal(okRes.code, 'ok')
    assert.equal(okRes.canonicalDir, realpathSync.native(realDir))

    const symRes = checkDirectoryAllowed(linkDir)
    assert.equal(symRes.allowed, true)
    assert.equal(symRes.canonicalDir, realpathSync.native(realDir))

    assert.equal(checkDirectoryAllowed(path.join(tmp, 'missing')).code, 'dir_not_found')
    assert.equal(checkDirectoryAllowed(filePath).code, 'invalid_dir')
    assert.equal(checkDirectoryAllowed('relative/path').code, 'invalid_dir')
    assert.equal(checkDirectoryAllowed('--force').code, 'invalid_dir')
    assert.equal(checkDirectoryAllowed('').code, 'invalid_dir')

    const botsRoot = path.join(tmp, 'bots')
    const botDir = path.join(botsRoot, 'sample-bot')
    const botLink = path.join(tmp, 'bot-link')
    mkdirSync(botDir, { recursive: true })
    symlinkSync(botDir, botLink)
    assert.equal(checkDirectoryAllowed(botsRoot, { blockedRoots: [botsRoot] }).code, 'blocked_dir')
    assert.equal(checkDirectoryAllowed(botDir, { blockedRoots: [botsRoot] }).code, 'blocked_dir')
    assert.equal(checkDirectoryAllowed(botLink, { blockedRoots: [botsRoot] }).code, 'blocked_dir')
    assert.equal(checkDirectoryAllowed(realDir, { blockedRoots: [botsRoot] }).allowed, true)
  })
})

test('resolveEffectivePermission allows downgrade only and never elevates', () => {
  assert.deepEqual(resolveEffectivePermission('safe_auto', 'ask').effective, 'ask')
  assert.equal(resolveEffectivePermission('safe_auto', 'ask').clamped, true)

  const blockedUp = resolveEffectivePermission('safe_auto', 'full_access')
  assert.equal(blockedUp.effective, 'safe_auto')
  assert.equal(blockedUp.clamped, true)
  assert.match(blockedUp.reason ?? '', /拦截提权/)

  const blockedFromAsk = resolveEffectivePermission('ask', 'safe_auto')
  assert.equal(blockedFromAsk.effective, 'ask')
  assert.equal(blockedFromAsk.clamped, true)

  assert.equal(resolveEffectivePermission('full_access', 'full_access').effective, 'full_access')
  assert.equal(resolveEffectivePermission('full_access', 'safe_auto').effective, 'safe_auto')
})

test('evaluateConfirmationPolicy enforces ask / safe_auto / full_access strictly', () => {
  assert.equal(evaluateConfirmationPolicy('ask', 'backup_continue', 'backup_continue').allow, false)
  assert.equal(evaluateConfirmationPolicy('ask', 'tool_confirmation', 'read_file').allow, false)

  assert.equal(evaluateConfirmationPolicy('safe_auto', 'backup_continue', 'backup_continue').allow, true)
  assert.equal(evaluateConfirmationPolicy('safe_auto', 'tool_confirmation', 'read_file').allow, true)
  assert.equal(evaluateConfirmationPolicy('safe_auto', 'tool_confirmation', 'write_file').allow, true)
  assert.equal(evaluateConfirmationPolicy('safe_auto', 'tool_confirmation', 'run_command').allow, false)
  assert.equal(evaluateConfirmationPolicy('safe_auto', 'tool_confirmation', 'bash').allow, false)
  assert.equal(evaluateConfirmationPolicy('safe_auto', 'tool_confirmation', 'custom_unknown_tool').allow, false)
  assert.equal(evaluateConfirmationPolicy('safe_auto', 'tool_confirmation', null).allow, false)

  assert.equal(evaluateConfirmationPolicy('full_access', 'tool_confirmation', 'run_command').allow, true)

  assert.equal(evaluateConfirmationPolicy('ask', 'folder_access', 'demo-repo', 'demo-repo').allow, false)
  assert.equal(evaluateConfirmationPolicy('safe_auto', 'folder_access', 'demo-repo', 'demo-repo').allow, true)
  assert.equal(evaluateConfirmationPolicy('safe_auto', 'folder_access', 'other', 'demo-repo').allow, false)
  assert.equal(
    evaluateConfirmationPolicy('safe_auto', 'folder_access', 'workspaces', ['task-101', 'workspaces']).allow,
    true,
  )
  assert.equal(
    evaluateConfirmationPolicy('safe_auto', 'folder_access', 'task-101', ['task-101', 'workspaces']).allow,
    true,
  )
  assert.equal(
    evaluateConfirmationPolicy('safe_auto', 'folder_access', 'Downloads', ['task-101', 'workspaces']).allow,
    false,
  )
  assert.equal(
    evaluateConfirmationPolicy('safe_auto', 'folder_access', 'other', ['task-101', 'workspaces']).allow,
    false,
  )
  assert.equal(evaluateConfirmationPolicy('full_access', 'folder_access', 'other', 'demo-repo').allow, true)
})

test('cli status --all --json flushes large stdout (>80 KiB) without pipe truncation', () => {
  withTempDir((tmp) => {
    const tasksDir = path.join(tmp, 'tasks')
    mkdirSync(tasksDir, { recursive: true })
    const preview = 'A'.repeat(4500)
    const now = Date.now()
    for (let i = 0; i < 20; i += 1) {
      const id = `pipe-test-${String(i).padStart(2, '0')}`
      const task: TaskRecord = {
        id,
        title: `Pipe Test ${i}`,
        target: 'web',
        mode: 'web_task',
        webMode: 'task',
        status: 'done',
        projectDir: null,
        mountDir: null,
        slotId: 'web-1',
        convId: null,
        convTitle: null,
        taskSpaceName: null,
        briefPath: path.join(tmp, `${id}-brief.md`),
        resultPath: path.join(tmp, `${id}-result.md`),
        model: 'fast',
        thinkingLevel: 'medium',
        workType: 'extract',
        permissionRequested: null,
        permissionEffective: 'full_access',
        permissionClamped: false,
        createdAt: now + i,
        updatedAt: now + i,
        startedAt: now + i,
        finishedAt: now + i,
        approvalRequiredAt: null,
        approvalPrompt: null,
        approvalReason: null,
        error: null,
        reason: null,
        maybeSent: true,
        workerPid: null,
        followups: [],
        resultPreview: preview,
        overflowedFromApp: false,
        routedReason: 'test',
      }
      writeFileSync(path.join(tasksDir, `${id}.json`), JSON.stringify(task), 'utf8')
    }

    const binPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/gemini-bridge')
    const res = spawnSync(process.execPath, [binPath, 'status', '--all', '--json'], {
      env: { ...process.env, GEMINI_BRIDGE_STATE_DIR: tmp },
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 15000,
    })

    assert.equal(res.status, 0, `stderr=${res.stderr}`)
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') > 80 * 1024, `stdout too small: ${res.stdout.length}`)
    const parsed = JSON.parse(res.stdout) as { tasks: TaskRecord[]; slots: unknown[] }
    assert.equal(parsed.tasks.length, 20)
    assert.ok(Array.isArray(parsed.slots))
  })
})

test('defaults defaultPermission to ask and marks manifest as unofficial v0.3.0', () => {
  assert.equal(DEFAULT_CONFIG.defaultPermission, 'ask')
  withTempDir((tmp) => {
    assert.equal(loadConfig(tmp).defaultPermission, 'ask')
  })
  const manifestPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../orca-plugin.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    name: string
    version: string
    description: string
    contributes: { settings: Array<{ key: string; default: unknown }> }
  }
  assert.equal(manifest.version, '0.3.0')
  assert.match(manifest.name, /unofficial/i)
  assert.match(manifest.description, /非官方|unofficial/i)
  const permSetting = manifest.contributes.settings.find((s) => s.key === 'defaultPermission')
  assert.equal(permSetting?.default, 'ask')
})

test('doctor and setup-hosts ignore Orca internal claude-profiles and codex-accounts', () => {
  withTempDir((tmp) => {
    const standaloneClaude = path.join(tmp, '.claude.json')
    const standaloneCodex = path.join(tmp, '.codex', 'config.toml')
    mkdirSync(path.dirname(standaloneCodex), { recursive: true })
    writeFileSync(standaloneClaude, '{}', { mode: 0o600 })
    writeFileSync(standaloneCodex, 'model = "o3"\n', { mode: 0o640 })

    const orcaRoots = [
      path.join(tmp, 'Library', 'Application Support', 'orca'),
      path.join(tmp, '.config', 'orca'),
      path.join(tmp, 'AppData', 'Roaming', 'orca'),
    ]
    const sentinels: Array<{ file: string; content: string }> = []
    for (const root of orcaRoots) {
      const claudeInternal = path.join(root, 'claude-profiles', 'p1', 'home', '.claude.json')
      const codexInternal = path.join(root, 'codex-accounts', 'a1', 'home', 'config.toml')
      mkdirSync(path.dirname(claudeInternal), { recursive: true })
      mkdirSync(path.dirname(codexInternal), { recursive: true })
      const claudeSentinel = '{"sentinel":"orca-claude-internal"}\n'
      const codexSentinel = '# sentinel orca-codex-internal\n'
      writeFileSync(claudeInternal, claudeSentinel, 'utf8')
      writeFileSync(codexInternal, codexSentinel, 'utf8')
      sentinels.push({ file: claudeInternal, content: claudeSentinel })
      sentinels.push({ file: codexInternal, content: codexSentinel })
    }

    const setupScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/setup-hosts.mjs')
    const res = spawnSync(process.execPath, [setupScript, '--agent', 'all'], {
      env: {
        ...process.env,
        HOME: tmp,
        XDG_CONFIG_HOME: path.join(tmp, '.config'),
        APPDATA: path.join(tmp, 'AppData', 'Roaming'),
        // What an Orca terminal sets: its own profiles, not the standalone tools.
        CLAUDE_CONFIG_DIR: path.dirname(sentinels[0].file),
        CODEX_HOME: path.dirname(sentinels[1].file),
      },
      encoding: 'utf8',
      timeout: 15000,
    })
    assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`)

    const claudeParsed = JSON.parse(readFileSync(standaloneClaude, 'utf8')) as {
      mcpServers?: Record<string, unknown>
    }
    assert.ok(claudeParsed.mcpServers && 'gemini-bridge' in claudeParsed.mcpServers)
    assert.match(readFileSync(standaloneCodex, 'utf8'), /^\[mcp_servers\.gemini-bridge\]/m)

    for (const { file, content } of sentinels) {
      assert.equal(readFileSync(file, 'utf8'), content)
      assert.deepEqual(readdirSync(path.dirname(file)), [path.basename(file)])
    }

    const check = checkHostProfilesSync(tmp)
    assert.equal(check.status, 'ok')
    assert.match(check.detail, /Claude 1\/1 · Codex 1\/1/)

    if (process.platform !== 'win32') {
      assert.equal(statSync(standaloneClaude).mode & 0o777, 0o600)
      assert.equal(statSync(standaloneCodex).mode & 0o777, 0o640)
    }
  })
})

test('manifest schema, capabilities, language default, MCP metadata, symlink guards, and UTF-8 preview/done helpers', () => {
  const manifestPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../orca-plugin.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    $schema: string
    capabilities: Array<{ kind: string }>
    contributes: { settings: Array<{ key: string; default: unknown }> }
  }
  assert.equal(
    manifest.$schema,
    'https://raw.githubusercontent.com/stablyai/orca/main/docs/schemas/plugins/orca-plugin.v2.schema.json',
  )
  assert.equal(manifest.capabilities.some((c) => c.kind === 'storage:own'), false)
  assert.equal(manifest.contributes.settings.find((s) => s.key === 'language')?.default, 'zh')
  assert.equal(SERVER_INFO.version, '0.3.0')
  assert.equal(DEFAULT_WAIT_SECONDS, 45)

  withTempDir((tmp) => {
    const project = path.join(tmp, 'proj')
    const outside = path.join(tmp, 'outside')
    const stateDir = path.join(tmp, 'state')
    mkdirSync(project, { recursive: true })
    mkdirSync(outside, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(path.join(outside, 'keep.txt'), 'safe', 'utf8')
    symlinkSync(outside, path.join(project, '.gemini-bridge'))

    assert.throws(() => prepareAppTaskFiles(project, 't-sym', 'hello'), /软链接/)

    const oldTime = Date.now() - 30 * 86_400_000
    saveConfig({ language: 'zh' }, stateDir)
    saveTask(
      {
        id: 't-sym-prune',
        title: 'sym',
        target: 'app',
        mode: 'workspace',
        webMode: null,
        status: 'done',
        projectDir: project,
        mountDir: project,
        slotId: 'app-1',
        convId: null,
        convTitle: null,
        taskSpaceName: null,
        briefPath: path.join(project, '.gemini-bridge', 't-sym-prune', 'brief.md'),
        resultPath: path.join(project, '.gemini-bridge', 't-sym-prune', 'result.md'),
        model: 'fast',
        thinkingLevel: 'medium',
        workType: 'extract',
        permissionRequested: null,
        permissionEffective: 'ask',
        permissionClamped: false,
        createdAt: oldTime,
        updatedAt: oldTime,
        startedAt: oldTime,
        finishedAt: oldTime,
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
      stateDir,
    )
    const fakeSub = path.join(outside, 't-sym-prune')
    mkdirSync(fakeSub, { recursive: true })
    pruneHistory({ stateDir, maxAgeDays: 1, maxTerminalTasks: 0, dryRun: false })
    assert.equal(existsSync(fakeSub), true)
    assert.equal(existsSync(path.join(outside, 'keep.txt')), true)

    const bigFile = path.join(tmp, 'big-utf8.md')
    const body = '中文测试内容🚀段落\n'.repeat(1200) + 'DONE\n'
    writeFileSync(bigFile, body, 'utf8')
    assert.equal(checkResultDone(bigFile).done, true)
    const preview = readResultPreview(bigFile, 4000)
    assert.equal(preview.includes('\uFFFD'), false)
    assert.ok(preview.includes('内容已截断'))
  })

  const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json')
  const lockPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package-lock.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { engines: { node: string } }
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
    packages: { '': { engines: { node: string } } }
  }
  assert.equal(pkg.engines.node, '>=20.10.0')
  assert.equal(lock.packages[''].engines.node, '>=20.10.0')

  const enPolicy = evaluateConfirmationPolicy('ask', 'tool_confirmation', 'write_file', null, 'en')
  assert.equal(enPolicy.allow, false)
  assert.doesNotMatch(enPolicy.reason, /[\u4e00-\u9fff]/)
})
