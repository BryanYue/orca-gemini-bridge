import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ResourceTelemetry, TaskRecord } from './types.ts'
import {
  getConfigPath,
  getDoctorCachePath,
  getEventsPath,
  getSlotsPath,
  getStateDir,
  getTaskFilesRoot,
  getTasksDir,
} from './paths.ts'
import { MAX_EVENTS_BYTES } from './store.ts'

function round1(val: number): number {
  return Math.round(val * 10) / 10
}

export function parsePsRssOutput(
  psStdout: string,
): Omit<ResourceTelemetry['memory'], 'available' | 'systemTotalMb' | 'systemPct'> {
  let geminiAppKb = 0
  let geminiAppProcs = 0
  let egoBrowserKb = 0
  let egoBrowserProcs = 0
  let mcpServersKb = 0
  let mcpServerCount = 0
  let pollersKb = 0
  let pollerCount = 0

  for (const rawLine of psStdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = line.match(/^\d+\s+(\d+)\s+(.+)$/)
    if (!match) continue
    const rssKb = Number(match[1])
    if (!Number.isFinite(rssKb) || rssKb < 0) continue
    const cmd = match[2].toLowerCase()

    if (cmd.includes('gemini-bridge-mcp') || cmd.includes('dist/cli/mcp-server.js') || cmd.includes('src/cli/mcp-server.ts')) {
      mcpServersKb += rssKb
      mcpServerCount += 1
    } else if (
      (cmd.includes('gemini-bridge') || cmd.includes('orca-gemini-bridge')) &&
      cmd.includes('_poll')
    ) {
      pollersKb += rssKb
      pollerCount += 1
    } else if (cmd.includes('/applications/gemini.app')) {
      geminiAppKb += rssKb
      geminiAppProcs += 1
    } else if (cmd.includes('ego lite') || cmd.includes('ego-browser')) {
      egoBrowserKb += rssKb
      egoBrowserProcs += 1
    }
  }

  const totalKb = geminiAppKb + egoBrowserKb + mcpServersKb + pollersKb
  return {
    geminiAppMb: round1(geminiAppKb / 1024),
    geminiAppProcs,
    egoBrowserMb: round1(egoBrowserKb / 1024),
    egoBrowserProcs,
    mcpServersMb: round1(mcpServersKb / 1024),
    mcpServerCount,
    pollersMb: round1(pollersKb / 1024),
    pollerCount,
    totalRssMb: round1(totalKb / 1024),
  }
}

function sumDirBytes(dirPath: string): number {
  if (!existsSync(dirPath)) return 0
  let total = 0
  try {
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name)
      try {
        if (entry.isDirectory()) {
          total += sumDirBytes(full)
        } else if (entry.isFile()) {
          total += statSync(full).size
        }
      } catch {
        // skip unreadable entry
      }
    }
  } catch {
    return 0
  }
  return total
}

function safeFileSize(filePath: string): number {
  try {
    return existsSync(filePath) ? statSync(filePath).size : 0
  } catch {
    return 0
  }
}

export function collectResourceTelemetry(options?: {
  stateDir?: string
  tasks?: readonly TaskRecord[]
  skipProcessScan?: boolean
}): ResourceTelemetry {
  const root = getStateDir(options?.stateDir)
  const systemTotalMb = round1(os.totalmem() / (1024 * 1024))

  let memory: ResourceTelemetry['memory'] = {
    available: false,
    geminiAppMb: 0,
    geminiAppProcs: 0,
    egoBrowserMb: 0,
    egoBrowserProcs: 0,
    mcpServersMb: 0,
    mcpServerCount: 0,
    pollersMb: 0,
    pollerCount: 0,
    totalRssMb: 0,
    systemTotalMb,
    systemPct: 0,
  }

  if (!options?.skipProcessScan && (process.platform === 'darwin' || process.platform === 'linux')) {
    try {
      const stdout = execFileSync('ps', ['-axo', 'pid,rss,command'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
        maxBuffer: 4 * 1024 * 1024,
      })
      const parsed = parsePsRssOutput(stdout)
      const systemPct = systemTotalMb > 0 ? round1((parsed.totalRssMb / systemTotalMb) * 100) : 0
      memory = {
        available: true,
        ...parsed,
        systemTotalMb,
        systemPct,
      }
    } catch {
      // leave available=false
    }
  }

  const tasksDir = getTasksDir(root)
  let tasksCount = 0
  let tasksBytes = 0
  if (existsSync(tasksDir)) {
    try {
      for (const entry of readdirSync(tasksDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        tasksCount += 1
        tasksBytes += safeFileSize(path.join(tasksDir, entry.name))
      }
    } catch {
      // ignore
    }
  }

  const taskFilesRoot = getTaskFilesRoot(root)
  let taskFilesDirs = 0
  let taskFilesBytes = 0
  if (existsSync(taskFilesRoot)) {
    try {
      for (const entry of readdirSync(taskFilesRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) taskFilesDirs += 1
      }
      taskFilesBytes = sumDirBytes(taskFilesRoot)
    } catch {
      // ignore
    }
  }

  const eventsPath = getEventsPath(root)
  const eventsBytes = safeFileSize(eventsPath) + safeFileSize(`${eventsPath}.1`)
  const metaBytes =
    safeFileSize(getConfigPath(root)) +
    safeFileSize(getSlotsPath(root)) +
    safeFileSize(getDoctorCachePath(root))
  const stateDirBytes = tasksBytes + taskFilesBytes + eventsBytes + metaBytes

  const handoffDirs = new Set<string>()
  for (const task of options?.tasks ?? []) {
    if (task.projectDir) {
      const candidate = path.join(task.projectDir, '.gemini-bridge')
      if (existsSync(candidate)) handoffDirs.add(candidate)
    }
  }
  let projectHandoffBytes = 0
  for (const hd of handoffDirs) {
    projectHandoffBytes += sumDirBytes(hd)
  }

  return {
    sampledAt: Date.now(),
    memory,
    storage: {
      stateDirBytes,
      tasksCount,
      tasksBytes,
      taskFilesDirs,
      taskFilesBytes,
      eventsBytes,
      eventsLimitBytes: MAX_EVENTS_BYTES,
      projectHandoffDirs: handoffDirs.size,
      projectHandoffBytes,
      totalBytes: stateDirBytes + projectHandoffBytes,
    },
  }
}
