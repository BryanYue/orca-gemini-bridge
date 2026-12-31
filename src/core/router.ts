import type { BridgeLanguage } from './i18n.ts'
import type { WorkType } from './model-tier.ts'
import type { BridgeConfig, TargetKind, TargetRequest, TaskMode } from './types.ts'

export interface RouteInput {
  target?: TargetRequest
  projectDir?: string | null
  mode?: TaskMode
  workType?: WorkType | null
  allowWebFallback?: boolean
}

function prefersWebTask(workType?: WorkType | null): boolean {
  return workType === 'code' || workType === 'review'
}

export interface RouteDecision {
  ok: true
  target: TargetKind
  mode: TaskMode
  reason: string
  allowWebFallback: boolean
}

export interface RouteError {
  ok: false
  code: 'invalid_params' | 'missing_dir' | 'web_disabled' | 'app_unsupported'
  reason: string
}

/** Gemini.app is driven through macOS Accessibility, so every way into the App asks this first. */
export function refuseAppOffMac(
  config: Pick<BridgeConfig, 'webEnabled'> & { language?: BridgeLanguage },
  platform: NodeJS.Platform = process.platform,
): RouteError | null {
  if (platform === 'darwin') return null
  const isEn = config.language === 'en'
  const enableWeb = config.webEnabled
    ? ''
    : isEn
      ? '. Gemini Web is currently disabled in settings: set webEnabled=true first'
      : '。网页版当前已在设置中禁用，需先改为 webEnabled=true'
  return {
    ok: false,
    code: 'app_unsupported',
    reason:
      (isEn
        ? `Gemini.app is only supported on macOS (this system: ${platform}), so nothing was sent. Dispatch a Gemini Web task without dir instead (target=web or auto): it cannot read local files, so put what it needs in the brief. allow_web_fallback only applies when the App slots are full and never sends a directory task to the cloud`
        : `Gemini.app 只支持 macOS（当前系统：${platform}），没有派发任何内容。请改为派发不带 dir 的网页版任务（target=web 或 auto）：网页版读不到本地文件，需要的内容请写进任务书。allow_web_fallback 只在 App 槽位占满时生效，不会把带目录的任务改发到云端`) +
      enableWeb,
  }
}

export function decideRoute(
  input: RouteInput,
  config: Pick<BridgeConfig, 'webEnabled' | 'webAllowOverflow'> & { language?: BridgeLanguage },
  platform: NodeJS.Platform = process.platform,
): RouteDecision | RouteError {
  const decision = routeRequest(input, config)
  if (!decision.ok || decision.target !== 'app') return decision
  return refuseAppOffMac(config, platform) ?? decision
}

