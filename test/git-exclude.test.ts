import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { ensureGitExclude } from '../src/core/git-exclude.ts'
import { prepareAppTaskFiles } from '../src/core/handoff.ts'

test('updates git common info/exclude idempotently for repo and worktree without dirtying git status', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-git-'))
  const repoDir = path.join(tmp, 'main-repo')
  const wtDir = path.join(tmp, 'feature-wt')
  try {
    execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'])
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test User'])
    writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8')
    execFileSync('git', ['-C', repoDir, 'add', 'README.md'])
    execFileSync('git', ['-C', repoDir, '-c', 'commit.gpgsign=false', 'commit', '-m', 'chore:init test repo'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/acme-corp/private.git'])

    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'feat', wtDir], { stdio: 'ignore' })

    // Verify exclude works from worktree and is idempotent
    const first = ensureGitExclude(wtDir, '.gemini-bridge/')
    assert.equal(first.updated, true)
    assert.equal(first.reason, 'added')
    assert.ok(first.excludePath?.includes(path.join('main-repo', '.git', 'info', 'exclude')))

    const second = ensureGitExclude(wtDir, '.gemini-bridge/')
    assert.equal(second.updated, false)
    assert.equal(second.reason, 'already_present')

    const content = readFileSync(first.excludePath!, 'utf8')
    const count = content.split(/\r?\n/).filter((l) => l.trim() === '.gemini-bridge/').length
    assert.equal(count, 1)

    // Verify writing task brief inside worktree keeps git status clean
    prepareAppTaskFiles(wtDir, '20261229-010101-abcdef', '# Test Task\n\nCheck status')
    const statusOut = execFileSync('git', ['-C', wtDir, 'status', '--short'], { encoding: 'utf8' }).trim()
    assert.equal(statusOut, '')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
