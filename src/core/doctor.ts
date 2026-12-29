import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from './config.ts'
import type { BridgeLanguage } from './i18n.ts'
import { findBinaryInPath, resolveOrcaBin } from './paths.ts'
import { loadSlots, saveDoctorCache } from './store.ts'
import type { BridgeConfig, DoctorCheckItem, DoctorReport } from './types.ts'

const GEMINI_APP_PATH = '/Applications/Gemini.app'
const GEMINI_PLIST_REL = 'Library/Preferences/com.google.GeminiMacOS.plist'
const GEMINI_ACCOUNT_CFG_REL = 'Library/Application Support/com.google.GeminiMacOS/account_config'
const BOOKMARK_SUFFIX = '_connected_folders_bookmarks'

function readProtobufVarint(buf: Buffer, state: { offset: number }): bigint | null {
  let result = 0n
  let shift = 0n
  while (state.offset < buf.length) {
    const byte = buf[state.offset++]
    if (shift === 63n && byte > 1) return null
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return result
    shift += 7n
    if (shift > 63n) return null
  }
  return null
}

export function parseActiveUserAlias(buf: Buffer): string | null {
  const state = { offset: 0 }
  let activeAlias: string | null = null
  while (state.offset < buf.length) {
    const tag = readProtobufVarint(buf, state)
    if (tag === null) return null
    const fieldNumber = Number(tag >> 3n)
    const wireType = Number(tag & 0x7n)
    if (fieldNumber <= 0) return null
    if (wireType === 0) {
      if (readProtobufVarint(buf, state) === null) return null
    } else if (wireType === 1) {
      if (buf.length - state.offset < 8) return null
      state.offset += 8
    } else if (wireType === 2) {
      const lenBig = readProtobufVarint(buf, state)
      if (lenBig === null || lenBig > BigInt(buf.length - state.offset)) return null
      const len = Number(lenBig)
      const start = state.offset
      state.offset += len
      if (fieldNumber === 4 && len > 0) {
        const raw = buf.subarray(start, state.offset).toString('utf8')
        if (/^[\x21-\x7e]+$/.test(raw)) {
          activeAlias = raw
        }
      }
    } else if (wireType === 5) {
      if (buf.length - state.offset < 4) return null
      state.offset += 4
    } else {
      return null
    }
  }
  return activeAlias
}

function resolveBookmarkPathsViaSwift(plistPath: string, targetKey: string | null): string[] | null {
  const swiftScript = `
import Foundation
let args = CommandLine.arguments
let plistPath = args[1]
let targetKey = args.count > 2 ? args[2] : ""
guard let dict = NSDictionary(contentsOfFile: plistPath) else { exit(0) }
var out: [String] = []
for (k, v) in dict {
  let ks = String(describing: k)
  let matches = targetKey.isEmpty ? ks.hasSuffix("${BOOKMARK_SUFFIX}") : (ks == targetKey)
  if matches, let bms = v as? [String: Data] {
    for (_, data) in bms {
      if let p = URL.resourceValues(forKeys: [.pathKey], fromBookmarkData: data)?.path, !p.isEmpty {
        out.append(p)
      }
    }
  }
}
for p in Set(out).sorted() { print(p) }
`.trim()
  try {
    const out = execFileSync('swift', ['-e', swiftScript, plistPath, targetKey ?? ''], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 8000,
    })
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('/'))
  } catch {
    return null
  }
}

