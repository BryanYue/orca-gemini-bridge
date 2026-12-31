import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { readWorkspaceState, workspaceChanged } from '../src/core/workspace-state.ts'
import { commitAll, git, initRepo, withFakeGit, write } from './support/git-repo.ts'

async function inRepo(run: (repo: string, tmp: string) => Promise<void>): Promise<void> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-ws-'))
  try {
    const repo = path.join(tmp, 'repo')
    initRepo(repo)
    await run(repo, tmp)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** What would be reported for a task during which `change` happened. */
async function changedBy(dir: string, change: () => void): Promise<boolean | null> {
  const before = await readWorkspaceState(dir)
  change()
  return workspaceChanged(before?.hash, await readWorkspaceState(dir))
}

test('reading the state leaves .git/index byte for byte as it was', async () => {
  await inRepo(async (repo) => {
    const index = () => readFileSync(path.join(repo, '.git', 'index'))
    // Stat information that no longer matches is what makes git want to rewrite the index.
    utimesSync(path.join(repo, 'a.txt'), new Date(2001, 0, 1), new Date(2001, 0, 1))
    const before = index()
    assert.notEqual(await readWorkspaceState(repo), null)
    assert.deepEqual(index(), before)
    // The same repository under a plain `git status`, so that the check above means something.
    git(repo, 'status', '--porcelain')
    assert.notDeepEqual(index(), before)
  })
})

// With `core.fsmonitor` set, `git status` runs that program, or starts a daemon that stays.
for (const where of ['the repository', 'a submodule'] as const) {
  test(`a program that core.fsmonitor names in ${where} is not run`, async () => {
    await inRepo(async (repo, tmp) => {
      const configured = where === 'the repository' ? repo : path.join(repo, 'module')
      if (configured !== repo) {
        initRepo(path.join(tmp, 'origin'))
        git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', path.join(tmp, 'origin'), 'module')
        commitAll(repo)
      }
      const marker = path.join(tmp, 'ran')
      const hook = path.join(tmp, 'fsmonitor.sh')
      writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
      git(configured, 'config', 'core.fsmonitor', hook)
      assert.notEqual(await readWorkspaceState(repo), null)
      assert.equal(existsSync(marker), false)
      // A plain `git status` does run it, so the check above means something.
      git(repo, 'status', '--porcelain')
      assert.equal(existsSync(marker), true)
    })
  })
}

test('a git that does not answer in time gives no state, without waiting for it', async () => {
  await inRepo(async (repo) => {
    await withFakeGit('exec sleep 30', async () => {
      const from = Date.now()
      assert.equal(await readWorkspaceState(repo, 300), null)
      assert.ok(Date.now() - from < 5_000, `took ${Date.now() - from} ms`)
    })
  })
})

test('a failing git gives no state', async () => {
  await inRepo(async (repo) => {
    await withFakeGit('echo "fatal: broken" >&2; exit 128', async () => {
      assert.equal(await readWorkspaceState(repo), null)
    })
  })
})

test('a directory that is not in a working tree has no state', async () => {
  await inRepo(async (repo, tmp) => {
    assert.equal(await readWorkspaceState(tmp), null)
    assert.equal(await readWorkspaceState(path.join(repo, '.git')), null)
    assert.equal(await readWorkspaceState(path.join(tmp, 'gone')), null)
  })
})

// What a Git hook leaves in the environment, each with a change that the other repository would hide.
const emptyCommit = (repo: string) => void git(repo, 'commit', '-q', '--allow-empty', '-m', 'x')
const INHERITED: [string[], (repo: string) => void][] = [
  [['GIT_DIR'], emptyCommit],
  [['GIT_DIR', 'GIT_WORK_TREE'], emptyCommit],
  [['GIT_WORK_TREE'], emptyCommit],
  [['GIT_INDEX_FILE'], (repo) => void git(repo, 'rm', '-q', '--cached', 'a.txt')],
]

for (const [names, change] of INHERITED) {
  test(`${names.join(' and ')} from the surroundings do not move the question elsewhere`, async () => {
    await inRepo(async (repo, tmp) => {
      const other = path.join(tmp, 'other')
      initRepo(other)
      const values: Record<string, string> = {
        GIT_DIR: path.join(other, '.git'),
        GIT_WORK_TREE: other,
        GIT_INDEX_FILE: path.join(other, '.git', 'index'),
      }
      const read = async () => {
        for (const name of names) process.env[name] = values[name]
        try {
          return await readWorkspaceState(repo)
        } finally {
          for (const name of names) delete process.env[name]
        }
      }
      const before = await read()
      change(repo)
      assert.equal(workspaceChanged(before?.hash, await read()), true)
    })
  })
}

test("the bridge's own files do not count, at the root or in a subdirectory", async () => {
  await inRepo(async (repo) => {
    assert.equal(
      await changedBy(repo, () => {
        write(repo, '.gemini-bridge/t/brief.md', 'x')
        write(repo, 'sub/.gemini-bridge/t/result.md', 'x')
      }),
      false,
    )
  })
})

test('a repository without a commit is compared as well', async () => {
  await inRepo(async (_repo, tmp) => {
    const empty = path.join(tmp, 'empty')
    git(tmp, 'init', '-q', empty)
    assert.equal(await changedBy(empty, () => {}), false)
    assert.equal(await changedBy(empty, () => write(empty, 'first.txt', 'x')), true)
    assert.equal(await changedBy(empty, () => commitAll(empty)), true)
  })
})

test('a renamed file that is edited again is noticed', async () => {
  await inRepo(async (repo) => {
    renameSync(path.join(repo, 'a.txt'), path.join(repo, 'renamed.txt'))
    git(repo, 'add', '-A')
    assert.equal(await changedBy(repo, () => {}), false)
    assert.equal(await changedBy(repo, () => write(repo, 'renamed.txt', 'one\nmore\n')), true)
  })
})

// A name that does not find its file would look the same before and after, whatever happened to it.
test('a file is found under names outside ASCII, in a directory outside ASCII', async () => {
  await inRepo(async (_repo, tmp) => {
    const repo = path.join(tmp, '项目 目录')
    initRepo(repo)
    write(repo, '笔记 é.md', 'x')
    assert.equal(await changedBy(repo, () => write(repo, '笔记 é.md', 'edited again')), true)
  })
})

test('a listed directory that cannot be looked into is not reported as unchanged', async () => {
  await inRepo(async (repo) => {
    initRepo(path.join(repo, 'nested'))
    assert.equal(await changedBy(repo, () => write(repo, 'nested/a.txt', 'edited\n')), null)
    assert.equal(await changedBy(repo, () => write(repo, 'new.txt', 'x')), true)
  })
})

test('nothing to compare with is unknown, not unchanged', async () => {
  await inRepo(async (repo) => {
    const state = await readWorkspaceState(repo)
    assert.equal(workspaceChanged(undefined, state), null)
    assert.equal(workspaceChanged(state!.hash, null), null)
  })
})
