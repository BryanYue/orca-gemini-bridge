export const GEMINI_MODELS = ['auto', 'fast', 'thinking', 'pro'] as const
export type GeminiModel = (typeof GEMINI_MODELS)[number]

export const LEGACY_MODEL_ALIASES: Record<string, GeminiModel> = {
  flash: 'fast',
  helium: 'fast',
  carbon: 'thinking',
  neon: 'pro',
}

export const THINKING_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const
export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

export const WORK_TYPES = ['extract', 'implement', 'code', 'review'] as const
export type WorkType = (typeof WORK_TYPES)[number]

export const WEB_MODES = ['chat', 'task'] as const
export type WebMode = (typeof WEB_MODES)[number]

export const MODEL_LABELS: Record<GeminiModel, string> = {
  auto: '自动',
  fast: 'Fast / Flash（轻量/提取）',
  thinking: 'Thinking（推理/综合）',
  pro: 'Pro（深度分析/代码）',
}

export const THINKING_LABELS: Record<ThinkingLevel, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高（网页最高档）',
}

export const WORK_TYPE_PRESETS: Record<WorkType, { model: GeminiModel; thinkingLevel: ThinkingLevel }> = {
  extract: { model: 'fast', thinkingLevel: 'medium' },
  implement: { model: 'fast', thinkingLevel: 'high' },
  code: { model: 'pro', thinkingLevel: 'xhigh' },
  review: { model: 'pro', thinkingLevel: 'xhigh' },
}

export const WEB_MODEL_MENU_CANDIDATES: Record<Exclude<GeminiModel, 'auto'>, readonly string[]> = {
  fast: ['Fast', 'Flash', 'Helium', '快速'],
  thinking: ['Thinking', 'Carbon', '思考'],
  pro: ['Pro', 'Neon', 'Ultra'],
}

export const WEB_THINKING_MENU_LABELS: Record<ThinkingLevel, { zh: string; en: string }> = {
  low: { zh: '低', en: 'Low' },
  medium: { zh: '中', en: 'Medium' },
  high: { zh: '高', en: 'High' },
  xhigh: { zh: '高', en: 'High' },
}

export function isGeminiModel(value: unknown): value is GeminiModel {
  return value === 'auto' || value === 'fast' || value === 'thinking' || value === 'pro'
}

export function isGeminiModelInput(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const lower = value.trim().toLowerCase()
  return isGeminiModel(lower) || lower in LEGACY_MODEL_ALIASES
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh'
}

export function isWorkType(value: unknown): value is WorkType {
  return value === 'extract' || value === 'implement' || value === 'code' || value === 'review'
}

export function normalizeModel(raw: unknown, fallback: GeminiModel = 'auto'): GeminiModel {
  if (typeof raw !== 'string') return fallback
  const lower = raw.trim().toLowerCase()
  if (!lower) return fallback
  if (lower === 'auto' || lower === '自动') return 'auto'
  if (lower in LEGACY_MODEL_ALIASES) return LEGACY_MODEL_ALIASES[lower]
  if (
    lower.includes('fast') ||
    lower.includes('flash') ||
    lower.includes('helium') ||
    lower.includes('快速')
  ) {
    return 'fast'
  }
  if (lower.includes('thinking') || lower.includes('carbon') || lower.includes('思考')) {
    return 'thinking'
  }
  if (
    lower.includes('pro') ||
    lower.includes('neon') ||
    lower.includes('ultra') ||
    lower.includes('深度')
  ) {
    return 'pro'
  }
  return fallback
}

export function parseModelMenuKeywords(
  raw?: string | null,
): Partial<Record<Exclude<GeminiModel, 'auto'>, string>> {
  const out: Partial<Record<Exclude<GeminiModel, 'auto'>, string>> = {}
  if (!raw || typeof raw !== 'string') return out
  for (const part of raw.split(/[,;]/)) {
    const eqIdx = part.indexOf('=')
    if (eqIdx <= 0) continue
    const rawKey = part.slice(0, eqIdx).trim().toLowerCase()
    const value = part.slice(eqIdx + 1).trim()
    if (!value) continue
    const resolved = isGeminiModel(rawKey) ? rawKey : LEGACY_MODEL_ALIASES[rawKey]
    if (resolved && resolved !== 'auto') {
      out[resolved] = value
    }
  }
  return out
}

export function getWebModelMenuKeywords(
  model: GeminiModel,
  customRaw?: string | null,
): string[] {
  if (model === 'auto') return []
  const customMap = parseModelMenuKeywords(customRaw)
  const custom = customMap[model]
  const seen = new Set<string>()
  const out: string[] = []
  const push = (item: string | undefined) => {
    if (!item) return
    const trimmed = item.trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(trimmed)
  }
  push(custom)
  for (const cand of WEB_MODEL_MENU_CANDIDATES[model]) {
    push(cand)
  }
  return out
}

export function normalizeThinkingLevel(
  raw: unknown,
  fallback: ThinkingLevel = 'medium',
): ThinkingLevel {
  if (typeof raw !== 'string') return fallback
  const lower = raw.trim().toLowerCase()
  if (!lower) return fallback
  if (lower === 'low' || lower === 'fast' || lower === '低') return 'low'
  if (lower === 'medium' || lower === 'med' || lower === 'normal' || lower === '中') return 'medium'
  if (lower === 'xhigh' || lower === 'max' || lower === 'ultra' || lower === '极高') return 'xhigh'
  if (lower === 'high' || lower === '高') return 'high'
  return fallback
}

export function resolveModelAndThinking(input: {
  workType?: WorkType | null
  model?: string | null
  effort?: string | null
  defaultModel: GeminiModel
  defaultThinkingLevel: ThinkingLevel
}): {
  model: GeminiModel
  thinkingLevel: ThinkingLevel
  workType: WorkType | null
} {
  const workType = input.workType && isWorkType(input.workType) ? input.workType : null
  const preset = workType ? WORK_TYPE_PRESETS[workType] : null

  const explicitModel =
    typeof input.model === 'string' && input.model.trim().length > 0
      ? normalizeModel(input.model, preset?.model ?? input.defaultModel)
      : null

  const explicitEffort =
    typeof input.effort === 'string' && input.effort.trim().length > 0
      ? normalizeThinkingLevel(input.effort, preset?.thinkingLevel ?? input.defaultThinkingLevel)
      : null

  return {
    model: explicitModel ?? preset?.model ?? input.defaultModel,
    thinkingLevel: explicitEffort ?? preset?.thinkingLevel ?? input.defaultThinkingLevel,
    workType,
  }
}
