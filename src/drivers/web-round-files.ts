import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { atomicWriteJson } from '../core/config.ts'
import type { WebTab } from '../core/types.ts'
import type { WebEnding } from './driver.ts'

/** With the tab the round was sent from. */
export interface WebBaselineState extends WebTab {
  /** The number of its conversation, as soon as that is known. The user may open others in the tab. */
  conversation?: string
  /** Without this one and the next, 0.3.1 does not take the file for one. Its pollers may go on after an update. */
  prevCount: number
  prevLastText: string
  promptFirstLine?: string
  promptLastLine?: string
  promptSnippet?: string
  promptNorm?: string
  prevBlockSignatures?: string[]
  /**
   * How the round had ended at the last look that could be had, and with what text. Up to 0.3.1 there was a
   * `lastSeenText`, which was also kept while Gemini was at work.
   */
  ending?: { how: WebEnding; text: string }
  unreachableStreak?: number
}

export interface PromptAnchor {
  promptFirstLine: string
  promptLastLine: string
  promptSnippet: string
  promptNorm: string
}

export function makePromptAnchor(prompt: string): PromptAnchor {
  const norm = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 2000)
  const lines = String(prompt || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s]+/, '').replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0)
  const first = (lines[0] ?? norm).slice(0, 64)
  const last = (lines[lines.length - 1] ?? first).slice(0, 64)
  return {
    promptFirstLine: first,
    promptLastLine: last,
    promptSnippet: norm.slice(0, 64),
    promptNorm: norm,
  }
}

export function getBaselinePath(resultPath: string): string {
  return path.join(path.dirname(resultPath), '.web-baseline.json')
}

export function getStagePath(resultPath: string): string {
  return path.join(path.dirname(resultPath), '.web-stage.json')
}

export function saveBaseline(resultPath: string, state: WebBaselineState): void {
  try {
    atomicWriteJson(getBaselinePath(resultPath), state, 0o600)
  } catch {
    // non-fatal best effort
  }
}

/** What the script that sends a round leaves about it right before that: its tab, and its question. */
export type WebStage = WebTab & Partial<PromptAnchor>

export function loadStage(resultPath: string): WebStage | null {
  try {
    return JSON.parse(readFileSync(getStagePath(resultPath), 'utf8')) as WebStage
  } catch {
    return null
  }
}

export function loadBaseline(resultPath: string): WebBaselineState | null {
  try {
    const p = getBaselinePath(resultPath)
    if (!existsSync(p)) return null
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Partial<WebBaselineState>
    if (typeof raw.prevCount === 'number' && typeof raw.prevLastText === 'string') {
      const state: WebBaselineState = {
        prevCount: raw.prevCount,
        prevLastText: raw.prevLastText,
      }
      if (typeof raw.pageLabel === 'string') state.pageLabel = raw.pageLabel
      if (typeof raw.spaceId === 'number') state.spaceId = raw.spaceId
      if (typeof raw.conversation === 'string') state.conversation = raw.conversation
      if (typeof raw.promptFirstLine === 'string') state.promptFirstLine = raw.promptFirstLine
      if (typeof raw.promptLastLine === 'string') state.promptLastLine = raw.promptLastLine
      if (typeof raw.promptSnippet === 'string') state.promptSnippet = raw.promptSnippet
      if (typeof raw.promptNorm === 'string') state.promptNorm = raw.promptNorm
      if (Array.isArray(raw.prevBlockSignatures)) {
        state.prevBlockSignatures = raw.prevBlockSignatures.filter((s): s is string => typeof s === 'string')
      }
      if (typeof raw.ending?.text === 'string') state.ending = raw.ending
      if (typeof raw.unreachableStreak === 'number' && Number.isFinite(raw.unreachableStreak)) {
        state.unreachableStreak = raw.unreachableStreak
      }
      return state
    }
    return null
  } catch {
    return null
  }
}
