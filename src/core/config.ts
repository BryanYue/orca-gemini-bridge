import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { normalizeLanguage } from './i18n.ts'
import { isGeminiModelInput, isThinkingLevel, normalizeModel } from './model-tier.ts'
import { ensureStateDirs, getConfigPath } from './paths.ts'
import type { BridgeConfig, PermissionLevel } from './types.ts'

export const PERMISSION_ORDER: Record<PermissionLevel, number> = {
  ask: 0,
  safe_auto: 1,
  full_access: 2,
}

export const PERMISSION_LABELS: Record<PermissionLevel, string> = {
  ask: '请求批准',
  safe_auto: '替我批准',
  full_access: '完全访问',
}

export const MAX_SLOTS_PER_TARGET = 10

export const DEFAULT_CONFIG: BridgeConfig = {
  language: 'zh',
  defaultPermission: 'ask',
  defaultModel: 'auto',
  defaultThinkingLevel: 'medium',
  modelMenuKeywords: '',
  maxAppSlots: 5,
  maxWebSlots: 5,
  approvalTimeoutMin: 0,
  queueTimeoutSec: 60,
  pollIntervalMs: 2000,
  webEnabled: true,
  webAllowOverflow: true,
  egoServerName: '',
  systemNotifications: true,
  updatedAt: 0,
}

export function isPermissionLevel(value: unknown): value is PermissionLevel {
  return value === 'ask' || value === 'safe_auto' || value === 'full_access'
}

export function normalizePermission(
  value: unknown,
  fallback: PermissionLevel = DEFAULT_CONFIG.defaultPermission,
): PermissionLevel {
  if (isPermissionLevel(value)) return value
  return fallback
}

/**
 * The lowest of the current setting, the request and, for a followup, what the previous round ended with.
 * `clamped` means lower than the setting allows or lower than the request asked for.
 */
export function resolveEffectivePermission(
  globalLevel: PermissionLevel,
  requestedCap?: PermissionLevel | null,
  previousRound?: PermissionLevel | null,
): { effective: PermissionLevel; clamped: boolean; reason: string | null } {
  if (previousRound && PERMISSION_ORDER[previousRound] < PERMISSION_ORDER[globalLevel]) {
    return {
      effective: resolveEffectivePermission(previousRound, requestedCap).effective,
      clamped: true,
      reason: `追问不会高于前一轮的权限「${PERMISSION_LABELS[previousRound]}」`,
    }
  }
  if (!requestedCap) {
    return { effective: globalLevel, clamped: false, reason: null }
  }
  const globalRank = PERMISSION_ORDER[globalLevel]
  const capRank = PERMISSION_ORDER[requestedCap]
  if (capRank <= globalRank) {
    return {
      effective: requestedCap,
      clamped: capRank < globalRank,
      reason:
        capRank < globalRank
          ? `主控请求降权至「${PERMISSION_LABELS[requestedCap]}」`
          : null,
    }
  }
  return {
    effective: globalLevel,
    clamped: true,
    reason: `已拦截提权请求：主控请求「${PERMISSION_LABELS[requestedCap]}」，高于当前设置「${PERMISSION_LABELS[globalLevel]}」`,
  }
}

export function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.round(num)))
}

export function atomicWriteFile(filePath: string, content: string | Uint8Array, mode = 0o600): void {
  const dir = path.dirname(filePath)
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`,
  )
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
    try {
      chmodSync(tmpPath, mode)
    } catch {
      // ignore chmod errors on special filesystems
    }
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // ignore cleanup errors
    }
    throw err
  }
}

export function atomicWriteJson(filePath: string, data: unknown, mode = 0o600): void {
  atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`, mode)
}

/**
 * Validates the keys this version knows and carries every other key through untouched, so an older
 * version does not drop what a newer one stored. Use knownConfig() before showing a config to anyone.
 */
