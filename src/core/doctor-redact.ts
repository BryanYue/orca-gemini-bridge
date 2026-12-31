// `doctor --redact`: a report safe to paste into a public issue. It is built from a whitelist of
// booleans, numbers, enums and fixed sentences. Nothing is copied from labels, details or steps, so
// a path or account name added to the full report later cannot reach this one.
import os from 'node:os'
import { COMMAND_NAMES, type CommandState, runningPackage } from './command-check.ts'
import type { ScopedDoctorReport } from './doctor.ts'
import type { BridgeLanguage } from './i18n.ts'
import type { DoctorCarrier, DoctorItemStatus } from './types.ts'

const ITEM_IDS = [
  'mcp_binary',
  'commands',
  'gemini_app',
  'connected_folders',
  'orca_computer',
  'ego_browser',
  'slots',
  'host_profiles',
]
/** The npm packages that are known to use two of our command names. Any other name is left out. */
const KNOWN_PACKAGES = ['orca-gemini-bridge', 'gemini-bridge', 'gemini-bridge-mcp']

export interface RedactedDoctorReport {
  redacted: true
  version: string | null
  platform: NodeJS.Platform
  osRelease: string | null
  arch: string
  node: string
  checkedAt: number
  ok: boolean
  target?: 'web' | 'app'
  carriers: { web: DoctorCarrier | null; app: DoctorCarrier | null }
  items: { id: string; status: DoctorItemStatus }[]
  commands: { name: string; state: CommandState; version: string | null; package: string | null; brokenLinks: number }[]
  geminiInstalled?: boolean
  geminiRunning?: boolean
  geminiVersion?: string | null
  orcaComputerAvailable?: boolean
  orcaComputerBackground?: boolean
  connectedFolderCount?: number
  egoBrowserFound?: boolean
}

const versionNumber = (value: string | null | undefined): string | null =>
  value && /^\d{1,6}(\.\d{1,6}){0,3}$/.test(value) ? value : null

function carrier(value: DoctorCarrier | null | undefined): DoctorCarrier | null {
  if (!value) return null
  // reason and note are fixed sentences chosen by the doctor, with nothing filled in.
  const { usable, readySlots, maxSlots, reasonCode, reason, note } = value
  return { usable, readySlots, maxSlots, reasonCode, reason, note }
}

export function redactDoctorReport(report: ScopedDoctorReport): RedactedDoctorReport {
  return {
    redacted: true,
    version: versionNumber(runningPackage().version),
    platform: process.platform,
    osRelease: /^\d+(\.\d+){0,3}/.exec(os.release())?.[0] ?? null,
    arch: process.arch,
    node: process.versions.node,
    checkedAt: report.checkedAt,
    ok: report.ok,
    ...(report.target ? { target: report.target } : {}),
    carriers: { web: carrier(report.carriers?.web), app: carrier(report.carriers?.app) },
    items: report.items.filter((item) => ITEM_IDS.includes(item.id)).map(({ id, status }) => ({ id, status })),
    commands: (report.commands ?? [])
      .filter((command) => COMMAND_NAMES.includes(command.name))
      .map((command) => ({
        name: command.name,
        state: command.state,
        version: versionNumber(command.version),
        package: command.packageName && KNOWN_PACKAGES.includes(command.packageName) ? command.packageName : null,
        brokenLinks: command.brokenLinks.length,
      })),
    ...(report.geminiInstalled === undefined
      ? {}
      : {
          geminiInstalled: report.geminiInstalled,
          geminiRunning: report.geminiRunning,
          geminiVersion: versionNumber(report.geminiVersion),
          orcaComputerAvailable: report.orcaComputerAvailable,
          orcaComputerBackground: report.orcaComputerBackground,
          connectedFolderCount: report.connectedFolders?.length ?? 0,
        }),
    ...(report.egoBrowserPath === undefined ? {} : { egoBrowserFound: report.egoBrowserPath !== null }),
  }
}

/** One line per carrier; also used under the items of the full text report. */
export function carrierLines(
  carriers: RedactedDoctorReport['carriers'],
  lang: BridgeLanguage,
): string[] {
  const isEn = lang === 'en'
  return (
    [
      [isEn ? 'Gemini Web' : '网页版', carriers.web],
      ['Gemini.app', carriers.app],
    ] as const
  ).map(([label, value]) => {
    if (!value) return `- ${label}${isEn ? ': not checked this time' : '：本次未检查'}`
    const slots = `${value.readySlots}/${value.maxSlots}`
    if (value.usable) {
      const note = value.note ? (isEn ? ` (${value.note})` : `（${value.note}）`) : ''
      return isEn ? `✓ ${label}: usable, slots ${slots}${note}` : `✓ ${label}：可用，槽位 ${slots}${note}`
    }
    return isEn
      ? `✗ ${label}: not usable, slots ${slots}: ${value.reason}`
      : `✗ ${label}：不可用，槽位 ${slots}，原因：${value.reason}`
  })
}

export function formatRedacted(report: RedactedDoctorReport, lang: BridgeLanguage): string {
  const isEn = lang === 'en'
  const yesNo = (value: boolean | undefined) => (value ? (isEn ? 'yes' : '是') : isEn ? 'no' : '否')
  const lines = [
    isEn ? 'orca-gemini-bridge doctor (redacted)' : 'orca-gemini-bridge doctor（已脱敏）',
    `${isEn ? 'Version' : '版本'}: ${report.version ?? '?'}`,
    `${isEn ? 'System' : '系统'}: ${report.platform} ${report.osRelease ?? '?'} ${report.arch}`,
    `Node: ${report.node}`,
    `${isEn ? 'Result' : '结果'}: ${report.ok ? (isEn ? 'pass' : '通过') : isEn ? 'fail' : '失败'}`,
    ...carrierLines(report.carriers, lang),
    `${isEn ? 'Checks' : '检查项'}: ${report.items.map((item) => `${item.id}=${item.status}`).join(' ')}`,
    `${isEn ? 'Commands' : '命令'}: ${report.commands
      .map(
        (c) =>
          `${c.name}=${c.state}${c.package ? `(${c.package}${c.version ? ` ${c.version}` : ''})` : ''}${c.brokenLinks ? `+broken_links:${c.brokenLinks}` : ''}`,
      )
      .join(' ')}`,
  ]
  if (report.geminiInstalled !== undefined) {
    lines.push(
      `Gemini.app: ${isEn ? 'installed' : '已安装'}=${yesNo(report.geminiInstalled)} ${isEn ? 'version' : '版本'}=${report.geminiVersion ?? '?'} ${isEn ? 'running' : '运行中'}=${yesNo(report.geminiRunning)} orca_computer=${yesNo(report.orcaComputerAvailable)} ${isEn ? 'connected_folders' : '关联文件夹数'}=${report.connectedFolderCount}`,
    )
  }
  if (report.egoBrowserFound !== undefined) {
    lines.push(`ego-browser: ${isEn ? 'found' : '已找到'}=${yesNo(report.egoBrowserFound)}`)
  }
  return `${lines.join('\n')}\n`
}