function readGeminiConnectedFoldersInfo(): {
  activeUserAlias: string | null
  bookmarkKeyCount: number
  bookmarkEntryCount: number
  connectedFolders: string[]
} {
  let activeUserAlias: string | null = null
  const accPath = path.join(os.homedir(), GEMINI_ACCOUNT_CFG_REL)
  if (existsSync(accPath)) {
    try {
      activeUserAlias = parseActiveUserAlias(readFileSync(accPath))
    } catch {
      activeUserAlias = null
    }
  }

  const plistPath = path.join(os.homedir(), GEMINI_PLIST_REL)
  if (!existsSync(plistPath)) {
    return { activeUserAlias, bookmarkKeyCount: 0, bookmarkEntryCount: 0, connectedFolders: [] }
  }

  const targetKey = activeUserAlias ? `${activeUserAlias}${BOOKMARK_SUFFIX}` : null
  const resolvedPaths = resolveBookmarkPathsViaSwift(plistPath, targetKey)
  if (resolvedPaths !== null) {
    return {
      activeUserAlias,
      bookmarkKeyCount: resolvedPaths.length > 0 ? 1 : 0,
      bookmarkEntryCount: resolvedPaths.length,
      connectedFolders: resolvedPaths,
    }
  }

  try {
    const xml = execFileSync('plutil', ['-convert', 'xml1', '-o', '-', plistPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    })
    const keyMatches = xml.match(/<key>[^<]*connected_folders_bookmarks<\/key>/g) ?? []
    let bookmarkEntryCount = 0
    for (const rawKeyTag of keyMatches) {
      const keyName = rawKeyTag.replace(/^<key>|<\/key>$/g, '')
      if (targetKey && keyName !== targetKey) continue
      const idx = xml.indexOf(rawKeyTag)
      if (idx === -1) continue
      const after = xml.slice(idx + rawKeyTag.length)
      const dictStart = after.indexOf('<dict>')
      const dictEnd = after.indexOf('</dict>')
      if (dictStart !== -1 && dictEnd !== -1 && dictStart < dictEnd) {
        const inner = after.slice(dictStart, dictEnd)
        bookmarkEntryCount += (inner.match(/<data>/g) ?? []).length
      }
    }
    return {
      activeUserAlias,
      bookmarkKeyCount: keyMatches.length,
      bookmarkEntryCount,
      connectedFolders: [],
    }
  } catch {
    return { activeUserAlias, bookmarkKeyCount: 0, bookmarkEntryCount: 0, connectedFolders: [] }
  }
}

function getGeminiVersion(): string | null {
  const infoPlist = path.join(GEMINI_APP_PATH, 'Contents', 'Info.plist')
  if (!existsSync(infoPlist)) return null
  try {
    return execFileSync('defaults', ['read', infoPlist, 'CFBundleShortVersionString'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 4000,
    }).trim()
  } catch {
    return null
  }
}

function isGeminiRunning(): boolean {
  try {
    const out = execFileSync('pgrep', ['-f', `${GEMINI_APP_PATH}/Contents/MacOS`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
    })
    return out.trim().length > 0
  } catch {
    return false
  }
}

function checkOrcaComputer(lang: BridgeLanguage = 'zh'): { available: boolean; background: boolean; detail: string } {
  const orcaBin = resolveOrcaBin()
  const isEn = lang === 'en'
  try {
    const out = execFileSync(orcaBin, ['computer', 'capabilities', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 8000,
    })
    const parsed = JSON.parse(out) as {
      ok?: boolean
      result?: { provider?: string; supports?: { input?: { background?: boolean } } }
    }
    const background = Boolean(parsed.result?.supports?.input?.background)
    if (parsed.ok) {
      return {
        available: true,
        background,
        detail: background
          ? isEn
            ? `Available (${parsed.result?.provider ?? 'orca-computer'}, background focus-safe supported)`
            : `可用（${parsed.result?.provider ?? 'orca-computer'}，支持后台零抢焦点）`
          : isEn
            ? 'Available, but background input support is not declared'
            : `可用，但未声明支持后台输入`,
      }
    }
    return {
      available: false,
      background: false,
      detail: isEn ? 'orca computer returned an error status' : 'orca computer 返回异常状态',
    }
  } catch (err) {
    return {
      available: false,
      background: false,
      detail: err instanceof Error ? err.message : String(err),
    }
  }
}

function findEgoBrowser(): string | null {
  return findBinaryInPath('ego-browser', [
    path.join(os.homedir(), '.local', 'bin', 'ego-browser'),
    '/opt/homebrew/bin/ego-browser',
    '/usr/local/bin/ego-browser',
  ])
}