export function normalizeConfig(raw: unknown, base: BridgeConfig = DEFAULT_CONFIG): BridgeConfig {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    // Keep this a spread: Object.assign would let a "__proto__" key replace the prototype.
    ...obj,
    language: normalizeLanguage(obj.language, base.language),
    defaultPermission: normalizePermission(obj.defaultPermission, base.defaultPermission),
    defaultModel: isGeminiModelInput(obj.defaultModel)
      ? normalizeModel(obj.defaultModel, base.defaultModel)
      : base.defaultModel,
    defaultThinkingLevel: isThinkingLevel(obj.defaultThinkingLevel)
      ? obj.defaultThinkingLevel
      : base.defaultThinkingLevel,
    modelMenuKeywords:
      typeof obj.modelMenuKeywords === 'string'
        ? obj.modelMenuKeywords.trim()
        : base.modelMenuKeywords,
    maxAppSlots: clampInteger(obj.maxAppSlots, 1, MAX_SLOTS_PER_TARGET, base.maxAppSlots),
    maxWebSlots: clampInteger(obj.maxWebSlots, 1, MAX_SLOTS_PER_TARGET, base.maxWebSlots),
    approvalTimeoutMin: clampInteger(obj.approvalTimeoutMin, 0, 240, base.approvalTimeoutMin),
    queueTimeoutSec: clampInteger(obj.queueTimeoutSec, 1, 600, base.queueTimeoutSec),
    pollIntervalMs: clampInteger(obj.pollIntervalMs, 250, 15000, base.pollIntervalMs),
    webEnabled: typeof obj.webEnabled === 'boolean' ? obj.webEnabled : base.webEnabled,
    webAllowOverflow:
      typeof obj.webAllowOverflow === 'boolean' ? obj.webAllowOverflow : base.webAllowOverflow,
    egoServerName:
      typeof obj.egoServerName === 'string' ? obj.egoServerName.trim() : base.egoServerName,
    systemNotifications:
      typeof obj.systemNotifications === 'boolean'
        ? obj.systemNotifications
        : base.systemNotifications,
    updatedAt: typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : Date.now(),
  }
}

export function knownConfig(config: BridgeConfig): Partial<BridgeConfig> {
  const known = Object.keys(DEFAULT_CONFIG) as (keyof BridgeConfig)[]
  return Object.fromEntries(known.map((key) => [key, config[key]]))
}

export function loadConfig(stateDir?: string): BridgeConfig {
  const cfgPath = getConfigPath(stateDir)
  if (!existsSync(cfgPath)) {
    return { ...DEFAULT_CONFIG }
  }
  try {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8'))
    return normalizeConfig(raw, DEFAULT_CONFIG)
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

export function saveConfig(partial: Partial<BridgeConfig>, stateDir?: string): BridgeConfig {
  const root = ensureStateDirs(stateDir)
  const current = loadConfig(root)
  const next = normalizeConfig({ ...current, ...partial, updatedAt: Date.now() }, current)
  atomicWriteJson(getConfigPath(root), next, 0o600)
  return next
}

export function configFromPluginSettings(settings: Record<string, unknown>, base?: BridgeConfig): BridgeConfig {
  const seed = base ?? DEFAULT_CONFIG
  return normalizeConfig(
    {
      ...seed,
      language: settings.language,
      defaultPermission: settings.defaultPermission,
      defaultModel: settings.defaultModel,
      defaultThinkingLevel: settings.defaultThinkingLevel,
      modelMenuKeywords: settings.modelMenuKeywords,
      maxAppSlots: settings.maxAppSlots,
      maxWebSlots: settings.maxWebSlots,
      approvalTimeoutMin: settings.approvalTimeoutMin,
      webEnabled: settings.webEnabled,
      webAllowOverflow: settings.webAllowOverflow,
      egoServerName: settings.egoServerName,
      systemNotifications: settings.systemNotifications,
      updatedAt: Date.now(),
    },
    seed,
  )
}