function routeRequest(
  input: RouteInput,
  config: Pick<BridgeConfig, 'webEnabled' | 'webAllowOverflow'> & { language?: BridgeLanguage },
): RouteDecision | RouteError {
  const isEn = config.language === 'en'

  // Only the caller's explicit mode counts: without a dir the derived mode is readonly_text,
  // and that case must still report missing_dir.
  if (input.target === 'app' && (input.mode === 'web_task' || input.mode === 'readonly_text')) {
    const why =
      input.mode === 'web_task'
        ? isEn
          ? 'web_task only runs on Gemini Web'
          : 'web_task 只在 Gemini 网页版执行'
        : isEn
          ? 'Gemini.app can write local files, so read-only cannot be guaranteed'
          : 'Gemini.app 可写本地文件，无法保证只读'
    return {
      ok: false,
      code: 'invalid_params',
      reason: isEn
        ? `Conflicting parameters: target=app cannot be combined with mode=${input.mode} (${why}). Use target=web instead, or keep target=app with dir and either mode=workspace or no mode`
        : `参数冲突：target=app 与 mode=${input.mode} 不能同时传（${why}）。请改传 target=web；若要用 Gemini.app，请提供 dir，并传 mode=workspace 或不传 mode`,
    }
  }

  const targetReq = input.target ?? 'auto'
  const hasDir = Boolean(input.projectDir && input.projectDir.trim().length > 0)
  const mode: TaskMode = input.mode ?? (hasDir ? 'workspace' : 'readonly_text')

  if (mode === 'web_task') {
    if (!config.webEnabled) {
      return {
        ok: false,
        code: 'web_disabled',
        reason: isEn
          ? 'Gemini Web carrier is disabled in settings (webEnabled=false); cannot run web_task'
          : 'Gemini 网页版载体已在设置中禁用（webEnabled=false），无法执行 web_task',
      }
    }
    return {
      ok: true,
      target: 'web',
      mode: 'web_task',
      reason: isEn
        ? 'Multi-step cloud web task routed to Gemini Web Task mode (no local file access)'
        : '云端多步网页任务，路由至 Gemini 网页版「任务」模式（不接触本地文件）',
      allowWebFallback: false,
    }
  }

  if (targetReq === 'app') {
    if (!hasDir) {
      return {
        ok: false,
        code: 'missing_dir',
        reason: isEn
          ? 'Project directory dir is required when target=app'
          : '指定 target=app 时必须提供项目目录 dir',
      }
    }
    return {
      ok: true,
      target: 'app',
      mode,
      reason: isEn
        ? 'Explicitly routed to Gemini.app (Task mode)'
        : '显式指定 Gemini.app（任务模式）',
      allowWebFallback: false,
    }
  }

  if (targetReq === 'web') {
    if (!config.webEnabled) {
      return {
        ok: false,
        code: 'web_disabled',
        reason: isEn
          ? 'Gemini Web carrier is disabled in settings (webEnabled=false)'
          : 'Gemini 网页版载体已在设置中禁用（webEnabled=false）',
      }
    }
    if (input.mode === undefined && prefersWebTask(input.workType)) {
      return {
        ok: true,
        target: 'web',
        mode: 'web_task',
        reason: isEn
          ? 'Explicitly routed to Gemini Web (code/review defaults to Task mode; no local file access)'
          : '显式指定 Gemini 网页版（code/review 默认走网页版「任务」模式，不接触本地文件）',
        allowWebFallback: false,
      }
    }
    return {
      ok: true,
      target: 'web',
      mode: 'readonly_text',
      reason: isEn
        ? 'Explicitly routed to Gemini Web (text-only chat; no local file access)'
        : '显式指定 Gemini 网页版（纯文本咨询，不接触本地文件）',
      allowWebFallback: false,
    }
  }

  // auto routing
  if (hasDir && mode !== 'readonly_text') {
    return {
      ok: true,
      target: 'app',
      mode: 'workspace',
      reason: isEn
        ? 'Includes project directory for read/write work; auto-routed to Gemini.app (Task mode)'
        : '包含项目目录且需要读写任务，自动路由至 Gemini.app（任务模式）',
      allowWebFallback: Boolean(
        input.allowWebFallback && config.webEnabled && config.webAllowOverflow,
      ),
    }
  }

  if (config.webEnabled) {
    if (!hasDir && input.mode === undefined && prefersWebTask(input.workType)) {
      return {
        ok: true,
        target: 'web',
        mode: 'web_task',
        reason: isEn
          ? 'code/review task without local dir; auto-routed to Gemini Web Task mode'
          : '未指定本地目录的 code/review 任务，自动路由至 Gemini 网页版「任务」模式',
        allowWebFallback: false,
      }
    }
    return {
      ok: true,
      target: 'web',
      mode: 'readonly_text',
      reason: isEn
        ? hasDir
          ? 'Read-only text review/research task; auto-routed to Gemini Web'
          : 'No local directory specified; auto-routed to Gemini Web'
        : hasDir
          ? '只读纯文本评审/调研任务，自动路由至 Gemini 网页版'
          : '未指定本地目录，自动路由至 Gemini 网页版',
      allowWebFallback: false,
    }
  }

  if (hasDir) {
    return {
      ok: false,
      code: 'web_disabled',
      reason: isEn
        ? 'Gemini Web carrier is disabled in settings (webEnabled=false), and readonly_text tasks are not sent to Gemini.app because it can write local files. Set webEnabled=true, or pass mode=workspace (or no mode) to let Gemini.app read and write this directory'
        : 'Gemini 网页版载体已在设置中禁用（webEnabled=false），readonly_text 任务也不会改派给 Gemini.app，因为它可写本地文件。请把设置改为 webEnabled=true；若允许 Gemini.app 读写该目录，请改传 mode=workspace 或不传 mode',
    }
  }

  return {
    ok: false,
    code: 'web_disabled',
    reason: isEn
      ? 'No project directory provided and Gemini Web carrier is disabled'
      : '未提供项目目录且网页版载体已禁用，无法派发任务',
  }
}

export function canOverflowToWeb(
  decision: Pick<RouteDecision, 'target' | 'mode' | 'allowWebFallback'>,
  config: Pick<BridgeConfig, 'webEnabled' | 'webAllowOverflow'>,
): boolean {
  return Boolean(
    decision.target === 'app' &&
      config.webEnabled &&
      config.webAllowOverflow &&
      decision.allowWebFallback,
  )
}