export function checkHostProfilesSync(home = os.homedir(), lang: BridgeLanguage = 'zh'): DoctorCheckItem {
  const isEn = lang === 'en'
  const claudeTargets: string[] = []
  for (const cand of [
    path.join(home, '.claude.json'),
    path.join(home, '.claude', '.claude.json'),
  ]) {
    if (existsSync(cand)) claudeTargets.push(cand)
  }

  let claudeOk = 0
  for (const file of claudeTargets) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
        mcpServers?: Record<string, unknown>
      }
      if (parsed?.mcpServers && 'gemini-bridge' in parsed.mcpServers) {
        claudeOk += 1
      }
    } catch {
      // count as unsynced
    }
  }

  const codexTargets: string[] = []
  const defaultCodex = path.join(home, '.codex', 'config.toml')
  if (existsSync(defaultCodex)) codexTargets.push(defaultCodex)

  let codexOk = 0
  for (const file of codexTargets) {
    try {
      const raw = readFileSync(file, 'utf8')
      if (/^\[mcp_servers\.gemini-bridge\]/m.test(raw)) {
        codexOk += 1
      }
    } catch {
      // count as unsynced
    }
  }

  const total = claudeTargets.length + codexTargets.length
  const okCount = claudeOk + codexOk
  if (total === 0) {
    return {
      id: 'host_profiles',
      label: isEn ? 'Standalone CLI MCP Config' : '独立 CLI MCP 配置',
      status: 'ok',
      detail: isEn
        ? 'No standalone Claude/Codex config files detected (Orca registers MCP from plugin manifest)'
        : '未检测到本地独立 Claude/Codex 配置文件（Orca 内由插件自动注册 MCP）',
      steps: [],
    }
  }
  const detail = `Claude ${claudeOk}/${claudeTargets.length} · Codex ${codexOk}/${codexTargets.length}`
  if (okCount === total) {
    return {
      id: 'host_profiles',
      label: isEn ? 'Standalone CLI MCP Config' : '独立 CLI MCP 配置',
      status: 'ok',
      detail: isEn ? `Synced: ${detail}` : `已同步：${detail}`,
      steps: [],
    }
  }
  return {
    id: 'host_profiles',
    label: isEn ? 'Standalone CLI MCP Config' : '独立 CLI MCP 配置',
    status: 'warn',
    detail: isEn ? `Unsynced configs found: ${detail}` : `存在未同步配置：${detail}`,
    steps: [
      isEn
        ? 'For standalone CLIs outside Orca, run: node scripts/setup-hosts.mjs --agent all'
        : '若需在 Orca 外部的独立 CLI 中使用，运行 node scripts/setup-hosts.mjs --agent all 同步本地配置（Orca 内由插件 manifest 自动注册 MCP）',
    ],
  }
}

