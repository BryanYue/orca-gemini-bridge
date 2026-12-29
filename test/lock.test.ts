import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { atomicWriteOwner, withLock, type LockOwner } from '../src/core/lock.ts'
import { getLocksDir } from '../src/core/paths.ts'

test('atomicWriteOwner writes valid owner.json with token and clean permissions', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-lock-'))
  try {
    const ownerPath = path.join(tmp, 'owner.json')
    const owner: LockOwner = {
      pid: process.pid,
      token: 'tok-123',
      label: 'unit',
      createdAt: Date.now(),
      expiresAt: Date.now() + 5000,
    }
    atomicWriteOwner(ownerPath, owner)
    const loaded = JSON.parse(readFileSync(ownerPath, 'utf8')) as LockOwner
    assert.deepEqual(loaded, owner)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('reclaims expired lock via reclaim guard without breaking new lock holders', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-lock-reclaim-'))
  try {
    const locksDir = getLocksDir(tmp)
    const lockDir = path.join(locksDir, 'slots.lock')
    mkdirSync(lockDir, { recursive: true })
    atomicWriteOwner(path.join(lockDir, 'owner.json'), {
      pid: 999999,
      token: 'dead-token',
      label: 'dead',
      createdAt: 1,
      expiresAt: Date.now() - 10_000,
    })

    const results = await Promise.all([
      withLock('slots', async () => {
        await new Promise((r) => setTimeout(r, 40))
        return 'first'
      }, { stateDir: tmp, timeoutMs: 3000, pollMs: 15 }),
      withLock('slots', async () => {
        await new Promise((r) => setTimeout(r, 20))
        return 'second'
      }, { stateDir: tmp, timeoutMs: 3000, pollMs: 15 }),
    ])
    assert.deepEqual(results.sort(), ['first', 'second'])
    assert.equal(existsSync(lockDir), false)
    assert.equal(existsSync(`${lockDir}.reclaim`), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('skips reclaim while reclaim guard is held by a live process', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-lock-guard-'))
  try {
    const locksDir = getLocksDir(tmp)
    const lockDir = path.join(locksDir, 'guard.lock')
    const reclaimDir = `${lockDir}.reclaim`
    mkdirSync(lockDir, { recursive: true })
    mkdirSync(reclaimDir, { recursive: true })
    atomicWriteOwner(path.join(lockDir, 'owner.json'), {
      pid: 999999,
      token: 'old',
      label: 'old',
      createdAt: 1,
      expiresAt: Date.now() - 5000,
    })
    writeFileSync(
      path.join(reclaimDir, 'owner.json'),
      JSON.stringify({
        pid: process.pid,
        token: 'active-reclaimer',
        label: 'reclaim',
        createdAt: Date.now(),
        expiresAt: Date.now() + 10_000,
      }),
      'utf8',
    )

    await assert.rejects(
      () =>
        withLock('guard', async () => 'nope', {
          stateDir: tmp,
          timeoutMs: 150,
          pollMs: 25,
        }),
      /获取锁超时/,
    )
    assert.equal(existsSync(lockDir), true)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('reclaims orphaned empty lock directory after grace period', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gb-lock-orphan-'))
  try {
    const locksDir = getLocksDir(tmp)
    const lockDir = path.join(locksDir, 'orphan.lock')
    mkdirSync(lockDir, { recursive: true })
    const oldTime = new Date(Date.now() - 30_000)
    utimesSync(lockDir, oldTime, oldTime)

    const out = await withLock('orphan', async () => 'recovered', {
      stateDir: tmp,
      timeoutMs: 1000,
      pollMs: 15,
    })
    assert.equal(out, 'recovered')
    assert.equal(existsSync(lockDir), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
