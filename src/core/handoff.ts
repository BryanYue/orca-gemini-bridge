import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { atomicWriteFile } from './config.ts'
import { ensureGitExclude } from './git-exclude.ts'
import type { BridgeLanguage } from './i18n.ts'
import { ensureStateDirs, getTaskFilesRoot, sanitizeId } from './paths.ts'
import { reasonText } from './reasons.ts'

export const HANDOFF_DIR_NAME = '.gemini-bridge'

export function generateTaskId(now = new Date()): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, '0')
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('')
  const rand = crypto.randomBytes(3).toString('hex')
  return `${stamp}-${rand}`
}

/** Empty if the brief has no line to take a title from. */
export function extractTaskTitle(briefText: string, maxLen = 60): string {
  for (const raw of briefText.split(/\r?\n/)) {
    let line = raw.trim()
    if (!line) continue
    if (line === '---' || line === '***') continue
    line = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+[.)]\s+/, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!line) continue
    if (line.length > maxLen) {
      return `${line.slice(0, maxLen - 1)}…`
    }
    return line
  }
  return ''
}

export interface TaskFiles {
  taskDir: string
  briefPath: string
  resultPath: string
}

function assertNoSymlinkPath(targetPath: string, language: BridgeLanguage): void {
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(reasonText(language).symlinkRefused(targetPath))
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return
    throw err
  }
}

export function prepareAppTaskFiles(
  projectDir: string,
  taskId: string,
  briefText: string,
  language: BridgeLanguage = 'zh',
): TaskFiles {
  const safeId = sanitizeId(taskId)
  ensureGitExclude(projectDir, `${HANDOFF_DIR_NAME}/`)
  const handoffRoot = path.join(projectDir, HANDOFF_DIR_NAME)
  const taskDir = path.join(handoffRoot, safeId)
  const briefPath = path.join(taskDir, 'brief.md')
  const resultPath = path.join(taskDir, 'result.md')
  assertNoSymlinkPath(handoffRoot, language)
  assertNoSymlinkPath(taskDir, language)
  mkdirSync(taskDir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(taskDir, 0o700)
  } catch {
    // ignore
  }
  assertNoSymlinkPath(briefPath, language)
  assertNoSymlinkPath(resultPath, language)
  atomicWriteFile(briefPath, briefText.endsWith('\n') ? briefText : `${briefText}\n`, 0o600)
  return { taskDir, briefPath, resultPath }
}

export function prepareWebTaskFiles(
  taskId: string,
  briefText: string,
  stateDir?: string,
): TaskFiles {
  const root = ensureStateDirs(stateDir)
  const safeId = sanitizeId(taskId)
  const taskDir = path.join(getTaskFilesRoot(root), safeId)
  mkdirSync(taskDir, { recursive: true, mode: 0o700 })
  const briefPath = path.join(taskDir, 'brief.md')
  const resultPath = path.join(taskDir, 'result.md')
  atomicWriteFile(briefPath, briefText.endsWith('\n') ? briefText : `${briefText}\n`, 0o600)
  return { taskDir, briefPath, resultPath }
}

export function checkResultDone(resultPath: string): { done: boolean; lastLine: string } {
  if (!resultPath || !existsSync(resultPath)) {
    return { done: false, lastLine: '' }
  }
  try {
    const stat = statSync(resultPath)
    if (!stat.isFile()) return { done: false, lastLine: '' }
    const tailBytes = 4096
    let text = ''
    if (stat.size > tailBytes) {
      const fd = openSync(resultPath, 'r')
      try {
        const buf = Buffer.alloc(tailBytes)
        const bytesRead = readSync(fd, buf, 0, tailBytes, stat.size - tailBytes)
        text = buf.subarray(0, bytesRead).toString('utf8')
      } finally {
        closeSync(fd)
      }
    } else {
      text = readFileSync(resultPath, 'utf8')
    }
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    if (lines.length === 0) return { done: false, lastLine: '' }
    const last = lines[lines.length - 1]
    const cleaned = last.replace(/^[`*_ \t\r]+|[`*_ \t\r]+$/g, '')
    return { done: cleaned === 'DONE', lastLine: last.slice(0, 80) }
  } catch {
    return { done: false, lastLine: '' }
  }
}

export function readResultText(resultPath: string): string {
  if (!resultPath || !existsSync(resultPath)) return ''
  try {
    return readFileSync(resultPath, 'utf8')
  } catch {
    return ''
  }
}

