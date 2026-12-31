import { spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { captureCallerContext } from '../core/caller.ts'
import { isPermissionLevel, knownConfig, loadConfig, saveConfig } from '../core/config.ts'
import { isBridgeLanguage, t } from '../core/i18n.ts'
import { runDoctor } from '../core/doctor.ts'
import { carrierLines, formatRedacted, redactDoctorReport } from '../core/doctor-redact.ts'
import { readResultText } from '../core/handoff.ts'
import {
  isGeminiModelInput,
  isThinkingLevel,
  isWorkType,
  normalizeModel,
  type WorkType,
} from '../core/model-tier.ts'
import { BridgeError, BridgeOrchestrator, formatTaskSummary } from '../core/orchestrator.ts'
import { decideRoute } from '../core/router.ts'
import {
  bindPollerPidLocked,
  buildSnapshot,
  DEFAULT_PRUNE_MAX_AGE_DAYS,
  DEFAULT_PRUNE_MAX_TERMINAL,
  ensureSlotsLocked,
  loadTask,
  pruneHistoryLocked,
  reapDeadLeasesLocked,
} from '../core/store.ts'
import type { PermissionLevel, TargetRequest, TaskMode, TaskRecord } from '../core/types.ts'
import { GeminiAppDriver } from '../drivers/gemini-app-driver.ts'
import { GeminiWebDriver } from '../drivers/gemini-web-driver.ts'
import { runSetupAgent } from './setup-agent.ts'

const THIS_FILE = fileURLToPath(import.meta.url)

function createOrchestrator(): BridgeOrchestrator {
  return new BridgeOrchestrator({
    appDriver: new GeminiAppDriver(),
    webDriver: new GeminiWebDriver(),
  })
}

export function spawnDetachedPoller(taskId: string, timeoutMin: number): number | null {
  const child = spawn(
    process.execPath,
    [THIS_FILE, '_poll', '--task-id', taskId, '--timeout-min', String(timeoutMin)],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: process.env,
    },
  )
  child.unref()
  return child.pid ?? null
}

const VALUE_FLAGS = new Set([
  'brief',
  'brief-text',
  'dir',
  'target',
  'mode',
  'work-type',
  'model',
  'effort',
  'permission-cap',
  'timeout-min',
  'wait-seconds',
  'task-id',
  'text',
  'count',
  'release',
  'set-permission',
  'set-language',
  'set-model',
  'set-effort',
  'set-app-slots',
  'set-web-slots',
  'set-approval-timeout',
  'set-model-keywords',
  'max-age-days',
  'keep',
])

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh'])

function parseArgs(argv: string[]): { flags: Record<string, string | boolean>; positionals: string[] } {
  const flags: Record<string, string | boolean> = {}
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      positionals.push(token)
      continue
    }
    const eqIdx = token.indexOf('=')
    if (eqIdx !== -1) {
      const key = token.slice(2, eqIdx)
      const val = token.slice(eqIdx + 1)
      if (VALUE_FLAGS.has(key) && val.length === 0) {
        throw new BridgeError('invalid_params', `参数 --${key} 缺少取值`)
      }
      flags[key] = val
      continue
    }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (VALUE_FLAGS.has(key)) {
      if (next === undefined || next.startsWith('--')) {
        throw new BridgeError('invalid_params', `参数 --${key} 缺少取值`)
      }
      flags[key] = next
      i += 1
      continue
    }
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next
      i += 1
    } else {
      flags[key] = true
    }
  }
  return { flags, positionals }
}

function validateModelFlag(raw: string | undefined): string | null {
  if (raw === undefined) return null
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed || trimmed.startsWith('-') || !isGeminiModelInput(trimmed)) {
    throw new BridgeError('invalid_params', `非法 model: ${raw}（可选 auto|fast|thinking|pro，兼容 helium|neon|carbon）`)
  }
  return normalizeModel(trimmed)
}

function validateEffortFlag(raw: string | undefined): string | null {
  if (raw === undefined) return null
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed || trimmed.startsWith('-') || !VALID_EFFORTS.has(trimmed)) {
    throw new BridgeError('invalid_params', `非法 effort: ${raw}（可选 low|medium|high|xhigh）`)
  }
  return trimmed
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key]
  return typeof v === 'string' ? v : undefined
}

