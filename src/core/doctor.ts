import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { type CommandInfo, INSTALL_COMMAND, inspectCommands, PLUGIN_MCP_COMMAND } from './command-check.ts'
import { loadConfig } from './config.ts'
import type { BridgeLanguage } from './i18n.ts'
import { findBinaryInPath, resolveOrcaBin } from './paths.ts'
import { loadSlots, saveDoctorCache } from './store.ts'
import type {
  BridgeConfig,
  CarrierReasonCode,
  DoctorCarrier,
  DoctorCheckItem,
  DoctorReport,
  SlotRecord,
  TargetKind,
} from './types.ts'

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
        ? 'For standalone CLIs outside Orca, run: orca-gemini-bridge setup-agent --agent all'
        : '若需在 Orca 外部的独立 CLI 中使用，运行 orca-gemini-bridge setup-agent --agent all 同步本地配置（Orca 内由插件 manifest 自动注册 MCP）',
    ],
  }
}

function carrierReason(code: CarrierReasonCode, isEn: boolean): string {
  const texts: Record<CarrierReasonCode, [string, string]> = {
    linux_unsupported: [
      'Linux 暂不支持（ego-browser 没有官方 Linux 版本）',
      'Linux is not supported for now (ego-browser has no official Linux build)',
    ],
    web_disabled: ['已在设置中关闭网页版载体', 'The Web carrier is disabled in settings'],
    no_ego_browser: ['未找到 ego-browser', 'ego-browser was not found'],
    not_macos: ['Gemini.app 只支持 macOS', 'Gemini.app runs on macOS only'],
    not_installed: ['未安装 Gemini.app', 'Gemini.app is not installed'],
    orca_computer_unavailable: ['orca computer 不可用', 'orca computer is unavailable'],
    no_connected_folder: ['Gemini.app 尚未关联任何文件夹', 'No folder is connected in Gemini.app'],
    all_slots_error: [
      '全部槽位处于 error 状态，用 orca-gemini-bridge slots --release <槽位> 释放',
      'Every slot is in error; free one with orca-gemini-bridge slots --release <slot>',
    ],
  }
  return texts[code][isEn ? 1 : 0]
}

/** A slot nobody has used yet counts as ready; one in error does not. Both carriers count alike. */
function judgeCarrier(
  target: TargetKind,
  blocker: CarrierReasonCode | null,
  maxSlots: number,
  slots: readonly SlotRecord[],
  note: string | null,
  isEn: boolean,
): DoctorCarrier {
  const inError = slots.filter((s) => s.target === target && s.status === 'error' && s.index <= maxSlots).length
  const reasonCode = blocker ?? (inError >= maxSlots ? 'all_slots_error' : null)
  const usable = reasonCode === null
  return {
    usable,
    readySlots: usable ? maxSlots - inError : 0,
    maxSlots,
    reasonCode,
    reason: reasonCode ? carrierReason(reasonCode, isEn) : null,
    note: usable ? note : null,
  }
}