export function readResultPreview(resultPath: string, maxChars = 4000, language: BridgeLanguage = 'zh'): string {
  if (!resultPath || !existsSync(resultPath)) return ''
  const cut = `\n\n${reasonText(language).previewCut}`
  try {
    const stat = statSync(resultPath)
    if (!stat.isFile() || stat.size === 0) return ''
    const headBytes = maxChars * 4 + 256
    if (stat.size <= headBytes) {
      const text = readFileSync(resultPath, 'utf8')
      if (text.length <= maxChars) return text
      return `${text.slice(0, maxChars)}${cut}`
    }
    const fd = openSync(resultPath, 'r')
    try {
      const buf = Buffer.alloc(headBytes)
      const bytesRead = readSync(fd, buf, 0, headBytes, 0)
      const decoder = new StringDecoder('utf8')
      const text = decoder.write(buf.subarray(0, bytesRead))
      if (text.length <= maxChars) return `${text}${cut}`
      return `${text.slice(0, maxChars)}${cut}`
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
}

export function getFileMtimeMs(filePath: string): number {
  if (!filePath || !existsSync(filePath)) return 0
  try {
    return statSync(filePath).mtimeMs
  } catch {
    return 0
  }
}

export function buildAppInitialPrompt(
  projectDir: string,
  mountDir: string | null,
  taskId: string,
): string {
  const proj = path.resolve(projectDir)
  const mount = mountDir ? path.resolve(mountDir) : proj
  const relDir = mount === proj ? '' : path.relative(mount, proj)
  const relTask = relDir ? `${relDir}/${HANDOFF_DIR_NAME}/${taskId}` : `${HANDOFF_DIR_NAME}/${taskId}`
  if (!relDir) {
    return [
      `读 ${relTask}/brief.md 照做（工作目录 ${proj}）。`,
      `请分批把进展与最终结果写入同目录 ${relTask}/result.md，每做完一项追加，`,
      `全部完成后最后一行单独写 DONE（未完成不要写 DONE）。`,
      `（独立新任务：忽略本对话此前历史消息，仅按本次 brief.md 执行。）`,
    ].join('')
  }
  return [
    `项目工作目录是 ${relDir}（绝对路径 ${proj}），仅在该目录内读写。`,
    `读 ${relTask}/brief.md 照做，分批把进展与最终结果写入 ${relTask}/result.md，`,
    `全部完成后最后一行单独写 DONE（未完成不要写 DONE）。`,
    `（独立新任务：忽略本对话此前历史消息，仅按本次 brief.md 执行。）`,
  ].join('')
}

export function buildAppFollowupPrompt(
  projectDir: string,
  mountDir: string | null,
  taskId: string,
  followupBriefPath: string,
  followupResultPath: string,
): string {
  const proj = path.resolve(projectDir)
  const mount = mountDir ? path.resolve(mountDir) : proj
  const relBrief = path.relative(mount, followupBriefPath)
  const relResult = path.relative(mount, followupResultPath)
  return [
    `【追问】沿用本对话上下文（任务 ${taskId}，工作目录 ${proj}）。`,
    `读 ${relBrief} 照做，把本次追问的结果分批写入 ${relResult}，`,
    `全部完成后最后一行单独写 DONE（未完成不要写 DONE）。`,
  ].join('')
}

export function buildWebInitialPrompt(briefText: string): string {
  return [
    briefText.trim(),
    '',
    '请直接给出结构清晰、可直接落地的回复（与任务书使用同一语言，纯文本/Markdown，不需要操作本地文件）。',
  ].join('\n')
}

/** `isFinished`: the round before has ended with its answer. If not, what is quoted may be no more than an opening. */
export function buildWebFollowupPrompt(
  prevTitle: string,
  prevResultText: string,
  followupText: string,
  isFinished: boolean,
  maxContextChars = 4000,
): string {
  const ctxRaw = prevResultText.trim()
  const ctx =
    ctxRaw.length > maxContextChars
      ? `${ctxRaw.slice(0, maxContextChars)}\n…（前文已截断）`
      : ctxRaw
  if (!ctx) {
    return [
      `# [追问] ${prevTitle}`,
      '',
      `追问要求：${followupText.trim()}`,
      '',
      '请直接给出结构清晰、可直接落地的回复（与任务书使用同一语言，纯文本/Markdown，不需要操作本地文件）。',
    ].join('\n')
  }
  const name = isFinished ? '前序结论' : '前序内容'
  return [
    `# [追问] ${prevTitle}`,
    '',
    isFinished
      ? '以下是前序对话的已确认结论（新开独立会话承接上下文）：'
      : '上一轮没有写完，以下是到那时写到的部分，可能不完整（新开独立会话承接上下文）：',
    `> 任务：${prevTitle}`,
    '',
    `--- ${name} ---`,
    ctx,
    `--- ${name}结束 ---`,
    '',
    `基于以上内容继续回答：${followupText.trim()}`,
    '',
    '请直接给出结构清晰、可直接落地的回复（与任务书使用同一语言，纯文本/Markdown，不需要操作本地文件）。',
  ].join('\n')
}