function numFlag(flags: Record<string, string | boolean>, key: string, fallback: number): number {
  const v = flags[key]
  if (typeof v !== 'string') return fallback
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  const v = flags[key]
  return v === true || v === 'true' || v === '1'
}

function formatTaskOutput(task: TaskRecord, includeFullResult: boolean): Record<string, unknown> {
  const config = loadConfig()
  const out: Record<string, unknown> = {
    status: task.status,
    task_id: task.id,
    title: task.title,
    target: task.target,
    mode: task.mode,
    web_mode: task.webMode,
    slot_id: task.slotId,
    project_dir: task.projectDir,
    result_path: task.resultPath,
    model: task.model,
    thinking_level: task.thinkingLevel,
    work_type: task.workType,
    applied_mode_label: task.appliedModeLabel ?? null,
    caller: task.caller ?? null,
    permission_effective: task.permissionEffective,
    permission_clamped: task.permissionClamped,
    overflowed_from_app: task.overflowedFromApp,
    routed_reason: task.routedReason,
  }
  if (task.status === 'needs_approval') {
    out.approval_prompt = task.approvalPrompt
    out.approval_reason = task.approvalReason
    out.approval_timeout_min = config.approvalTimeoutMin
    out.approval_required_at = task.approvalRequiredAt
  }
  if (task.error) out.error = task.error
  if (task.reason) out.reason = task.reason
  if (includeFullResult) {
    out.result = readResultText(task.resultPath)
  } else if (task.resultPreview) {
    out.result_preview = task.resultPreview
  }
  return out
}

/** package.json sits two levels above both src/cli and dist/cli, and ships with every install. */
function packageVersion(): string {
  const manifest = readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
  return (JSON.parse(manifest) as { version: string }).version
}