function checkCommands(commands: CommandInfo[], isEn: boolean): DoctorCheckItem {
  const steps: string[] = []
  const startsIt = isEn
    ? `The Orca plugin starts its MCP server as ${PLUGIN_MCP_COMMAND}.`
    : `Orca 插件用 ${PLUGIN_MCP_COMMAND} 这个名字启动 MCP。`
  for (const command of commands) {
    const { name, state, packageName, version } = command
    const plugin = name !== PLUGIN_MCP_COMMAND ? '' : isEn ? ` ${startsIt}` : startsIt
    if (state === 'foreign') {
      steps.push(
        isEn
          ? `${name} runs another npm package, ${packageName} (${command.path}).${plugin} If you do not need that package, npm uninstall -g ${packageName}; otherwise put this project's directory ahead of it on PATH.`
          : `${name} 指向别的 npm 包 ${packageName}（${command.path}）。${plugin}不需要那个包就执行 npm uninstall -g ${packageName}，否则把本项目的目录排到 PATH 前面。`,
      )
    } else if (state === 'unknown') {
      steps.push(
        isEn
          ? `${name} runs a file no package claims (${command.path}).${plugin} Check it, then remove or rename it.`
          : `${name} 指向无法确认归属的文件（${command.path}）。${plugin}确认后删除或改名。`,
      )
    } else if (state === 'other_copy') {
      steps.push(
        isEn
          ? `${name} runs another copy of orca-gemini-bridge, version ${version ?? 'unknown'} (${command.path}).${plugin} Run node scripts/install.mjs in the copy you want, or delete the older link ahead on PATH.`
          : `${name} 指向另一份 orca-gemini-bridge，版本 ${version ?? '未知'}（${command.path}）。${plugin}在要使用的那份目录里执行 node scripts/install.mjs，或删掉 PATH 中靠前的旧链接。`,
      )
    } else if (state === 'missing' && name === PLUGIN_MCP_COMMAND) {
      steps.push(
        isEn
          ? `${name} is not on PATH. Install it: ${INSTALL_COMMAND}`
          : `PATH 中没有 ${name}，请安装：${INSTALL_COMMAND}`,
      )
    }
    for (const link of command.brokenLinks) {
      steps.push(
        isEn
          ? `Delete the old link that points to a missing file: ${link}`
          : `删除指向不存在文件的旧链接：${link}`,
      )
    }
  }
  return {
    id: 'commands',
    label: isEn ? 'Command Resolution (PATH)' : '命令指向（PATH）',
    status: steps.length > 0 ? 'warn' : 'ok',
    detail: commands
      .map((command) => {
        if (!command.path) return `${command.name}: ${isEn ? 'not on PATH' : '不在 PATH 中'}`
        const owner = command.packageName ? ` (${command.packageName} ${command.version ?? '?'})` : ''
        return `${command.name} → ${command.target}${owner}`
      })
      .join(isEn ? '; ' : '；'),
    steps,
  }
}

type DoctorOptions = {
  stateDir?: string
  config?: BridgeConfig
  /** Check one carrier only; the result covers that side and is not cached. */
  target?: TargetKind
  /** False leaves doctor.json and the state directory untouched. */
  cache?: boolean
}

/** A one-sided check leaves out the fields of the side it never looked at. */
export type ScopedDoctorReport = Partial<DoctorReport> & Pick<DoctorReport, 'checkedAt' | 'ok' | 'items' | 'carriers'>