export function runDoctor(options?: { stateDir?: string; config?: BridgeConfig }): DoctorReport {
  const config = options?.config ?? loadConfig(options?.stateDir)
  const lang: BridgeLanguage = config.language ?? 'zh'
  const isEn = lang === 'en'
  const items: DoctorCheckItem[] = []
  const isMac = process.platform === 'darwin'

  const mcpBinaryPath = findBinaryInPath('gemini-bridge-mcp', [
    path.join(os.homedir(), '.local', 'bin', 'gemini-bridge-mcp'),
  ])
  items.push({
    id: 'mcp_binary',
    label: isEn ? 'gemini-bridge-mcp Binary' : 'gemini-bridge-mcp 可执行入口',
    status: mcpBinaryPath ? 'ok' : 'fail',
    detail: mcpBinaryPath
      ? isEn
        ? `Found ${mcpBinaryPath}`
        : `已检测到 ${mcpBinaryPath}`
      : isEn
        ? 'gemini-bridge-mcp not found in PATH or ~/.local/bin'
        : '未在 PATH 或 ~/.local/bin 中找到 gemini-bridge-mcp',
    steps: mcpBinaryPath
      ? []
      : [
          isEn
            ? '1. Run in the plugin repo: npm install && npm run build && node scripts/install.mjs'
            : '1. 在插件目录执行：npm install && npm run build && node scripts/install.mjs',
          isEn
            ? '2. Ensure ~/.local/bin is in your PATH'
            : '2. 确认 ~/.local/bin 已加入 PATH',
        ],
  })

  const geminiInstalled = isMac ? existsSync(GEMINI_APP_PATH) : false
  const geminiVersion = geminiInstalled ? getGeminiVersion() : null
  const geminiRunning = geminiInstalled ? isGeminiRunning() : false

  items.push({
    id: 'gemini_app',
    label: isEn ? 'Gemini.app Client' : 'Gemini.app 客户端',
    status: !isMac ? 'warn' : geminiInstalled ? 'ok' : 'fail',
    detail: !isMac
      ? isEn
        ? `Platform ${process.platform}: Desktop App mode requires macOS 15+; Web mode works cross-platform`
        : `当前系统为 ${process.platform}：桌面 App 模式仅支持 macOS 15+，网页版载体可跨平台使用`
      : geminiInstalled
        ? isEn
          ? `Installed v${geminiVersion ?? 'unknown'} (${geminiRunning ? 'running' : 'not running; will launch in background on dispatch'})`
          : `已安装 v${geminiVersion ?? '未知'}（${geminiRunning ? '正在运行' : '未运行，派活时可后台拉起'}）`
        : isEn
          ? '/Applications/Gemini.app not found'
          : '未找到 /Applications/Gemini.app',
    steps: !isMac
      ? [isEn ? 'Use target="web" / mode="web_task" on non-macOS platforms.' : '在非 macOS 平台上请使用 target="web" / mode="web_task" 模式。']
      : geminiInstalled
        ? []
        : [isEn ? 'Install and sign in to the official macOS Gemini.app (Apple Silicon, macOS 15+).' : '请先安装并登录官方 macOS Gemini.app（Apple Silicon，macOS 15+）。'],
  })

  const folderInfo = isMac
    ? readGeminiConnectedFoldersInfo()
    : { activeUserAlias: null, bookmarkKeyCount: 0, bookmarkEntryCount: 0, connectedFolders: [] }
  const folderListText =
    folderInfo.connectedFolders.length > 0
      ? folderInfo.connectedFolders.join(isEn ? ', ' : '、')
      : isEn
        ? `${folderInfo.bookmarkEntryCount} folder(s)`
        : `${folderInfo.bookmarkEntryCount} 个目录`
  items.push({
    id: 'connected_folders',
    label: isEn ? 'Gemini Connected Folders' : 'Gemini 关联文件夹',
    status: !isMac ? 'ok' : folderInfo.bookmarkEntryCount > 0 ? 'ok' : 'warn',
    detail: !isMac
      ? isEn
        ? 'Skipped on non-macOS (Web mode does not require connected folders)'
        : '非 macOS 环境跳过桌面 App 目录检查（网页版无需关联目录）'
      : folderInfo.bookmarkEntryCount > 0
        ? isEn
          ? `Connected for current account${folderInfo.activeUserAlias ? ` (${folderInfo.activeUserAlias})` : ''}: ${folderListText}`
          : `当前账号${folderInfo.activeUserAlias ? ` (${folderInfo.activeUserAlias})` : ''}已关联：${folderListText}`
        : isEn
          ? `No folders connected in Gemini.app yet${folderInfo.activeUserAlias ? ` (${folderInfo.activeUserAlias})` : ''}`
          : `当前账号${folderInfo.activeUserAlias ? ` (${folderInfo.activeUserAlias})` : ''}尚未在 Gemini.app 中关联文件夹`,
    steps:
      !isMac || folderInfo.bookmarkEntryCount > 0
        ? []
        : isEn
          ? [
              '1. Open Gemini.app and press ⌘, for Settings',
              '2. Go to Tasks → Connected Folders and add your project parent directory',
            ]
          : [
              '1. 打开 Gemini.app，按 ⌘, 打开设置',
              '2. 进入「任务 → 关联的文件夹」添加你的项目父目录',
            ],
  })

  const oc = isMac
    ? checkOrcaComputer(lang)
    : {
        available: false,
        background: false,
        detail: isEn
          ? 'Skipped orca computer check on non-macOS'
          : '非 macOS 环境跳过 orca computer 检查',
      }
  items.push({
    id: 'orca_computer',
    label: isEn ? 'orca computer Driver' : 'orca computer 后台驱动',
    status: !isMac ? 'warn' : oc.available ? (oc.background ? 'ok' : 'warn') : 'fail',
    detail: oc.detail,
    steps:
      !isMac || (oc.available && oc.background)
        ? []
        : isEn
          ? [
              '1. Ensure Orca is running with computer-use support',
              '2. Grant Accessibility permission to Orca in System Settings → Privacy & Security → Accessibility',
            ]
          : [
              '1. 确认 Orca 正在运行且版本支持 computer-use',
              '2. 打开「系统设置 → 隐私与安全性 → 辅助功能」授权 Orca',
            ],
  })

  const egoBrowserPath = findEgoBrowser()
  items.push({
    id: 'ego_browser',
    label: isEn ? 'ego-browser Web Carrier' : 'ego-browser 网页载体',
    status: !config.webEnabled ? 'ok' : egoBrowserPath ? 'ok' : 'warn',
    detail: !config.webEnabled
      ? isEn
        ? 'Web carrier is disabled in settings'
        : '已在设置中关闭网页版载体'
      : egoBrowserPath
        ? isEn
          ? `Detected ${egoBrowserPath}`
          : `已检测到 ${egoBrowserPath}`
        : isEn
          ? 'ego-browser CLI not found'
          : '未检测到 ego-browser CLI',
    steps:
      !config.webEnabled || egoBrowserPath
        ? []
        : [
            isEn
              ? 'Install and launch ego lite browser, then sign in to https://gemini.google.com/app.'
              : '安装并启动 ego lite 浏览器后，登录 https://gemini.google.com/app。',
          ],
  })

  const slots = loadSlots(options?.stateDir)
  const appSlots = slots.filter((s) => s.target === 'app' && s.status !== 'error')
  const readyAppSlots =
    geminiInstalled && folderInfo.bookmarkEntryCount > 0
      ? Math.max(appSlots.length, appSlots.length === 0 ? config.maxAppSlots : 0)
      : 0
  const readyWebSlots = config.webEnabled ? Math.max(slots.filter((s) => s.target === 'web').length, config.maxWebSlots) : 0
  items.push({
    id: 'slots',
    label: isEn ? 'Concurrency Slots (App + Web)' : '并发槽位（App + 网页）',
    status: readyAppSlots > 0 || readyWebSlots > 0 ? 'ok' : 'warn',
    detail: isEn
      ? `App ready ${readyAppSlots}/${config.maxAppSlots} · Web ${readyWebSlots}/${config.maxWebSlots} (total cap ${config.maxAppSlots + config.maxWebSlots})`
      : `App 已就绪 ${readyAppSlots}/${config.maxAppSlots} · 网页版 ${readyWebSlots}/${config.maxWebSlots}（合计上限 ${config.maxAppSlots + config.maxWebSlots}）`,
    steps:
      geminiInstalled && folderInfo.bookmarkEntryCount > 0
        ? []
        : [
            isEn
              ? 'Add your project directory under Gemini.app Settings → Tasks → Connected Folders to enable App slots.'
              : '在 Gemini.app 设置「任务 → 关联的文件夹」中添加项目目录后，App 槽位即可直接派发。',
          ],
  })

  items.push(checkHostProfilesSync(os.homedir(), lang))

  const report: DoctorReport = {
    checkedAt: Date.now(),
    ok: items.every((item) => item.status !== 'fail'),
    items,
    connectedFolders: folderInfo.connectedFolders,
    activeUserAlias: folderInfo.activeUserAlias,
    geminiInstalled,
    geminiRunning,
    geminiVersion,
    orcaComputerAvailable: oc.available,
    orcaComputerBackground: oc.background,
    egoBrowserPath,
  }

  saveDoctorCache(report, options?.stateDir)
  return report
}
