import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Git as the tests set repositories up, whatever the machine has configured. */
export function git(dir: string, ...args: string[]): string {
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false']
  return execFileSync('git', ['-C', dir, ...identity, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
}

export function write(root: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  writeFileSync(path.join(root, file), text)
}

export function commitAll(dir: string, message = 'change'): void {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', message)
}

/** A repository with `a.txt` and `sub/b.txt` committed. */
export function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'a.txt', 'one\n')
  write(dir, 'sub/b.txt', 'two\n')
  commitAll(dir, 'init')
}

/** Runs with a `git` in front of the real one that does what `script` says. */
export async function withFakeGit<T>(script: string, run: () => Promise<T>): Promise<T> {
  const bin = mkdtempSync(path.join(os.tmpdir(), 'gb-fake-git-'))
  writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n${script}\n`)
  chmodSync(path.join(bin, 'git'), 0o755)
  const before = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${before}`
  try {
    return await run()
  } finally {
    process.env.PATH = before
    rmSync(bin, { recursive: true, force: true })
  }
}