function printUsage(): void {
  const text = `用法: orca-gemini-bridge <命令> [选项]

命令:
  dispatch        派发新任务（自动路由 Gemini.app / 网页版对话 / 网页版任务）
    --brief <文件> | --brief-text <文本>
    --dir <项目绝对路径>
    --target <auto|app|web>
    --mode <workspace|readonly_text|web_task>
    --work-type <extract|implement|code|review>
    --model <auto|fast|thinking|pro>
    --effort <low|medium|high|xhigh>
    --permission-cap <ask|safe_auto|full_access>
    --allow-web-fallback
    --timeout-min <分钟, 默认 45>
    --wait-seconds <秒, 默认 120>
    --background
    --json

  followup        追问续跑（网页版自动新开干净会话并携带前序结论）
    --task-id <ID> (--text <文本> | --brief <文件>)
    [--work-type ...] [--model ...] [--effort ...] [--permission-cap ...] [--timeout-min 45] [--wait-seconds 120] [--background] [--json]

  status          查看任务状态
    [--task-id <ID>] [--all] [--json]

  cancel          中止任务并释放槽位
    --task-id <ID> [--json]

  prune           清理过期历史任务、task-files 与项目 .gemini-bridge 目录
    [--max-age-days <天数, 默认 14>] [--keep <保留条数, 默认 200>] [--dry-run] [--json]

  prepare-slots   初始化 Gemini.app 复用槽位（有任务占用或等人工释放的槽位跳过）
    --dir <已关联目录> [--count 5] [--json]

  slots           查看或释放槽位
    [--release <slot_id>] [--json]

  doctor          运行环境体检（网页版与 Gemini.app 分开判断，任一可用即通过）
    [--target <web|app>] [--redact（脱敏，可贴进 issue）] [--json]
  config          查看或更新配置
    [--set-language <zh|en>] [--set-permission <level>] [--set-model <auto|fast|thinking|pro>] [--set-effort <low|medium|high|xhigh>]
    [--set-model-keywords <fast=...,pro=...>] [--set-app-slots <1-10>] [--set-web-slots <1-10>] [--set-approval-timeout <0-240>] [--json]

  setup-agent     把 MCP 和 Skill 接入 Claude Code、Codex、Antigravity（改动前备份，出错全部恢复；cursor 只打印片段）
    --agent <claude|codex|antigravity|all|cursor> [--dry-run] [--uninstall] [--json]

  --version, -v   输出版本号
`
  process.stdout.write(text)
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [cmd = 'help', ...rest] = argv
  const asJson = rest.includes('--json')

  // Ahead of everything else: asking for the version must not create state or read config.
  if (cmd === '--version' || cmd === '-v') {
    process.stdout.write(`${packageVersion()}\n`)
    return 0
  }
  // Needs no state either, and its --dry-run promises to write nothing.
  if (cmd === 'setup-agent') return runSetupAgent(rest)

  // No state directory is made here: whatever writes state creates it itself.
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printUsage()
    return 0
  }

  const orch = createOrchestrator()

  try {
    const { flags } = parseArgs(rest)
    if (cmd === '_poll') {
      const taskId = strFlag(flags, 'task-id')
      if (!taskId) return 2
      const timeoutMin = numFlag(flags, 'timeout-min', 45)
      await orch.pollUntilSettled(taskId, timeoutMin)
      return 0
    }

    if (cmd === 'doctor') {
      const targetRaw = strFlag(flags, 'target')
      if (targetRaw !== undefined && targetRaw !== 'web' && targetRaw !== 'app') {
        throw new BridgeError('invalid_params', `非法 target: ${targetRaw}（doctor 可选 web|app）`)
      }
      // A mistyped value must not fall through to the full report.
      if (flags.redact !== undefined && !boolFlag(flags, 'redact')) {
        throw new BridgeError('invalid_params', '--redact 不接收取值')
      }
      const redact = flags.redact !== undefined
      const report = runDoctor({ target: targetRaw, cache: !redact })
      const lang = loadConfig().language
      if (redact) {
        const redacted = redactDoctorReport(report)
        if (asJson) printJson(redacted)
        else process.stdout.write(formatRedacted(redacted, lang))
      } else if (asJson) {
        printJson(report)
      } else {
        for (const item of report.items) {
          const mark = item.status === 'ok' ? '✓' : item.status === 'warn' ? '!' : '✗'
          process.stdout.write(`${mark} ${item.label}: ${item.detail}\n`)
          for (const step of item.steps) {
            process.stdout.write(`    ${step}\n`)
          }
        }
        process.stdout.write(`${carrierLines(report.carriers!, lang).join('\n')}\n`)
      }
      return report.ok ? 0 : 1
    }

    if (cmd === 'config') {
      const patch: Record<string, unknown> = {}
      const current = loadConfig()
      const setLang = strFlag(flags, 'set-language')
      if (setLang) {
        if (!isBridgeLanguage(setLang)) {
          throw new BridgeError('invalid_params', `非法语言：${setLang}（可选 zh|en）`)
        }
        patch.language = setLang
      }
      const setPerm = strFlag(flags, 'set-permission')
      if (setPerm) {
        if (!isPermissionLevel(setPerm)) {
          throw new BridgeError('invalid_params', `非法权限档位：${setPerm}（可选 ask|safe_auto|full_access）`)
        }
        patch.defaultPermission = setPerm
      }
      const setModel = strFlag(flags, 'set-model')
      if (setModel) {
        if (!isGeminiModelInput(setModel)) {
          throw new BridgeError('invalid_params', `非法模型：${setModel}（可选 auto|fast|thinking|pro，兼容 helium|neon|carbon）`)
        }
        patch.defaultModel = normalizeModel(setModel)
      }
      const setModelKeywords = strFlag(flags, 'set-model-keywords')
      if (setModelKeywords !== undefined) {
        patch.modelMenuKeywords = setModelKeywords.trim()
      }
      const setEffort = strFlag(flags, 'set-effort')
      if (setEffort) {
        if (!isThinkingLevel(setEffort)) {
          throw new BridgeError('invalid_params', `非法思考等级：${setEffort}（可选 low|medium|high|xhigh）`)
        }
        patch.defaultThinkingLevel = setEffort
      }
      const setAppSlots = strFlag(flags, 'set-app-slots')
      if (setAppSlots) patch.maxAppSlots = Number(setAppSlots)
      const setWebSlots = strFlag(flags, 'set-web-slots')
      if (setWebSlots) patch.maxWebSlots = Number(setWebSlots)
      const setApprovalTimeout = strFlag(flags, 'set-approval-timeout')
      if (setApprovalTimeout !== undefined) {
        const parsed = Number(setApprovalTimeout)
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 240) {
          throw new BridgeError('invalid_params', `非法 approval-timeout: ${setApprovalTimeout}（可选 0–240，0 为关闭止损）`)
        }
        patch.approvalTimeoutMin = parsed
      }
      const updated = Object.keys(patch).length > 0 ? saveConfig(patch) : current
      if (asJson) {
        printJson(knownConfig(updated))
      } else {
        process.stdout.write(`界面语言: ${updated.language}\n`)
        process.stdout.write(`默认权限: ${updated.defaultPermission}\n`)
        process.stdout.write(`默认模型/思考等级: ${updated.defaultModel} / ${updated.defaultThinkingLevel}\n`)
        process.stdout.write(`并发槽位: App ${updated.maxAppSlots} + Web ${updated.maxWebSlots}\n`)
        process.stdout.write(
          `审批超时止损: ${updated.approvalTimeoutMin > 0 ? `${updated.approvalTimeoutMin} 分钟` : '已关闭（持续等待）'}\n`,
        )
      }
      return 0
    }

    if (cmd === 'slots') {
      await reapDeadLeasesLocked()
      const releaseId = strFlag(flags, 'release')
      if (releaseId) {
        const released = await orch.releaseSlot(releaseId)
        if (asJson) printJson(released)
        else process.stdout.write(`已释放槽位 ${released.id} -> ${released.status}\n`)
        return 0
      }
      const slots = await ensureSlotsLocked(loadConfig())
      if (asJson) {
        printJson(slots)
      } else {
        for (const s of slots) {
          process.stdout.write(
            `${s.id} [${s.target}] ${s.status}${s.convTitle ? ` · ${s.convTitle}` : ''}${s.currentTaskId ? ` · task=${s.currentTaskId}` : ''}\n`,
          )
        }
      }
      return 0
    }

    if (cmd === 'prepare-slots') {
      const dir = strFlag(flags, 'dir')
      if (!dir) throw new BridgeError('invalid_params', 'prepare-slots 需要 --dir <已关联目录>')
      const count = numFlag(flags, 'count', loadConfig().maxAppSlots)
      const prepared = await orch.prepareAppSlots({ mountDir: dir, count })
      if (asJson) {
        printJson({ ok: true, slots: prepared })
      } else {
        for (const s of prepared) {
          process.stdout.write(
            s.currentTaskId
              ? `- ${s.id}: ${s.status}，正被任务 ${s.currentTaskId} 占用，已跳过\n`
              : s.status === 'error'
                ? `- ${t(loadConfig().language).prepareSkippedHeld(s.id)}\n`
                : `✓ ${s.id}: ${s.status} (${s.convTitle ?? '-'}) -> ${s.mountDir}\n`,
          )
        }
      }
      return 0
    }

    if (cmd === 'dispatch') {
      const briefFile = strFlag(flags, 'brief')
      const briefTextRaw = strFlag(flags, 'brief-text')
      const briefText = briefFile ? readFileSync(path.resolve(briefFile), 'utf8') : (briefTextRaw ?? '')
      const dir = strFlag(flags, 'dir')
      if (dir !== undefined && dir.trim().startsWith('-')) {
        throw new BridgeError('invalid_params', '非法 dir 参数（禁止以 - 开头）')
      }
      const targetRaw = strFlag(flags, 'target') ?? 'auto'
      if (targetRaw !== 'auto' && targetRaw !== 'app' && targetRaw !== 'web') {
        throw new BridgeError('invalid_params', `非法 target: ${targetRaw}（可选 auto|app|web）`)
      }
      const target = targetRaw as TargetRequest
      const modeRaw = strFlag(flags, 'mode')
      if (modeRaw !== undefined && modeRaw !== 'workspace' && modeRaw !== 'readonly_text' && modeRaw !== 'web_task') {
        throw new BridgeError('invalid_params', `非法 mode: ${modeRaw}（可选 workspace|readonly_text|web_task）`)
      }
      const mode = modeRaw as TaskMode | undefined
      const workTypeRaw = strFlag(flags, 'work-type')
      if (workTypeRaw && !isWorkType(workTypeRaw)) {
        throw new BridgeError('invalid_params', `非法 work-type: ${workTypeRaw}（可选 extract|implement|code|review）`)
      }
      const model = validateModelFlag(strFlag(flags, 'model'))
      const effort = validateEffortFlag(strFlag(flags, 'effort'))
      const permCapRaw = strFlag(flags, 'permission-cap')
      if (permCapRaw && !isPermissionLevel(permCapRaw)) {
        throw new BridgeError('invalid_params', `非法 permission-cap: ${permCapRaw}`)
      }
      const timeoutMin = numFlag(flags, 'timeout-min', 45)
      const waitSeconds = numFlag(flags, 'wait-seconds', 120)
      const background = boolFlag(flags, 'background')
      const workType = (workTypeRaw as WorkType | undefined) ?? null
      const allowWebFallback = boolFlag(flags, 'allow-web-fallback')

      // Refused here as well as in startTask: capturing the caller below runs `orca agent show`.
      const route = decideRoute({ target, projectDir: dir, mode, workType, allowWebFallback }, loadConfig())
      if (!route.ok && route.code === 'app_unsupported') throw new BridgeError(route.code, route.reason)

      let task = await orch.startTask({
        briefText,
        projectDir: dir ?? null,
        target,
        mode,
        workType,
        effort,
        permissionCap: (permCapRaw as PermissionLevel | undefined) ?? null,
        model,
        allowWebFallback,
        timeoutMin,
        caller: captureCallerContext(),
      })

      if (task.status === 'running') {
        let pollerPid: number | null = null
        try {
          pollerPid = spawnDetachedPoller(task.id, timeoutMin)
        } catch {
          pollerPid = null
        }
        const bound = await bindPollerPidLocked(task.id, task.slotId, pollerPid)
        if (bound.task) task = bound.task
      }

      const finalTask =
        background || task.status !== 'running'
          ? task
          : await orch.waitForTask(task.id, Math.min(160, Math.max(0.1, waitSeconds)))

      const payload = formatTaskOutput(finalTask, finalTask.status === 'done')
      if (asJson) {
        printJson(payload)
      } else {
        process.stdout.write(`${formatTaskSummary(finalTask)}\n`)
        if (finalTask.resultPath) process.stdout.write(`result: ${finalTask.resultPath}\n`)
        if (finalTask.error) process.stderr.write(`${finalTask.error}\n`)
      }
      return finalTask.status === 'failed' ? 1 : 0
    }

    if (cmd === 'followup') {
      const taskId = strFlag(flags, 'task-id')
      if (!taskId) throw new BridgeError('invalid_params', 'followup 需要 --task-id')
      if (taskId.trim().startsWith('-')) throw new BridgeError('invalid_params', '非法 task-id 参数')
      const briefFile = strFlag(flags, 'brief')
      const text = briefFile ? readFileSync(path.resolve(briefFile), 'utf8') : (strFlag(flags, 'text') ?? '')
      const workTypeRaw = strFlag(flags, 'work-type')
      if (workTypeRaw && !isWorkType(workTypeRaw)) {
        throw new BridgeError('invalid_params', `非法 work-type: ${workTypeRaw}`)
      }
      const model = validateModelFlag(strFlag(flags, 'model'))
      const effort = validateEffortFlag(strFlag(flags, 'effort'))
      const permCapRaw = strFlag(flags, 'permission-cap')
      if (permCapRaw && !isPermissionLevel(permCapRaw)) {
        throw new BridgeError('invalid_params', `非法 permission-cap: ${permCapRaw}`)
      }
      const timeoutMin = numFlag(flags, 'timeout-min', 45)
      const waitSeconds = numFlag(flags, 'wait-seconds', 120)
      const background = boolFlag(flags, 'background')

      let task = await orch.startFollowup({
        taskId,
        text,
        workType: (workTypeRaw as WorkType | undefined) ?? null,
        effort,
        permissionCap: (permCapRaw as PermissionLevel | undefined) ?? null,
        model,
        timeoutMin,
      })

      if (task.status === 'running') {
        let pollerPid: number | null = null
        try {
          pollerPid = spawnDetachedPoller(task.id, timeoutMin)
        } catch {
          pollerPid = null
        }
        const bound = await bindPollerPidLocked(task.id, task.slotId, pollerPid)
        if (bound.task) task = bound.task
      }

      const finalTask =
        background || task.status !== 'running'
          ? task
          : await orch.waitForTask(task.id, Math.min(160, Math.max(0.1, waitSeconds)))

      if (asJson) {
        printJson(formatTaskOutput(finalTask, finalTask.status === 'done'))
      } else {
        process.stdout.write(`${formatTaskSummary(finalTask)}\n`)
        if (finalTask.resultPath) process.stdout.write(`result: ${finalTask.resultPath}\n`)
        if (finalTask.error) process.stderr.write(`${finalTask.error}\n`)
      }
      return finalTask.status === 'failed' ? 1 : 0
    }

    if (cmd === 'status') {
      await reapDeadLeasesLocked()
      const taskId = strFlag(flags, 'task-id')
      if (taskId) {
        const task = loadTask(taskId)
        if (!task) {
          throw new BridgeError('task_not_found', `未找到任务：${taskId}`)
        }
        if (asJson) {
          printJson(formatTaskOutput(task, true))
        } else {
          process.stdout.write(`${formatTaskSummary(task)}\n`)
          if (task.approvalPrompt) process.stdout.write(`待审批: ${task.approvalPrompt}\n`)
          if (task.reason === 'maybe_sent') process.stdout.write(`${task.error}\n`)
          if (task.resultPath) process.stdout.write(`result: ${task.resultPath}\n`)
        }
        return 0
      }

      const snap = buildSnapshot()
      const showAll = boolFlag(flags, 'all')
      const tasks = showAll
        ? snap.tasks
        : snap.tasks.filter((t) => t.status === 'queued' || t.status === 'running' || t.status === 'needs_approval')
      if (asJson) {
        printJson({ counts: snap.counts, tasks, slots: snap.slots })
      } else if (tasks.length === 0) {
        process.stdout.write(`当前无活跃任务（App ${snap.counts.appBusy}/${snap.counts.appTotal}, Web ${snap.counts.webBusy}/${snap.counts.webTotal}）\n`)
      } else {
        for (const t of tasks) {
          process.stdout.write(`${formatTaskSummary(t)} (${t.id})\n`)
        }
      }
      return 0
    }

    if (cmd === 'cancel') {
      const taskId = strFlag(flags, 'task-id')
      if (!taskId) throw new BridgeError('invalid_params', 'cancel 需要 --task-id')
      const task = await orch.cancel(taskId)
      if (asJson) printJson(formatTaskOutput(task, false))
      else if (task.status === 'cancelled' && task.error) {
        process.stdout.write(`任务 ${task.id} 已取消，但不确定 Gemini 是否已停下：${task.error}\n`)
      } else process.stdout.write(`已中止任务 ${task.id}\n`)
      return 0
    }

    if (cmd === 'prune') {
      const maxAgeRaw = strFlag(flags, 'max-age-days')
      const keepRaw = strFlag(flags, 'keep')
      const maxAgeDays =
        maxAgeRaw !== undefined ? Number(maxAgeRaw) : DEFAULT_PRUNE_MAX_AGE_DAYS
      const maxTerminalTasks =
        keepRaw !== undefined ? Number(keepRaw) : DEFAULT_PRUNE_MAX_TERMINAL
      if (!Number.isInteger(maxAgeDays) || maxAgeDays < 0) {
        throw new BridgeError('invalid_params', `非法 max-age-days: ${maxAgeRaw}（需为非负整数）`)
      }
      if (!Number.isInteger(maxTerminalTasks) || maxTerminalTasks < 0) {
        throw new BridgeError('invalid_params', `非法 keep: ${keepRaw}（需为非负整数）`)
      }
      const dryRun = boolFlag(flags, 'dry-run')
      const result = await pruneHistoryLocked({ maxAgeDays, maxTerminalTasks, dryRun })
      if (asJson) {
        printJson(result)
      } else {
        const verb = dryRun ? '将清理（演练）' : '已清理'
        process.stdout.write(
          `${verb}：任务 ${result.prunedTasks} 条 · task-files ${result.prunedWebDirs} 个 · 项目 .gemini-bridge ${result.prunedAppDirs} 个 · 孤立网页目录 ${result.prunedOrphanWebDirs} 个 · 保留 ${result.keptTasks} 条\n`,
        )
      }
      return 0
    }

    throw new BridgeError('unknown_command', `未知命令：${cmd}`)
  } catch (err) {
    const code = err instanceof BridgeError ? err.code : 'internal_error'
    const message = err instanceof Error ? err.message : String(err)
    if (asJson) {
      printJson({ ok: false, code, error: message })
    } else {
      process.stderr.write(`错误 [${code}]: ${message}\n`)
    }
    return code === 'invalid_params' ? 2 : 1
  }
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(THIS_FILE)
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(THIS_FILE)
  }
}

if (isDirectExecution()) {
  runCli().then((code) => {
    process.exitCode = code
  })
}
