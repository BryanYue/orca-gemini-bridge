import crypto from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { loadConfig } from './config.ts'
import { ensureStateDirs, getLocksDir, sanitizeId } from './paths.ts'
import { reasonText } from './reasons.ts'

export interface LockOwner {
  pid: number
  token: string
  label: string
  createdAt: number
  expiresAt: number
}

const RECLAIM_LOCK_LEASE_MS = 10_000
const ORPHAN_LOCK_GRACE_MS = 10_000

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

export function atomicWriteOwner(ownerPath: string, owner: LockOwner): void {
  const dir = path.dirname(ownerPath)
  const tmpPath = path.join(
    dir,
    `.owner.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`,
  )
  try {
    writeFileSync(tmpPath, `${JSON.stringify(owner)}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(tmpPath, 0o600)
    } catch {
      // ignore chmod errors on restricted filesystems
    }
    renameSync(tmpPath, ownerPath)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

function readOwner(lockDir: string): LockOwner | null {
  const ownerPath = path.join(lockDir, 'owner.json')
  if (!existsSync(ownerPath)) return null
  try {
    const raw = JSON.parse(readFileSync(ownerPath, 'utf8')) as Partial<LockOwner>
    if (typeof raw.pid !== 'number' || typeof raw.expiresAt !== 'number') return null
    return {
      pid: raw.pid,
      token: typeof raw.token === 'string' ? raw.token : '',
      label: typeof raw.label === 'string' ? raw.label : '',
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
      expiresAt: raw.expiresAt,
    }
  } catch {
    return null
  }
}

function isOwnerStale(owner: LockOwner, now: number): boolean {
  return !isPidAlive(owner.pid) || now > owner.expiresAt
}

function tryAcquireReclaimGuard(reclaimDir: string, now: number): boolean {
  try {
    mkdirSync(reclaimDir, { mode: 0o700 })
    atomicWriteOwner(path.join(reclaimDir, 'owner.json'), {
      pid: process.pid,
      token: crypto.randomUUID(),
      label: 'reclaim',
      createdAt: now,
      expiresAt: now + RECLAIM_LOCK_LEASE_MS,
    })
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EEXIST') return false
    // Prevent permanent deadlock if a previous reclaimer crashed mid-reclaim.
    const guardOwner = readOwner(reclaimDir)
    if (guardOwner && isOwnerStale(guardOwner, now)) {
      try {
        rmSync(reclaimDir, { recursive: true, force: true })
      } catch {
        return false
      }
      return false
    }
    if (!guardOwner) {
      try {
        const ageMs = now - statSync(reclaimDir).mtimeMs
        if (ageMs > RECLAIM_LOCK_LEASE_MS) {
          rmSync(reclaimDir, { recursive: true, force: true })
        }
      } catch {
        // ignore
      }
    }
    return false
  }
}

function tryReclaimStaleLock(lockDir: string, now: number, leaseMs: number): boolean {
  const observed = readOwner(lockDir)
  const reclaimDir = `${lockDir}.reclaim`

  if (!observed) {
    const graceMs = Math.min(leaseMs, ORPHAN_LOCK_GRACE_MS)
    let ageMs = 0
    try {
      ageMs = now - statSync(lockDir).mtimeMs
    } catch {
      return false
    }
    if (ageMs <= graceMs) {
      return false
    }
    if (!tryAcquireReclaimGuard(reclaimDir, now)) {
      return false
    }
    try {
      if (readOwner(lockDir) !== null) {
        return false
      }
      const recheckedAge = Date.now() - statSync(lockDir).mtimeMs
      if (recheckedAge <= graceMs) {
        return false
      }
      rmSync(lockDir, { recursive: true, force: true })
      return true
    } catch {
      return false
    } finally {
      try {
        rmSync(reclaimDir, { recursive: true, force: true })
      } catch {
        // ignore cleanup error
      }
    }
  }

  if (!isOwnerStale(observed, now)) {
    return false
  }

  if (!tryAcquireReclaimGuard(reclaimDir, now)) {
    return false
  }

  try {
    // Re-read under the serialized reclaim guard so we never remove a lock
    // that another process legitimately acquired after our first read.
    const rechecked = readOwner(lockDir)
    if (!rechecked) {
      return false
    }
    if (
      rechecked.pid !== observed.pid ||
      rechecked.token !== observed.token ||
      rechecked.expiresAt !== observed.expiresAt
    ) {
      return false
    }
    if (!isOwnerStale(rechecked, Date.now())) {
      return false
    }
    rmSync(lockDir, { recursive: true, force: true })
    return true
  } catch {
    return false
  } finally {
    try {
      rmSync(reclaimDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup error
    }
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export interface LockOptions {
  timeoutMs?: number
  leaseMs?: number
  pollMs?: number
  stateDir?: string
  label?: string
}

export async function withLock<T>(
  name: string,
  fn: () => Promise<T> | T,
  options?: LockOptions,
): Promise<T> {
  const root = ensureStateDirs(options?.stateDir)
  const lockDir = path.join(getLocksDir(root), `${sanitizeId(name)}.lock`)
  const ownerPath = path.join(lockDir, 'owner.json')
  const timeoutMs = options?.timeoutMs ?? 15000
  const leaseMs = options?.leaseMs ?? 120000
  const pollMs = options?.pollMs ?? 50
  const label = options?.label ?? name

  const deadline = Date.now() + timeoutMs
  const myToken = crypto.randomUUID()
  let acquired = false

  while (!acquired) {
    const now = Date.now()
    try {
      mkdirSync(lockDir, { mode: 0o700 })
      const owner: LockOwner = {
        pid: process.pid,
        token: myToken,
        label,
        createdAt: now,
        expiresAt: now + leaseMs,
      }
      try {
        atomicWriteOwner(ownerPath, owner)
      } catch (writeErr) {
        try {
          rmSync(lockDir, { recursive: true, force: true })
        } catch {
          // ignore cleanup error
        }
        throw writeErr
      }
      acquired = true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw err
      if (tryReclaimStaleLock(lockDir, now, leaseMs)) {
        continue
      }
      if (now >= deadline) {
        throw new Error(reasonText(loadConfig(root).language).lockTimeout(name))
      }
      await sleepMs(pollMs)
    }
  }

  try {
    return await fn()
  } finally {
    const owner = readOwner(lockDir)
    if (owner && owner.pid === process.pid && owner.token === myToken) {
      try {
        rmSync(lockDir, { recursive: true, force: true })
      } catch {
        // ignore release errors
      }
    }
  }
}