export function runDoctor(options?: DoctorOptions & { target?: undefined }): DoctorReport
export function runDoctor(options: DoctorOptions): ScopedDoctorReport
export function runDoctor(options?: DoctorOptions): ScopedDoctorReport {
  const config = options?.config ?? loadConfig(options?.stateDir)
  const lang: BridgeLanguage = config.language ?? 'zh'
  const isEn = lang === 'en'
  const items: DoctorCheckItem[] = []
  const isMac = process.platform === 'darwin'
  const isLinux = process.platform !== 'darwin' && process.platform !== 'win32'
  const target = options?.target
  const checkApp = target !== 'web'
  const checkWeb = target !== 'app'

  const commands = inspectCommands()
  const pluginCommand = commands.find((command) => command.name === PLUGIN_MCP_COMMAND)!
  items.push({
    id: 'mcp_binary',
    label: isEn ? `${PLUGIN_MCP_COMMAND} Binary` : `${PLUGIN_MCP_COMMAND} 可执行入口`,
    // Somebody else's program under this name is not our entry point; `commands` says what to do.
    // The panel shows its copy button on 'fail', which means missing and nothing else.
    status: !pluginCommand.path ? 'fail' : ['foreign', 'unknown'].includes(pluginCommand.state) ? 'warn' : 'ok',
    detail: pluginCommand.path
      ? isEn
        ? `Found ${pluginCommand.path}`
        : `已检测到 ${pluginCommand.path}`
      : isEn
        ? `The Orca plugin starts its own MCP server with ${PLUGIN_MCP_COMMAND}, which is not on PATH. Without it, Orca sessions you have not set up separately cannot use the Gemini tools.`
        : `Orca 插件要用 ${PLUGIN_MCP_COMMAND} 启动自己的 MCP，但 PATH 中没有这个命令。缺了它，没有单独配置过的 Orca 会话用不了 Gemini 工具。`,
    steps: pluginCommand.path
      ? []
      : [
          isEn ? `Install it: ${INSTALL_COMMAND}` : `安装：${INSTALL_COMMAND}`,
          isEn
            ? 'Claude Code, Codex and Antigravity are not affected if you already set them up with setup-agent.'
            : '已经用 setup-agent 单独配置过的 Claude Code、Codex、Antigravity 不受影响。',
        ],
  })

  items.push(checkCommands(commands, isEn))

  const geminiInstalled = checkApp && isMac ? existsSync(GEMINI_APP_PATH) : false
  const geminiVersion = geminiInstalled ? getGeminiVersion() : null
  const geminiRunning = geminiInstalled ? isGeminiRunning() : false

  const appItems: DoctorCheckItem[] = []
  appItems.push({
    id: 'gemini_app',
    label: isEn ? 'Gemini.app Client' : 'Gemini.app 客户端',
    status: !isMac ? 'warn' : geminiInstalled ? 'ok' : 'fail',
    detail: !isMac
      ? isEn
        ? `Platform ${process.platform}: Desktop App mode requires macOS 15+`
        : `当前系统为 ${process.platform}：桌面 App 模式仅支持 macOS 15+`
      : geminiInstalled
        ? isEn
          ? `Installed v${geminiVersion ?? 'unknown'} (${geminiRunning ? 'running' : 'not running; will launch in background on dispatch'})`
          : `已安装 v${geminiVersion ?? '未知'}（${geminiRunning ? '正在运行' : '未运行，派活时可后台拉起'}）`
        : isEn
          ? '/Applications/Gemini.app not found'
          : '未找到 /Applications/Gemini.app',
    steps: !isMac
      ? isLinux
        ? []
        : [
            isEn
              ? 'On Windows use target="web" / mode="web_task" (experimental, unverified).'
              : '在 Windows 上请使用 target="web" / mode="web_task" 模式（实验性、未验证）。',
          ]
      : geminiInstalled
        ? []
        : [isEn ? 'Install and sign in to the official macOS Gemini.app (Apple Silicon, macOS 15+).' : '请先安装并登录官方 macOS Gemini.app（Apple Silicon，macOS 15+）。'],
  })

  const folderInfo = checkApp && isMac
    ? readGeminiConnectedFoldersInfo()
    : { activeUserAlias: null, bookmarkKeyCount: 0, bookmarkEntryCount: 0, connectedFolders: [] }
  const folderListText =
    folderInfo.connectedFolders.length > 0
      ? folderInfo.connectedFolders.join(isEn ? ', ' : '、')
      : isEn
        ? `${folderInfo.bookmarkEntryCount} folder(s)`
        : `${folderInfo.bookmarkEntryCount} 个目录`
  appItems.push({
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

  const oc = checkApp && isMac
    ? checkOrcaComputer(lang)
    : {
        available: false,
        background: false,
        detail: isEn
          ? 'Skipped orca computer check on non-macOS'
          : '非 macOS 环境跳过 orca computer 检查',
      }
  appItems.push({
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

  if (checkApp) items.push(...appItems)

  const egoBrowserPath = checkWeb ? findEgoBrowser() : null
  const loginNote = isEn
    ? 'Cannot check whether ego-browser is signed in to Gemini'
    : '无法检查是否已在 ego-browser 中登录 Gemini'
  if (checkWeb) {
    items.push({
      id: 'ego_browser',
      label: isEn ? 'ego-browser Web Carrier' : 'ego-browser 网页载体',
      status: !config.webEnabled ? 'ok' : egoBrowserPath && !isLinux ? 'ok' : 'warn',
      detail: isLinux
        ? carrierReason('linux_unsupported', isEn)
        : !config.webEnabled
          ? isEn
            ? 'Web carrier is disabled in settings'
            : '已在设置中关闭网页版载体'
          : egoBrowserPath
            ? isEn
              ? `Detected ${egoBrowserPath}. ${loginNote}`
              : `已检测到 ${egoBrowserPath}。${loginNote}`
            : isEn
              ? 'ego-browser CLI not found'
              : '未检测到 ego-browser CLI',
      steps:
        isLinux || !config.webEnabled || egoBrowserPath
          ? []
          : [
              isEn
                ? 'Install and launch ego lite browser, then sign in to https://gemini.google.com/app.'
                : '安装并启动 ego lite 浏览器后，登录 https://gemini.google.com/app。',
            ],
    })
  }

  const slots = loadSlots(options?.stateDir)
  const app = checkApp
    ? judgeCarrier(
        'app',
        !isMac
          ? 'not_macos'
          : !geminiInstalled
            ? 'not_installed'
            : !oc.available
              ? 'orca_computer_unavailable'
              : folderInfo.bookmarkEntryCount === 0
                ? 'no_connected_folder'
                : null,
        config.maxAppSlots,
        slots,
        null,
        isEn,
      )
    : null
  const web = checkWeb
    ? judgeCarrier(
        'web',
        isLinux ? 'linux_unsupported' : !config.webEnabled ? 'web_disabled' : !egoBrowserPath ? 'no_ego_browser' : null,
        config.maxWebSlots,
        slots,
        process.platform === 'win32'
          ? `${loginNote}${isEn ? '. Windows is experimental and unverified' : '；Windows 为实验性、未验证'}`
          : loginNote,
        isEn,
      )
    : null
  const ok = Boolean(app?.usable || web?.usable)

  const counts = [
    app ? `${isEn ? 'App ready' : 'App 已就绪'} ${app.readySlots}/${app.maxSlots}` : null,
    web ? `${isEn ? 'Web' : '网页版'} ${web.readySlots}/${web.maxSlots}` : null,
  ]
    .filter(Boolean)
    .join(' · ')
  const totalCap = config.maxAppSlots + config.maxWebSlots
  const slotSteps: string[] = []
  if (geminiInstalled && folderInfo.bookmarkEntryCount === 0) {
    slotSteps.push(
      isEn
        ? 'Add your project directory under Gemini.app Settings → Tasks → Connected Folders to enable App slots.'
        : '在 Gemini.app 设置「任务 → 关联的文件夹」中添加项目目录后，App 槽位即可直接派发。',
    )
  }
  if (app?.reasonCode === 'all_slots_error' || web?.reasonCode === 'all_slots_error') {
    slotSteps.push(carrierReason('all_slots_error', isEn))
  }
  items.push({
    id: 'slots',
    label: isEn ? 'Concurrency Slots (App + Web)' : '并发槽位（App + 网页）',
    status: ok ? 'ok' : 'warn',
    detail: target ? counts : isEn ? `${counts} (total cap ${totalCap})` : `${counts}（合计上限 ${totalCap}）`,
    steps: slotSteps,
  })

  items.push(checkHostProfilesSync(os.homedir(), lang))

  const report: ScopedDoctorReport = {
    checkedAt: Date.now(),
    ok,
    items,
    carriers: { web, app },
    commands,
    ...(target ? { target } : {}),
    ...(checkApp
      ? {
          connectedFolders: folderInfo.connectedFolders,
          activeUserAlias: folderInfo.activeUserAlias,
          geminiInstalled,
          geminiRunning,
          geminiVersion,
          orcaComputerAvailable: oc.available,
          orcaComputerBackground: oc.background,
        }
      : {}),
    ...(checkWeb ? { egoBrowserPath } : {}),
  }

  if (!target && options?.cache !== false) saveDoctorCache(report as DoctorReport, options?.stateDir)
  return report
}
