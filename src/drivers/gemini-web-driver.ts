import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { atomicWriteJson } from '../core/config.ts'
import { t, type BridgeLanguage } from '../core/i18n.ts'
import { resolveEgoBrowserBin } from '../core/paths.ts'
import { reasonText, type ReasonText } from '../core/reasons.ts'
import {
  getWebModelMenuKeywords,
  WEB_THINKING_MENU_LABELS,
  type GeminiModel,
  type ThinkingLevel,
  type WebMode,
} from '../core/model-tier.ts'
import type { SlotRecord, WebTab } from '../core/types.ts'
import type { StopOutcome, WebDispatchInput, WebDispatchOutput, WebDriver, WebPollOutput } from './driver.ts'

export interface EgoCommandResult {
  ok: boolean
  stdout: string
  stderr: string
  /** false: ego-browser could not be started, so no part of the script ran. */
  started?: boolean
}

export interface EgoCommandRunner {
  runScript(script: string, serverName: string, timeoutMs: number): Promise<EgoCommandResult>
}

/** With the tab the round was sent from. */
export interface WebBaselineState extends WebTab {
  /** The number of its conversation, as soon as that is known. The user may open others in the tab. */
  conversation?: string
  prevCount: number
  prevLastText: string
  promptFirstLine?: string
  promptLastLine?: string
  promptSnippet?: string
  promptNorm?: string
  prevBlockSignatures?: string[]
  /**
   * The reply, if the last look that could be had found it written. Empty if Gemini has given up without a word. Up to
   * 0.3.1 there was a `lastSeenText`, which was also kept while Gemini was at work.
   */
  writtenText?: string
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

function getBaselinePath(resultPath: string): string {
  return path.join(path.dirname(resultPath), '.web-baseline.json')
}

function getStagePath(resultPath: string): string {
  return path.join(path.dirname(resultPath), '.web-stage.json')
}

function saveBaseline(resultPath: string, state: WebBaselineState): void {
  try {
    atomicWriteJson(getBaselinePath(resultPath), state, 0o600)
  } catch {
    // non-fatal best effort
  }
}

/** What the script that sends a round leaves about it right before that: its tab, and its question. */
type WebStage = WebTab & Partial<PromptAnchor>

function loadStage(resultPath: string): WebStage | null {
  try {
    return JSON.parse(readFileSync(getStagePath(resultPath), 'utf8')) as WebStage
  } catch {
    return null
  }
}

function loadBaseline(resultPath: string): WebBaselineState | null {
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
      if (typeof raw.writtenText === 'string') state.writtenText = raw.writtenText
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

export class DefaultEgoRunner implements EgoCommandRunner {
  private readonly language: () => BridgeLanguage

  constructor(language: () => BridgeLanguage = () => 'zh') {
    this.language = language
  }

  runScript(script: string, serverName: string, timeoutMs: number): Promise<EgoCommandResult> {
    return new Promise((resolve) => {
      const args: string[] = []
      if (serverName.trim()) {
        args.push(`--ego-server-name=${serverName.trim()}`)
      }
      args.push('nodejs')

      const child = spawn(resolveEgoBrowserBin(), args, {
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdin.on('error', () => {
        // ignore EPIPE if ego-browser exits before stdin finishes draining
      })

      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill('SIGTERM')
        resolve({ ok: false, stdout, stderr: `${stderr}\n${reasonText(this.language()).webTimedOut}` })
      }, timeoutMs)

      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('error', (err: NodeJS.ErrnoException) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        // ENOENT: there is no ego-browser to start, so no script ran and the user needs ego lite.
        const stderr = err.code === 'ENOENT' ? t(this.language()).egoBrowserMissing : err.message
        resolve({ ok: false, stdout, stderr, started: child.pid !== undefined })
      })
      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok: code === 0, stdout, stderr })
      })

      child.stdin.write(script)
      child.stdin.end()
    })
  }
}

const RESULT_MARKER = '__GEMINI_BRIDGE_JSON__:'

export function parseEgoJsonResult<T>(output: string): T | null {
  const lines = output.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    const idx = line.indexOf(RESULT_MARKER)
    if (idx !== -1) {
      const payload = line.slice(idx + RESULT_MARKER.length).trim()
      try {
        return JSON.parse(payload) as T
      } catch {
        return null
      }
    }
  }
  return null
}

function parseEgoFromStreams<T>(stdout: string, stderr: string): T | null {
  // ego-browser nodejs emits console.log lines on stderr in some builds.
  return parseEgoJsonResult<T>(stdout) ?? parseEgoJsonResult<T>(stderr)
}

export function cleanAppliedModeLabel(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const stripIcons = (s: string) =>
    s
      .replace(/\b(?:keyboard_arrow_down|keyboard_arrow_right|expand_more|arrow_drop_down|check_small|check)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed) return null
  const zhMatch = collapsed.match(/当前模式为\s*[“"「『]?([^”"」』]+)[”"」』]?/)
  if (zhMatch && zhMatch[1]?.trim()) {
    return stripIcons(zhMatch[1]) || null
  }
  const twMatch = collapsed.match(/目前為\s*[“"「『]?([^”"」』]+?)[”"」』]?(?:\s*模式)?(?:$|[，,。])/)
  if (twMatch && twMatch[1]?.trim()) {
    return stripIcons(twMatch[1]) || null
  }
  const selectedMatch = collapsed.match(/(?:已选模型|已選模型|Selected model)\s*[：:]\s*(.+)$/i)
  if (selectedMatch && selectedMatch[1]?.trim()) {
    return stripIcons(selectedMatch[1]) || null
  }
  const enMatch = collapsed.match(/current mode is\s*[“"']?([^”"']+)[”"']?/i)
  if (enMatch && enMatch[1]?.trim()) {
    return stripIcons(enMatch[1]) || null
  }
  const stripped = stripIcons(
    collapsed.replace(/^(?:打开模式选择器|開啟模式挑選器|Open mode picker)[，,：:\s-]*/i, ''),
  )
  return stripped || null
}

// Self-contained serializer injected into ego-browser page.evaluate via .toString().
// Keep body free of external helpers and TypeScript-only expressions.
export function serializeGeminiMessageElement(root: any): string {
  if (!root) return ''
  var skippedAny = false
  function isSkippedElement(el: any) {
    var tag = (el.tagName || '').toUpperCase()
    if (
      tag === 'BUTTON' ||
      tag === 'SVG' ||
      tag === 'MAT-ICON' ||
      tag === 'SCRIPT' ||
      tag === 'STYLE' ||
      tag === 'NOSCRIPT'
    ) {
      return true
    }
    if (typeof el.getAttribute === 'function') {
      var role = String(el.getAttribute('role') || '').toLowerCase()
      if (
        role === 'toolbar' ||
        role === 'button' ||
        role === 'menu' ||
        role === 'menubar' ||
        role === 'tablist'
      ) {
        return true
      }
      var dtid = String(el.getAttribute('data-testid') || el.getAttribute('data-test-id') || '')
      if (
        dtid &&
        /(?:turn-actions|action-bar|copy-button|edit-button|actions-menu|user-query)$/i.test(dtid)
      ) {
        return true
      }
    }
    var cls = typeof el.className === 'string' ? el.className : ''
    if (
      cls &&
      /(?:^|\s)(?:code-block-decoration|table-footer|export-sheets-button|copy-button|buttons|action-buttons|response-container-footer)(?:\s|$)/i.test(
        cls,
      )
    ) {
      return true
    }
    return false
  }

  function makeFence(text: any) {
    var longest = 2
    var matches = String(text || '').match(/`+/g)
    if (matches) {
      for (var i = 0; i < matches.length; i += 1) {
        if (matches[i].length > longest) longest = matches[i].length
      }
    }
    var fence = ''
    for (var j = 0; j < longest + 1; j += 1) fence += '`'
    return fence
  }

  function renderCodeBlock(el: any) {
    var codeEl = el.querySelector ? el.querySelector('pre code') || el.querySelector('code') : null
    var preEl = el.querySelector ? el.querySelector('pre') : null
    var lang = ''
    var codeCls = codeEl && typeof codeEl.className === 'string' ? codeEl.className : ''
    var langMatch = codeCls.match(/language-([a-z0-9_+#.-]+)/i)
    if (langMatch && langMatch[1]) {
      lang = langMatch[1].toLowerCase()
    } else if (el.querySelector) {
      var labelEl = el.querySelector('.code-block-decoration span, .code-block-decoration')
      if (labelEl && labelEl.textContent) {
        var firstWord = String(labelEl.textContent).trim().split(/\s+/)[0] || ''
        lang = firstWord.toLowerCase().replace(/[^a-z0-9_+#.-]/g, '')
      }
    }
    var rawCode = String((codeEl || preEl || el).textContent || '').replace(/\r\n/g, '\n')
    if (rawCode.endsWith('\n')) rawCode = rawCode.slice(0, -1)
    var fence = makeFence(rawCode)
    return '\n\n' + fence + lang + '\n' + rawCode + '\n' + fence + '\n\n'
  }

  function escapeCell(text: any) {
    return String(text || '')
      .trim()
      .replace(/\r?\n+/g, '<br>')
      .replace(/\|/g, '\\|')
  }

  function renderTableBlock(el: any) {
    var tag = (el.tagName || '').toUpperCase()
    var table = tag === 'TABLE' ? el : el.querySelector ? el.querySelector('table') : null
    if (!table) return renderChildren(el, 0)
    var rows: any[] = []
    var theadRows = table.querySelectorAll ? Array.from(table.querySelectorAll('thead tr')) : []
    var tbodyRows = table.querySelectorAll ? Array.from(table.querySelectorAll('tbody tr')) : []
    var allTr =
      theadRows.length > 0 || tbodyRows.length > 0
        ? theadRows.concat(tbodyRows)
        : table.querySelectorAll
          ? Array.from(table.querySelectorAll('tr'))
          : []
    var maxCols = 0
    for (var r = 0; r < allTr.length; r += 1) {
      var tr: any = allTr[r]
      var cellEls = tr.querySelectorAll ? Array.from(tr.querySelectorAll('th, td')) : []
      var cells: string[] = []
      for (var c = 0; c < cellEls.length; c += 1) {
        cells.push(escapeCell(renderChildren(cellEls[c], 0)))
      }
      if (cells.length > maxCols) maxCols = cells.length
      if (cells.length > 0) rows.push(cells)
    }
    if (rows.length === 0 || maxCols === 0) return ''
    for (var i = 0; i < rows.length; i += 1) {
      while (rows[i].length < maxCols) rows[i].push('')
    }
    var lines = []
    lines.push('| ' + rows[0].join(' | ') + ' |')
    var sep = []
    for (var s = 0; s < maxCols; s += 1) sep.push('---')
    lines.push('| ' + sep.join(' | ') + ' |')
    for (var b = 1; b < rows.length; b += 1) {
      lines.push('| ' + rows[b].join(' | ') + ' |')
    }
    return '\n\n' + lines.join('\n') + '\n\n'
  }

  function renderInlineCode(text: any) {
    var content = String(text || '')
    var longest = 0
    var matches = content.match(/`+/g)
    if (matches) {
      for (var i = 0; i < matches.length; i += 1) {
        if (matches[i].length > longest) longest = matches[i].length
      }
    }
    var tick = ''
    for (var j = 0; j < longest + 1; j += 1) tick += '`'
    var padded =
      content.startsWith('`') || content.endsWith('`') ? ' ' + content + ' ' : content
    return tick + padded + tick
  }

  function renderList(el: any, ordered: any, depth: any): string {
    var items: string[] = []
    var children = el.childNodes ? Array.from(el.childNodes) : []
    var idx = 1
    var indent = ''
    for (var d = 0; d < depth; d += 1) indent += '  '
    for (var i = 0; i < children.length; i += 1) {
      var child: any = children[i]
      if (!child || child.nodeType !== 1) continue
      var cTag = (child.tagName || '').toUpperCase()
      if (cTag !== 'LI') continue
      var marker = ordered ? idx + '. ' : '- '
      idx += 1
      var body: string = renderListItem(child, depth + 1)
      if (body.length > 0) {
        items.push(indent + marker + body)
      }
    }
    if (items.length === 0) return ''
    return (depth === 0 ? '\n\n' : '\n') + items.join('\n') + (depth === 0 ? '\n\n' : '')
  }

  function renderListItem(li: any, nextDepth: any): string {
    var inlineParts = []
    var subBlocks = []
    var children = li.childNodes ? Array.from(li.childNodes) : []
    for (var i = 0; i < children.length; i += 1) {
      var child: any = children[i]
      if (!child) continue
      if (child.nodeType === 1) {
        var cTag = (child.tagName || '').toUpperCase()
        if (cTag === 'UL' || cTag === 'OL') {
          subBlocks.push(renderList(child, cTag === 'OL', nextDepth).replace(/^\n+|\n+$/g, ''))
          continue
        }
        if (cTag === 'CODE-BLOCK' || cTag === 'PRE' || cTag === 'TABLE-BLOCK' || cTag === 'TABLE') {
          subBlocks.push(renderNode(child, nextDepth).trim())
          continue
        }
      }
      inlineParts.push(renderNode(child, nextDepth))
    }
    var head = inlineParts
      .join('')
      .replace(/[ \t]*\n+[ \t]*/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
    if (subBlocks.length === 0) return head
    return head + '\n' + subBlocks.join('\n')
  }

  function renderChildren(el: any, depth: any) {
    var children = el.childNodes ? Array.from(el.childNodes) : []
    var hasContent = false
    for (var j = 0; j < children.length; j += 1) {
      var ch: any = children[j]
      if (!ch) continue
      if (ch.nodeType === 1 || (ch.nodeType === 3 && String(ch.nodeValue || '').trim().length > 0)) {
        hasContent = true
        break
      }
    }
    if (!hasContent && el.shadowRoot && el.shadowRoot.childNodes) {
      children = Array.from(el.shadowRoot.childNodes)
    }
    var out = ''
    for (var i = 0; i < children.length; i += 1) {
      out += renderNode(children[i], depth)
    }
    return out
  }

  function renderNode(node: any, depth: any): string {
    if (!node) return ''
    if (node.nodeType === 3) {
      return String(node.nodeValue || '').replace(/\r\n/g, '\n')
    }
    if (node.nodeType !== 1) return ''
    if (isSkippedElement(node)) {
      skippedAny = true
      return ''
    }
    var tag = (node.tagName || '').toUpperCase()
    if (tag === 'CODE-BLOCK' || tag === 'PRE') {
      return renderCodeBlock(node)
    }
    if (tag === 'TABLE-BLOCK' || tag === 'TABLE') {
      return renderTableBlock(node)
    }
    if (tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4' || tag === 'H5' || tag === 'H6') {
      var level = Number(tag.slice(1))
      var hashes = ''
      for (var h = 0; h < level; h += 1) hashes += '#'
      var headingText = renderChildren(node, depth).trim()
      return headingText ? '\n\n' + hashes + ' ' + headingText + '\n\n' : ''
    }
    if (tag === 'P') {
      var pText = renderChildren(node, depth).trim()
      return pText ? '\n\n' + pText + '\n\n' : ''
    }
    if (tag === 'BR') return '\n'
    if (tag === 'HR') return '\n\n---\n\n'
    if (tag === 'BLOCKQUOTE') {
      var qText = renderChildren(node, depth).trim()
      if (!qText) return ''
      return (
        '\n\n' +
        qText
          .split('\n')
          .map(function (line) {
            return line.trim().length > 0 ? '> ' + line : '>'
          })
          .join('\n') +
        '\n\n'
      )
    }
    if (tag === 'UL') return renderList(node, false, depth)
    if (tag === 'OL') return renderList(node, true, depth)
    if (tag === 'STRONG' || tag === 'B') {
      var bText = renderChildren(node, depth)
      return bText.trim() ? '**' + bText.trim() + '**' : bText
    }
    if (tag === 'EM' || tag === 'I') {
      var iText = renderChildren(node, depth)
      return iText.trim() ? '*' + iText.trim() + '*' : iText
    }
    if (tag === 'DEL' || tag === 'S') {
      var sText = renderChildren(node, depth)
      return sText.trim() ? '~~' + sText.trim() + '~~' : sText
    }
    if (tag === 'CODE') {
      return renderInlineCode(node.textContent || '')
    }
    if (tag === 'A') {
      var aText = renderChildren(node, depth).trim()
      var href = node.getAttribute ? String(node.getAttribute('href') || '').trim() : ''
      if (href && /^https?:\/\//i.test(href) && aText && aText !== href) {
        return '[' + aText + '](' + href + ')'
      }
      return aText || href
    }
    return renderChildren(node, depth)
  }

  var raw = renderNode(root, 0).replace(/\r\n/g, '\n')
  var lines = raw.split('\n')
  var cleaned: string[] = []
  var inFence = false
  var fenceMark = ''
  var blankCount = 0
  for (var k = 0; k < lines.length; k += 1) {
    var line = lines[k]
    var trimmed = line.trim()
    if (!inFence) {
      var openMatch = trimmed.match(/^(`{3,})/)
      if (openMatch) {
        inFence = true
        fenceMark = openMatch[1]
        blankCount = 0
        cleaned.push(line)
        continue
      }
      if (trimmed.length === 0) {
        blankCount += 1
        if (blankCount <= 1) cleaned.push('')
      } else {
        blankCount = 0
        cleaned.push(line.replace(/[ \t]+$/, ''))
      }
    } else {
      cleaned.push(line)
      if (trimmed.startsWith(fenceMark) && trimmed.replace(/`/g, '').length === 0) {
        inFence = false
        fenceMark = ''
      }
    }
  }
  var result = cleaned.join('\n').trim()
  if (!result && !skippedAny) {
    return String(root.innerText || root.textContent || '').trim()
  }
  return result
}

// Self-contained structural page inspector injected into ego-browser page.evaluate via .toString().
// Keep body free of external helpers and non-erasable TypeScript syntax.
export function inspectGeminiWebPage(doc: any, options?: any): any {
  var opts = options || {}
  var markTargets = Boolean(opts.markTargets)
  // An open dialog marks the page behind it as hidden, but only for screen readers. With this, what is there counts.
  var behindDialog = Boolean(opts.behindDialog)
  var skipTags: any = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 }

  function getAttr(el: any, name: any): string {
    if (!el || typeof el.getAttribute !== 'function') return ''
    var val = el.getAttribute(name)
    return val == null ? '' : String(val)
  }

  function getTag(el: any): string {
    return el && el.tagName ? String(el.tagName).toUpperCase() : ''
  }

  function getParent(el: any): any {
    if (!el) return null
    if (el.parentElement) return el.parentElement
    if (el.parentNode && el.parentNode.nodeType === 1) return el.parentNode
    if (typeof el.getRootNode === 'function') {
      var root = el.getRootNode()
      if (root && root.host) return root.host
    }
    return null
  }

  function isInShadow(el: any): boolean {
    var cur = el
    while (cur) {
      if (typeof cur.getRootNode === 'function') {
        var root = cur.getRootNode()
        if (root && root.host) return true
      }
      cur = cur.parentElement || (cur.parentNode && cur.parentNode.nodeType === 1 ? cur.parentNode : null)
    }
    return false
  }

  function getChildren(node: any): any[] {
    if (!node) return []
    if (node.children) return Array.from(node.children)
    if (node.childNodes) {
      var list = Array.from(node.childNodes)
      var out: any[] = []
      for (var i = 0; i < list.length; i += 1) {
        var ch: any = list[i]
        if (ch && ch.nodeType === 1) out.push(ch)
      }
      return out
    }
    return []
  }

  function deepElements(root: any): any[] {
    var out: any[] = []
    if (!root) return out
    var stack: any[] = [root]
    var visited: any[] = []
    while (stack.length > 0) {
      var cur = stack.pop()
      if (!cur) continue
      if (visited.indexOf(cur) !== -1) continue
      visited.push(cur)
      var isElem = cur.nodeType === 1 || Boolean(cur.tagName)
      if (isElem) {
        if (skipTags[getTag(cur)]) continue
        out.push(cur)
      }
      var kids: any[] = []
      if (cur.shadowRoot) {
        var sk = getChildren(cur.shadowRoot)
        for (var s = 0; s < sk.length; s += 1) kids.push(sk[s])
      }
      var lk = getChildren(cur)
      for (var k = 0; k < lk.length; k += 1) kids.push(lk[k])
      for (var r = kids.length - 1; r >= 0; r -= 1) stack.push(kids[r])
    }
    return out
  }

  function containsDeep(container: any, target: any): boolean {
    if (!container || !target) return false
    var cur = target
    var guard = 0
    while (cur && guard < 80) {
      if (cur === container) return true
      cur = getParent(cur)
      guard += 1
    }
    return false
  }

  function hasAncestorMatch(el: any, fn: any): boolean {
    var cur = getParent(el)
    var guard = 0
    while (cur && guard < 60) {
      if (fn(cur)) return true
      cur = getParent(cur)
      guard += 1
    }
    return false
  }

  function isVisible(el: any, minW: any, minH: any): boolean {
    if (!el) return false
    var cur = el
    var guard = 0
    var view = doc && doc.defaultView ? doc.defaultView : null
    while (cur && guard < 60) {
      if (cur.hidden) return false
      if (getAttr(cur, 'aria-hidden') === 'true' && !(behindDialog && getParent(cur) === rootNode)) return false
      if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden')) return false
      if (view && typeof view.getComputedStyle === 'function') {
        try {
          var cs = view.getComputedStyle(cur)
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false
        } catch (err) {
          // ignore computed style errors
        }
      }
      cur = getParent(cur)
      guard += 1
    }
    if (typeof el.getBoundingClientRect === 'function') {
      try {
        var rect = el.getBoundingClientRect()
        if (rect && typeof rect.width === 'number' && typeof rect.height === 'number') {
          if (rect.width < minW || rect.height < minH) return false
        }
      } catch (err) {
        // ignore rect errors
      }
    }
    return true
  }

  function getLabel(el: any): string {
    var parts = [
      getAttr(el, 'aria-label'),
      getAttr(el, 'placeholder'),
      getAttr(el, 'data-placeholder'),
      getAttr(el, 'title'),
    ]
    var joined = parts.join(' ').replace(/\s+/g, ' ').trim()
    return joined
  }

  function getText(el: any): string {
    if (!el) return ''
    return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
  }

  function isDisabled(el: any): boolean {
    if (!el) return true
    if (el.disabled) return true
    if (getAttr(el, 'aria-disabled') === 'true') return true
    return false
  }

  function isButtonLike(el: any): boolean {
    var tag = getTag(el)
    var role = getAttr(el, 'role').toLowerCase()
    return tag === 'BUTTON' || role === 'button'
  }

  function isMainOrBody(el: any): boolean {
    var tag = getTag(el)
    var role = getAttr(el, 'role').toLowerCase()
    return !el || tag === 'MAIN' || tag === 'BODY' || tag === 'HTML' || role === 'main'
  }

  function isSidebarNode(el: any): boolean {
    if (!el) return false
    var t = getTag(el)
    if (t === 'BARD-SIDENAV' || t === 'SIDE-NAVIGATION' || t === 'NAV' || t === 'ASIDE') return true
    var r = getAttr(el, 'role').toLowerCase()
    if (r === 'navigation' || r === 'complementary') return true
    var dt = (getAttr(el, 'data-test-id') || getAttr(el, 'data-testid')).toLowerCase()
    if (
      dt === 'side-nav' ||
      dt === 'bard-sidenav' ||
      dt === 'chat-history' ||
      dt === 'conversation' ||
      dt === 'side-nav-close-button' ||
      dt === 'side-nav-sparkle-button' ||
      dt === 'new-chat-button' ||
      dt === 'actions-menu-button'
    ) {
      return true
    }
    return false
  }

  var rootNode = doc && doc.body ? doc.body : doc
  var allEls = deepElements(rootNode)

  if (markTargets) {
    var markAttrs = ['data-gb-composer', 'data-gb-send', 'data-gb-picker', 'data-gb-task', 'data-gb-stop']
    for (var mi = 0; mi < allEls.length; mi += 1) {
      var mEl = allEls[mi]
      if (typeof mEl.removeAttribute === 'function') {
        for (var ma = 0; ma < markAttrs.length; ma += 1) {
          if (getAttr(mEl, markAttrs[ma])) mEl.removeAttribute(markAttrs[ma])
        }
      }
    }
  }

  var mainEl: any = null
  for (var i = 0; i < allEls.length; i += 1) {
    var tag0 = getTag(allEls[i])
    var role0 = getAttr(allEls[i], 'role').toLowerCase()
    if (tag0 === 'MAIN' || role0 === 'main') {
      mainEl = allEls[i]
      break
    }
  }
  var mainScope = mainEl || rootNode
  var innerHeight = doc && doc.defaultView && doc.defaultView.innerHeight ? doc.defaultView.innerHeight : 0

  var promptLabelRe = /为\s*Gemini\s*输入提示|請輸入\s*Gemini\s*提示詞|问问\s*Gemini|問問\s*Gemini|描述任务|描述任務|接下来做什么|Enter a prompt|Ask Gemini|Describe a task|Message Gemini/i
  var searchOnlyRe = /^(?:search|搜索|查找)(?:\s|$)/i
  var composer: any = null
  var bestScore = -1

  for (var ci = 0; ci < allEls.length; ci += 1) {
    var cand = allEls[ci]
    var cTag = getTag(cand)
    var cRole = getAttr(cand, 'role').toLowerCase()
    var ce = getAttr(cand, 'contenteditable')
    var hasCe = typeof cand.hasAttribute === 'function' ? cand.hasAttribute('contenteditable') : ce !== ''
    var isEditable =
      cTag === 'TEXTAREA' ||
      cRole === 'textbox' ||
      (hasCe && (ce === '' || ce.toLowerCase() === 'true' || ce.toLowerCase() === 'plaintext-only'))
    if (!isEditable) continue
    if (ce && ce.toLowerCase() === 'false') continue
    if (cand.disabled || cand.readOnly || getAttr(cand, 'aria-disabled') === 'true' || getAttr(cand, 'aria-readonly') === 'true') continue
    if (getAttr(cand, 'type').toLowerCase() === 'search' || cRole === 'searchbox') continue
    var candLabel = getLabel(cand)
    if (candLabel && searchOnlyRe.test(candLabel) && !promptLabelRe.test(candLabel)) continue
    if (
      hasAncestorMatch(cand, function (a: any) {
        var at = getTag(a)
        var ar = getAttr(a, 'role').toLowerCase()
        return isSidebarNode(a) || at === 'HEADER' || ar === 'banner' || ar === 'dialog' || ar === 'menu' || ar === 'listbox' || ar === 'search'
      }) ||
      isSidebarNode(cand)
    ) {
      continue
    }
    if (!isVisible(cand, 40, 16)) continue

    var score = 10
    if (
      (mainEl && containsDeep(mainEl, cand)) ||
      hasAncestorMatch(cand, function (a: any) {
        return getTag(a) === 'FORM' || getTag(a) === 'MAIN' || getAttr(a, 'role').toLowerCase() === 'main'
      })
    ) {
      score += 30
    }
    if (typeof cand.getBoundingClientRect === 'function') {
      try {
        var r = cand.getBoundingClientRect()
        if (r && typeof r.width === 'number' && typeof r.height === 'number') {
          if (innerHeight > 0 && r.top + r.height / 2 >= innerHeight * 0.45) score += 20
          score += Math.min(20, Math.floor((r.width * r.height) / 2500))
        }
      } catch (err) {
        // ignore rect errors
      }
    }
    if (candLabel && promptLabelRe.test(candLabel)) score += 25
    var candDtid = (getAttr(cand, 'data-test-id') || getAttr(cand, 'data-testid')).toLowerCase()
    if (candDtid === 'prompt-input') score += 25
    if (score > bestScore) {
      bestScore = score
      composer = cand
    }
  }

  var composerRoot: any = null
  if (composer) {
    var compTextLen = getText(composer).length
    var curRoot = composer
    for (var depth = 0; depth < 5; depth += 1) {
      var parent = getParent(curRoot)
      if (!parent || isMainOrBody(parent)) break
      var pTextLen = getText(parent).length
      var pEls = deepElements(parent)
      var hasRichBlocks = 0
      var hasBtn = false
      for (var pe = 0; pe < pEls.length; pe += 1) {
        var pt = getTag(pEls[pe])
        if (pt === 'P' || pt === 'H1' || pt === 'H2' || pt === 'H3' || pt === 'PRE' || pt === 'TABLE') hasRichBlocks += 1
        if (isButtonLike(pEls[pe])) hasBtn = true
      }
      if (pTextLen > compTextLen + 1200 && hasRichBlocks >= 2) break
      curRoot = parent
      composerRoot = parent
      if (hasBtn && getTag(parent) === 'FORM') break
    }
    if (!composerRoot) composerRoot = getParent(composer) || composer
  }

  var href = doc && doc.location && doc.location.href ? String(doc.location.href) : ''
  var loading = Boolean(doc && doc.readyState && doc.readyState !== 'complete')
  var needsLogin = false
  if (href.indexOf('accounts.google.com') !== -1) {
    needsLogin = true
  } else if (!composer) {
    var signInTextRe = /^(?:登录|立即登录|Sign in|Log in)$/i
    for (var li = 0; li < allEls.length; li += 1) {
      var lEl = allEls[li]
      var lTag = getTag(lEl)
      if (lTag !== 'A' && !isButtonLike(lEl)) continue
      if (!isVisible(lEl, 10, 10)) continue
      var lHref = getAttr(lEl, 'href')
      var lText = getText(lEl)
      var lLabel = getAttr(lEl, 'aria-label').trim()
      // The account picture of somebody who is signed in leads there as well, and may come before the input box.
      var leadsToAccounts = !loading && lTag === 'A' && lHref.indexOf('accounts.google.com') !== -1
      if (leadsToAccounts || signInTextRe.test(lText) || signInTextRe.test(lLabel)) {
        needsLogin = true
        break
      }
    }
  }

  var sendBtn: any = null
  var sendLabelRe = /发送|發送|提交|Send|Submit/i
  var sendDtidRe = /(?:send|submit)/i
  var sendExcludeRe = /停止|Stop|取消|Cancel|麦克风|麥克風|Mic|语音|語音|Voice|上传|上傳|Upload|Attach|附加|添加|Add|^(?:mic|plus|search|side_nav|more_vert|more_horiz|settings|filter_alt|gemini_chat_temp|keyboard_arrow_down)$/i
  if (composerRoot) {
    var rootEls = deepElements(composerRoot)
    var sendFallback: any = null
    var sendFallbackX = -1
    for (var si = 0; si < rootEls.length; si += 1) {
      var sEl = rootEls[si]
      if (!isButtonLike(sEl) || isDisabled(sEl) || !isVisible(sEl, 8, 8)) continue
      var sInfo = (getLabel(sEl) + ' ' + getText(sEl)).trim()
      var sDtid = (getAttr(sEl, 'data-testid') || getAttr(sEl, 'data-test-id')).toLowerCase()
      if (sendExcludeRe.test(sInfo) || sendExcludeRe.test(getText(sEl))) continue
      if ((sInfo && sendLabelRe.test(sInfo)) || (sDtid && sendDtidRe.test(sDtid) && !/stop|cancel/i.test(sDtid))) {
        sendBtn = sEl
        break
      }
      var hasPopup = getAttr(sEl, 'aria-haspopup')
      var hasExp = getAttr(sEl, 'aria-expanded')
      var sType = getAttr(sEl, 'type').toLowerCase()
      if (sType === 'submit') {
        sendFallback = sEl
        sendFallbackX = Number.MAX_SAFE_INTEGER
      } else if (!hasPopup && !hasExp && !/模式|Mode|对话|對話|Chat|任务|任務|Task|自动|自動|Auto|Fast|Flash|Pro|Thinking|思考|Helium|Neon|Carbon/i.test(sInfo)) {
        var rightX = si
        if (typeof sEl.getBoundingClientRect === 'function') {
          try {
            var sr = sEl.getBoundingClientRect()
            if (sr && typeof sr.right === 'number') rightX = sr.right
          } catch (err) {
            // keep index order fallback
          }
        }
        if (rightX >= sendFallbackX) {
          sendFallback = sEl
          sendFallbackX = rightX
        }
      }
    }
    if (!sendBtn) sendBtn = sendFallback
  }
  if (!sendBtn) {
    var mainSendEls = deepElements(mainScope)
    for (var msi = 0; msi < mainSendEls.length; msi += 1) {
      var msEl = mainSendEls[msi]
      if (!isButtonLike(msEl) || isDisabled(msEl) || !isVisible(msEl, 8, 8)) continue
      if (isSidebarNode(msEl) || hasAncestorMatch(msEl, isSidebarNode)) continue
      var msDtid = (getAttr(msEl, 'data-test-id') || getAttr(msEl, 'data-testid')).toLowerCase()
      if (msDtid === 'send-button') {
        sendBtn = msEl
        break
      }
    }
  }

  var pickerBtn: any = null
  var pickerExactRe = /^(?:打开模式选择器|開啟模式挑選器|Open mode picker|已选模型|已選模型|Selected model)/i
  var pickerHintRe = /Gemini|Helium|Neon|Carbon|自动|自動|Auto|Fast|Flash|Thinking|Pro|快速|思考|模式|模型/i
  var profileExcludeRe = /Google\s*账号|Google\s*Account|Google\s*帳戶|头像|avatar|profile|个人资料|设置|Settings/i
  for (var pi0 = 0; pi0 < allEls.length; pi0 += 1) {
    var pEl0 = allEls[pi0]
    if (!isButtonLike(pEl0) || isDisabled(pEl0) || !isVisible(pEl0, 8, 8)) continue
    var pDtid = (getAttr(pEl0, 'data-test-id') || getAttr(pEl0, 'data-testid')).toLowerCase()
    if (isSidebarNode(pEl0) || hasAncestorMatch(pEl0, isSidebarNode)) continue
    if (pDtid === 'bard-mode-menu-button') {
      pickerBtn = pEl0
      break
    }
  }
  if (!pickerBtn) {
    for (var pi = 0; pi < allEls.length; pi += 1) {
      var pEl = allEls[pi]
      if (!isButtonLike(pEl) || isDisabled(pEl) || !isVisible(pEl, 8, 8)) continue
      var pAria = getAttr(pEl, 'aria-label').trim()
      if (pickerExactRe.test(pAria)) {
        pickerBtn = pEl
        break
      }
    }
  }
  if (!pickerBtn) {
    for (var pi2 = 0; pi2 < allEls.length; pi2 += 1) {
      var pEl2 = allEls[pi2]
      if (!isButtonLike(pEl2) || isDisabled(pEl2) || !isVisible(pEl2, 8, 8)) continue
      var pHp = getAttr(pEl2, 'aria-haspopup').toLowerCase()
      if (pHp !== 'menu' && pHp !== 'listbox' && pHp !== 'true') continue
      if (
        isSidebarNode(pEl2) ||
        hasAncestorMatch(pEl2, isSidebarNode)
      ) {
        continue
      }
      var pInfo = (getLabel(pEl2) + ' ' + getText(pEl2)).trim()
      if (!pInfo || profileExcludeRe.test(pInfo)) continue
      if (pickerHintRe.test(pInfo)) {
        pickerBtn = pEl2
        break
      }
    }
  }

  var taskBtn: any = null
  var taskSelected = false
  var taskNameRe = /^(?:任务|Task|Tasks)$/i
  var taskScopes = composerRoot ? [composerRoot, mainScope] : [mainScope]
  for (var tsi = 0; tsi < taskScopes.length && !taskBtn; tsi += 1) {
    var tEls = deepElements(taskScopes[tsi])
    for (var ti = 0; ti < tEls.length; ti += 1) {
      var tEl = tEls[ti]
      var tRole = getAttr(tEl, 'role').toLowerCase()
      if (!isButtonLike(tEl) && tRole !== 'tab' && tRole !== 'radio') continue
      if (!isVisible(tEl, 8, 8)) continue
      if (
        isSidebarNode(tEl) ||
        hasAncestorMatch(tEl, isSidebarNode)
      ) {
        continue
      }
      var tText = getText(tEl)
      var tAria = getAttr(tEl, 'aria-label').trim()
      if (taskNameRe.test(tText) || taskNameRe.test(tAria)) {
        taskBtn = tEl
        taskSelected =
          getAttr(tEl, 'aria-selected') === 'true' ||
          getAttr(tEl, 'aria-pressed') === 'true' ||
          getAttr(tEl, 'aria-checked') === 'true'
        break
      }
    }
  }

  var stopBtn: any = null
  var stopExactRe = /^(?:停止|停止回答|停止生成|Stop|Stop generating|Stop response|Cancel generation|Interrupt)$/i
  var stopAriaRe = /停止回答|停止生成|Stop generating|Stop response|Cancel generation|Interrupt/i
  var stopDtidRe = /(?:^|[-_])(stop|cancel-generation)(?:$|[-_])/i
  var stopLooseRe = /停止|Stop/i
  var stopScopeEls = composerRoot ? deepElements(composerRoot) : []
  for (var sti = 0; sti < stopScopeEls.length; sti += 1) {
    var stEl = stopScopeEls[sti]
    if (!isButtonLike(stEl) || isDisabled(stEl) || !isVisible(stEl, 8, 8)) continue
    var stAria = getAttr(stEl, 'aria-label').trim()
    var stText = getText(stEl)
    var stDtid = (getAttr(stEl, 'data-testid') || getAttr(stEl, 'data-test-id')).toLowerCase()
    if (stopLooseRe.test(stAria) || stopLooseRe.test(stText) || (stDtid && stopDtidRe.test(stDtid))) {
      stopBtn = stEl
      break
    }
  }
  if (!stopBtn) {
    var mainStopEls = deepElements(mainScope)
    for (var sti2 = 0; sti2 < mainStopEls.length; sti2 += 1) {
      var stEl2 = mainStopEls[sti2]
      if (!isButtonLike(stEl2) || isDisabled(stEl2) || !isVisible(stEl2, 8, 8)) continue
      if (
        isSidebarNode(stEl2) ||
        hasAncestorMatch(stEl2, function (a: any) {
          var at = getTag(a)
          return at === 'PRE' || at === 'CODE' || isSidebarNode(a)
        })
      ) {
        continue
      }
      var stAria2 = getAttr(stEl2, 'aria-label').trim()
      var stText2 = getText(stEl2)
      var stDtid2 = (getAttr(stEl2, 'data-testid') || getAttr(stEl2, 'data-test-id')).toLowerCase()
      if (stopAriaRe.test(stAria2) || stopExactRe.test(stAria2) || stopExactRe.test(stText2) || (stDtid2 && stopDtidRe.test(stDtid2))) {
        stopBtn = stEl2
        break
      }
    }
  }

  var busy = Boolean(stopBtn)
  if (!busy) {
    var busyEls = deepElements(mainScope)
    for (var bi = 0; bi < busyEls.length; bi += 1) {
      var bEl = busyEls[bi]
      var bRole = getAttr(bEl, 'role').toLowerCase()
      if ((bRole === 'progressbar' || getAttr(bEl, 'aria-busy') === 'true') && isVisible(bEl, 4, 4)) {
        busy = true
        break
      }
    }
  }

  if (markTargets) {
    if (composer && typeof composer.setAttribute === 'function') composer.setAttribute('data-gb-composer', '1')
    if (sendBtn && typeof sendBtn.setAttribute === 'function') sendBtn.setAttribute('data-gb-send', '1')
    if (pickerBtn && typeof pickerBtn.setAttribute === 'function') pickerBtn.setAttribute('data-gb-picker', '1')
    if (taskBtn && typeof taskBtn.setAttribute === 'function') taskBtn.setAttribute('data-gb-task', '1')
    if (stopBtn && typeof stopBtn.setAttribute === 'function') stopBtn.setAttribute('data-gb-stop', '1')
  }

  var composerText = ''
  if (composer) {
    composerText = String(typeof composer.value === 'string' ? composer.value : composer.innerText || composer.textContent || '').trim()
  }

  return {
    loading: loading,
    needsLogin: needsLogin,
    composerFound: Boolean(composer),
    composerInShadow: composer ? isInShadow(composer) : false,
    composerLabel: composer ? getLabel(composer) : '',
    composerText: composerText,
    sendFound: Boolean(sendBtn),
    sendInShadow: sendBtn ? isInShadow(sendBtn) : false,
    pickerFound: Boolean(pickerBtn),
    pickerInShadow: pickerBtn ? isInShadow(pickerBtn) : false,
    pickerLabel: pickerBtn ? (getText(pickerBtn) || getAttr(pickerBtn, 'aria-label')) : '',
    taskFound: Boolean(taskBtn),
    taskInShadow: taskBtn ? isInShadow(taskBtn) : false,
    taskSelected: taskSelected,
    stopFound: Boolean(stopBtn),
    busy: busy,
    url: href,
  }
}

// Self-contained baseline snapshotter injected into ego-browser page.evaluate via .toString().
export function captureGeminiWebBaseline(doc: any, serializeFn?: any): any {
  var skipTags: any = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, BUTTON: 1, SVG: 1 }
  var excludedTags: any = { NAV: 1, ASIDE: 1, HEADER: 1, FOOTER: 1, FORM: 1, SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, BUTTON: 1, SVG: 1 }
  var excludedRoles: any = { navigation: 1, banner: 1, complementary: 1, dialog: 1, menu: 1, listbox: 1, tablist: 1, toolbar: 1 }

  function getAttr(el: any, name: any): string {
    if (!el || typeof el.getAttribute !== 'function') return ''
    var val = el.getAttribute(name)
    return val == null ? '' : String(val)
  }

  function getTag(el: any): string {
    return el && el.tagName ? String(el.tagName).toUpperCase() : ''
  }

  function getParent(el: any): any {
    if (!el) return null
    if (el.parentElement) return el.parentElement
    if (el.parentNode && el.parentNode.nodeType === 1) return el.parentNode
    if (typeof el.getRootNode === 'function') {
      var root = el.getRootNode()
      if (root && root.host) return root.host
    }
    return null
  }

  function getChildren(node: any): any[] {
    if (!node) return []
    if (node.children) return Array.from(node.children)
    if (node.childNodes) {
      var list = Array.from(node.childNodes)
      var out: any[] = []
      for (var i = 0; i < list.length; i += 1) {
        var ch: any = list[i]
        if (ch && ch.nodeType === 1) out.push(ch)
      }
      return out
    }
    return []
  }

  function deepElements(root: any): any[] {
    var out: any[] = []
    if (!root) return out
    var stack: any[] = [root]
    var visited: any[] = []
    while (stack.length > 0) {
      var cur = stack.pop()
      if (!cur || visited.indexOf(cur) !== -1) continue
      visited.push(cur)
      var isElem = cur.nodeType === 1 || Boolean(cur.tagName)
      if (isElem) {
        if (skipTags[getTag(cur)]) continue
        out.push(cur)
      }
      var kids: any[] = []
      if (cur.shadowRoot) {
        var sk = getChildren(cur.shadowRoot)
        for (var s = 0; s < sk.length; s += 1) kids.push(sk[s])
      }
      var lk = getChildren(cur)
      for (var k = 0; k < lk.length; k += 1) kids.push(lk[k])
      for (var r = kids.length - 1; r >= 0; r -= 1) stack.push(kids[r])
    }
    return out
  }

  function containsDeep(container: any, target: any): boolean {
    if (!container || !target) return false
    var cur = target
    var guard = 0
    while (cur && guard < 80) {
      if (cur === container) return true
      cur = getParent(cur)
      guard += 1
    }
    return false
  }

  function normText(s: any): string {
    return String(s || '').replace(/\s+/g, ' ').trim()
  }

  function toMd(el: any): string {
    if (!el) return ''
    if (typeof serializeFn === 'function') return String(serializeFn(el) || '').trim()
    return String(el.innerText || el.textContent || '').trim()
  }

  function isSidebarNode(el: any): boolean {
    if (!el) return false
    var t = getTag(el)
    if (t === 'BARD-SIDENAV' || t === 'SIDE-NAVIGATION' || t === 'NAV' || t === 'ASIDE') return true
    var r = getAttr(el, 'role').toLowerCase()
    if (r === 'navigation' || r === 'complementary') return true
    var dt = (getAttr(el, 'data-test-id') || getAttr(el, 'data-testid')).toLowerCase()
    if (
      dt === 'side-nav' ||
      dt === 'bard-sidenav' ||
      dt === 'chat-history' ||
      dt === 'conversation' ||
      dt === 'side-nav-close-button' ||
      dt === 'side-nav-sparkle-button' ||
      dt === 'new-chat-button' ||
      dt === 'actions-menu-button'
    ) {
      return true
    }
    return false
  }

  function isActionNode(el: any): boolean {
    if (!el) return false
    var t = getTag(el)
    var r = getAttr(el, 'role').toLowerCase()
    if (t === 'BUTTON' || r === 'button' || r === 'toolbar') return true
    var dt = getAttr(el, 'data-testid') || getAttr(el, 'data-test-id')
    if (dt && /(?:turn-actions|action-bar|copy-button|edit-button|actions-menu)$/i.test(dt)) return true
    return false
  }

  function isExcluded(el: any, comp: any, compRoot: any): boolean {
    if (!el) return true
    if (excludedTags[getTag(el)]) return true
    if (isActionNode(el) || isSidebarNode(el)) return true
    if (el.hidden || getAttr(el, 'aria-hidden') === 'true') return true
    var role = getAttr(el, 'role').toLowerCase()
    if (excludedRoles[role]) return true
    var anc = getParent(el)
    var ag = 0
    while (anc && ag < 30) {
      if (excludedTags[getTag(anc)] || isActionNode(anc) || isSidebarNode(anc) || excludedRoles[getAttr(anc, 'role').toLowerCase()]) return true
      anc = getParent(anc)
      ag += 1
    }
    if (comp && (el === comp || containsDeep(el, comp) || containsDeep(comp, el))) return true
    if (compRoot && (el === compRoot || containsDeep(el, compRoot) || containsDeep(compRoot, el))) return true
    return false
  }

  function matchSelectorList(els: any[], matcher: any): any[] {
    var out: any[] = []
    for (var i = 0; i < els.length; i += 1) {
      if (matcher(els[i])) out.push(els[i])
    }
    return out
  }

  var rootNode = doc && doc.body ? doc.body : doc
  var allEls = deepElements(rootNode)

  var mainEl: any = null
  var comp: any = null
  for (var i = 0; i < allEls.length; i += 1) {
    var el = allEls[i]
    var tag = getTag(el)
    var role = getAttr(el, 'role').toLowerCase()
    if (!mainEl && (tag === 'MAIN' || role === 'main')) mainEl = el
    if (!comp && getAttr(el, 'data-gb-composer') === '1') comp = el
  }
  if (!comp) {
    for (var ci = 0; ci < allEls.length; ci += 1) {
      var cEl = allEls[ci]
      var ct = getTag(cEl)
      var cr = getAttr(cEl, 'role').toLowerCase()
      var hasCe = typeof cEl.hasAttribute === 'function'
        ? cEl.hasAttribute('contenteditable')
        : typeof cEl.getAttribute === 'function' && cEl.getAttribute('contenteditable') != null
      var ce = hasCe ? getAttr(cEl, 'contenteditable').toLowerCase() : 'false'
      if (ct === 'TEXTAREA' || cr === 'textbox' || (hasCe && (ce === '' || ce === 'true' || ce === 'plaintext-only'))) {
        var cParent = getParent(cEl)
        var inChrome = false
        var pg = 0
        while (cParent && pg < 30) {
          var cpg = getTag(cParent)
          if (cpg === 'NAV' || cpg === 'ASIDE' || cpg === 'HEADER') {
            inChrome = true
            break
          }
          cParent = getParent(cParent)
          pg += 1
        }
        if (!inChrome) {
          comp = cEl
          break
        }
      }
    }
  }
  var compRoot: any = null
  if (comp) {
    var curRoot = comp
    var compLen = normText(comp.innerText || comp.textContent || '').length
    for (var d = 0; d < 5; d += 1) {
      var p = getParent(curRoot)
      var pt = getTag(p)
      var pr = getAttr(p, 'role').toLowerCase()
      if (!p || pt === 'MAIN' || pt === 'BODY' || pt === 'HTML' || pr === 'main') break
      if (normText(p.innerText || p.textContent || '').length > compLen + 1200) break
      curRoot = p
      compRoot = p
    }
  }

  var group1 = matchSelectorList(allEls, function (e: any) {
    return getTag(e) === 'MESSAGE-CONTENT'
  })
  var group2 = matchSelectorList(allEls, function (e: any) {
    return getAttr(e, 'data-test-id') === 'model-response' || getAttr(e, 'data-testid') === 'model-response'
  })
  var group3 = matchSelectorList(allEls, function (e: any) {
    var cls = typeof e.className === 'string' ? e.className : ''
    if (/(?:^|\s)(?:model-response-text|response-content)(?:\s|$)/.test(cls)) return true
    if (/(?:^|\s)markdown(?:\s|$)/.test(cls)) {
      var cur = getParent(e)
      var g = 0
      while (cur && g < 10) {
        if (getTag(cur) === 'MODEL-RESPONSE') return true
        cur = getParent(cur)
        g += 1
      }
    }
    return false
  })
  var group4 = matchSelectorList(allEls, function (e: any) {
    var roleAttr = getAttr(e, 'data-message-author-role').toLowerCase()
    var turnRole = getAttr(e, 'data-turn-role').toLowerCase()
    return roleAttr === 'model' || roleAttr === 'assistant' || turnRole === 'model'
  })
  var tier1 = group1.length > 0 ? group1 : group2.length > 0 ? group2 : group3.length > 0 ? group3 : group4
  var last = tier1.length > 0 ? tier1[tier1.length - 1] : null

  var mainScope = mainEl || rootNode
  var mainEls = deepElements(mainScope)
  var sigs: string[] = []
  var sigSet: any = {}
  for (var bi = 0; bi < mainEls.length; bi += 1) {
    var bEl = mainEls[bi]
    if (bEl === mainScope) continue
    if (isExcluded(bEl, comp, compRoot)) continue
    var bt = normText(bEl.innerText || bEl.textContent || '')
    if (!bt) continue
    var sig = bt.slice(0, 120)
    if (sigSet[sig]) continue
    sigSet[sig] = 1
    sigs.push(sig)
  }
  if (sigs.length > 60) {
    sigs = sigs.slice(sigs.length - 60)
  }

  return {
    prevCount: tier1.length,
    prevLastText: last ? toMd(last) : '',
    prevBlockSignatures: sigs,
  }
}

// Self-contained structural response extractor injected into ego-browser page.evaluate via .toString().
export function extractGeminiWebState(doc: any, baseline?: any, serializeFn?: any): any {
  var base = baseline || null
  var skipTags: any = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 }
  var excludedTags: any = { NAV: 1, ASIDE: 1, HEADER: 1, FOOTER: 1, FORM: 1, SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, BUTTON: 1, SVG: 1 }
  var excludedRoles: any = { navigation: 1, banner: 1, complementary: 1, dialog: 1, menu: 1, listbox: 1, tablist: 1, toolbar: 1 }

  function getAttr(el: any, name: any): string {
    if (!el || typeof el.getAttribute !== 'function') return ''
    var val = el.getAttribute(name)
    return val == null ? '' : String(val)
  }

  function getTag(el: any): string {
    return el && el.tagName ? String(el.tagName).toUpperCase() : ''
  }

  function getParent(el: any): any {
    if (!el) return null
    if (el.parentElement) return el.parentElement
    if (el.parentNode && el.parentNode.nodeType === 1) return el.parentNode
    if (typeof el.getRootNode === 'function') {
      var root = el.getRootNode()
      if (root && root.host) return root.host
    }
    return null
  }

  function getChildren(node: any): any[] {
    if (!node) return []
    if (node.children) return Array.from(node.children)
    if (node.childNodes) {
      var list = Array.from(node.childNodes)
      var out: any[] = []
      for (var i = 0; i < list.length; i += 1) {
        var ch: any = list[i]
        if (ch && ch.nodeType === 1) out.push(ch)
      }
      return out
    }
    return []
  }

  function getElementChildren(el: any): any[] {
    if (!el) return []
    var kids = getChildren(el)
    if (kids.length === 0 && el.shadowRoot) {
      kids = getChildren(el.shadowRoot)
    }
    return kids
  }

  function deepElements(root: any): any[] {
    var out: any[] = []
    if (!root) return out
    var stack: any[] = [root]
    var visited: any[] = []
    while (stack.length > 0) {
      var cur = stack.pop()
      if (!cur || visited.indexOf(cur) !== -1) continue
      visited.push(cur)
      var isElem = cur.nodeType === 1 || Boolean(cur.tagName)
      if (isElem) {
        if (skipTags[getTag(cur)]) continue
        out.push(cur)
      }
      var kids: any[] = []
      if (cur.shadowRoot) {
        var sk = getChildren(cur.shadowRoot)
        for (var s = 0; s < sk.length; s += 1) kids.push(sk[s])
      }
      var lk = getChildren(cur)
      for (var k = 0; k < lk.length; k += 1) kids.push(lk[k])
      for (var r = kids.length - 1; r >= 0; r -= 1) stack.push(kids[r])
    }
    return out
  }

  function containsDeep(container: any, target: any): boolean {
    if (!container || !target) return false
    var cur = target
    var guard = 0
    while (cur && guard < 80) {
      if (cur === container) return true
      cur = getParent(cur)
      guard += 1
    }
    return false
  }

  function hasAncestorMatch(el: any, fn: any): boolean {
    var cur = getParent(el)
    var guard = 0
    while (cur && guard < 60) {
      if (fn(cur)) return true
      cur = getParent(cur)
      guard += 1
    }
    return false
  }

  function isVisible(el: any): boolean {
    if (!el) return false
    var cur = el
    var guard = 0
    var view = doc && doc.defaultView ? doc.defaultView : null
    while (cur && guard < 60) {
      if (cur.hidden) return false
      if (getAttr(cur, 'aria-hidden') === 'true') return false
      if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden')) return false
      if (view && typeof view.getComputedStyle === 'function') {
        try {
          var cs = view.getComputedStyle(cur)
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false
        } catch (err) {
          // ignore computed style errors
        }
      }
      cur = getParent(cur)
      guard += 1
    }
    return true
  }

  function isButtonLike(el: any): boolean {
    var tag = getTag(el)
    var role = getAttr(el, 'role').toLowerCase()
    return tag === 'BUTTON' || role === 'button'
  }

  function normText(s: any): string {
    return String(s || '').replace(/\s+/g, ' ').trim()
  }

  function getText(el: any): string {
    if (!el) return ''
    return normText(el.innerText || el.textContent || '')
  }

  /**
   * A reply that was stopped has a line about that in a chat, and a message in Task mode. Once the page is loaded again,
   * Task mode has the state of the whole task instead: that of one step or sub-agent is no reason to stop looking. Without
   * a word it says nothing, as the page keeps some such lines empty.
   */
  function saysStopped(el: any): boolean {
    var classes = getAttr(el, 'class').split(/\s+/)
    var isNote =
      getTag(el) === 'RESPONSE-INFO-LINE' ||
      classes.indexOf('stopped-task-message') >= 0 ||
      (classes.indexOf('status-cancelled') >= 0 && getTag(getParent(el)) === 'REMY-GOAL-STATUS-FOOTER')
    return isNote && getText(el) !== ''
  }

  function toMd(el: any): string {
    if (!el) return ''
    if (typeof serializeFn === 'function') return String(serializeFn(el) || '').trim()
    return String(el.innerText || el.textContent || '').trim()
  }

  var rootNode = doc && doc.body ? doc.body : doc
  var allEls = deepElements(rootNode)
  var mainEl: any = null
  var comp: any = null
  for (var i = 0; i < allEls.length; i += 1) {
    var el = allEls[i]
    var tag = getTag(el)
    var role = getAttr(el, 'role').toLowerCase()
    if (!mainEl && (tag === 'MAIN' || role === 'main')) mainEl = el
    if (!comp && getAttr(el, 'data-gb-composer') === '1') comp = el
  }
  if (!comp) {
    for (var ci = 0; ci < allEls.length; ci += 1) {
      var cEl = allEls[ci]
      var ct = getTag(cEl)
      var cr = getAttr(cEl, 'role').toLowerCase()
      var hasCe = typeof cEl.hasAttribute === 'function'
        ? cEl.hasAttribute('contenteditable')
        : typeof cEl.getAttribute === 'function' && cEl.getAttribute('contenteditable') != null
      var ce = hasCe ? getAttr(cEl, 'contenteditable').toLowerCase() : 'false'
      if (ct === 'TEXTAREA' || cr === 'textbox' || (hasCe && (ce === '' || ce === 'true' || ce === 'plaintext-only'))) {
        if (
          !hasAncestorMatch(cEl, function (a: any) {
            var at = getTag(a)
            return at === 'NAV' || at === 'ASIDE' || at === 'HEADER'
          }) &&
          isVisible(cEl)
        ) {
          comp = cEl
          break
        }
      }
    }
  }
  var compRoot: any = null
  if (comp) {
    var curRoot = comp
    var compLen = getText(comp).length
    for (var cd = 0; cd < 5; cd += 1) {
      var cp = getParent(curRoot)
      var cpt = getTag(cp)
      var cpr = getAttr(cp, 'role').toLowerCase()
      if (!cp || cpt === 'MAIN' || cpt === 'BODY' || cpt === 'HTML' || cpr === 'main') break
      if (getText(cp).length > compLen + 1200) break
      curRoot = cp
      compRoot = cp
    }
  }

  var mainScope = mainEl || rootNode
  var mainEls = deepElements(mainScope)

  var stopExactRe = /^(?:停止|停止回答|停止生成|Stop|Stop generating|Stop response|Cancel generation|Interrupt)$/i
  var stopAriaRe = /停止回答|停止生成|Stop generating|Stop response|Cancel generation|Interrupt/i
  var stopLooseRe = /停止|Stop/i
  var busy = false
  var compScopeEls = compRoot ? deepElements(compRoot) : []
  for (var sb = 0; sb < compScopeEls.length; sb += 1) {
    var sbEl = compScopeEls[sb]
    if (!isButtonLike(sbEl) || sbEl.disabled || getAttr(sbEl, 'aria-disabled') === 'true' || !isVisible(sbEl)) continue
    if (stopLooseRe.test(getAttr(sbEl, 'aria-label')) || stopLooseRe.test(getText(sbEl))) {
      busy = true
      break
    }
  }
  if (!busy) {
    for (var bi = 0; bi < mainEls.length; bi += 1) {
      var bEl = mainEls[bi]
      var bRole = getAttr(bEl, 'role').toLowerCase()
      if ((bRole === 'progressbar' || getAttr(bEl, 'aria-busy') === 'true') && isVisible(bEl)) {
        busy = true
        break
      }
      if (!isButtonLike(bEl) || bEl.disabled || getAttr(bEl, 'aria-disabled') === 'true' || !isVisible(bEl)) continue
      if (
        hasAncestorMatch(bEl, function (a: any) {
          var at = getTag(a)
          return at === 'PRE' || at === 'CODE'
        })
      ) {
        continue
      }
      var bAria = getAttr(bEl, 'aria-label').trim()
      var bText = getText(bEl)
      if (stopAriaRe.test(bAria) || stopExactRe.test(bAria) || stopExactRe.test(bText)) {
        busy = true
        break
      }
    }
  }

  function filterEls(els: any[], matcher: any): any[] {
    var out: any[] = []
    for (var i = 0; i < els.length; i += 1) {
      if (matcher(els[i])) out.push(els[i])
    }
    return out
  }

  var g1 = filterEls(allEls, function (e: any) {
    return getTag(e) === 'MESSAGE-CONTENT'
  })
  var g2 = filterEls(allEls, function (e: any) {
    return getAttr(e, 'data-test-id') === 'model-response' || getAttr(e, 'data-testid') === 'model-response'
  })
  var g3 = filterEls(allEls, function (e: any) {
    var cls = typeof e.className === 'string' ? e.className : ''
    if (/(?:^|\s)(?:model-response-text|response-content)(?:\s|$)/.test(cls)) return true
    if (/(?:^|\s)markdown(?:\s|$)/.test(cls)) {
      return hasAncestorMatch(e, function (a: any) {
        return getTag(a) === 'MODEL-RESPONSE'
      })
    }
    return false
  })
  var g4 = filterEls(allEls, function (e: any) {
    var roleAttr = getAttr(e, 'data-message-author-role').toLowerCase()
    var turnRole = getAttr(e, 'data-turn-role').toLowerCase()
    return roleAttr === 'model' || roleAttr === 'assistant' || turnRole === 'model'
  })
  var tier1 = g1.length > 0 ? g1 : g2.length > 0 ? g2 : g3.length > 0 ? g3 : g4
  if (tier1.length > 0) {
    var last = tier1[tier1.length - 1]
    var toolbarScope: any = last
    if (getTag(last) === 'MESSAGE-CONTENT') {
      for (var mrAnc = getParent(last); mrAnc; mrAnc = getParent(mrAnc)) {
        var mt = getTag(mrAnc)
        var md = getAttr(mrAnc, 'data-test-id') || getAttr(mrAnc, 'data-testid')
        if (mt === 'MODEL-RESPONSE' || md === 'model-response') {
          toolbarScope = mrAnc
          break
        }
      }
    }
    // The toolbar comes when a turn is written to its end. A turn that hands the work to sub-agents gets its toolbar as
    // well, but also a row that says how they are doing. Its text is no more than an opening: once they are done the page
    // begins another turn by itself, and the report is in there. A turn that Gemini gives up gets a notice that says so.
    // A reply that was stopped has no toolbar.
    var hasResponseToolbar = false
    var handedOver = false
    var gaveUp = false
    var partEls = deepElements(toolbarScope)
    for (var pai = 0; pai < partEls.length; pai += 1) {
      var partEl = partEls[pai]
      var partTag = getTag(partEl)
      var partDt = (getAttr(partEl, 'data-testid') || getAttr(partEl, 'data-test-id')).toLowerCase()
      if (partTag === 'REMY-SUBAGENTS-STATUS-ROW') handedOver = true
      if (partTag === 'RESPONSE-FAILURE-NOTICE') gaveUp = true
      if (
        partTag === 'MESSAGE-ACTIONS' ||
        saysStopped(partEl) ||
        getAttr(partEl, 'role').toLowerCase() === 'toolbar' ||
        partDt === 'chat-response-action-bar' ||
        partDt === 'response-copy-button'
      ) {
        hasResponseToolbar = hasResponseToolbar || isVisible(partEl)
      }
    }
    return {
      busy: busy,
      handedOver: handedOver,
      gaveUp: gaveUp,
      responseCount: tier1.length,
      text: last ? toMd(last) : '',
      source: 'selector',
      hasResponseToolbar: hasResponseToolbar,
    }
  }

  function isSidebarNode(el: any): boolean {
    if (!el) return false
    var t = getTag(el)
    if (t === 'BARD-SIDENAV' || t === 'SIDE-NAVIGATION' || t === 'NAV' || t === 'ASIDE') return true
    var r = getAttr(el, 'role').toLowerCase()
    if (r === 'navigation' || r === 'complementary') return true
    var dt = (getAttr(el, 'data-test-id') || getAttr(el, 'data-testid')).toLowerCase()
    if (
      dt === 'side-nav' ||
      dt === 'bard-sidenav' ||
      dt === 'chat-history' ||
      dt === 'conversation' ||
      dt === 'side-nav-close-button' ||
      dt === 'side-nav-sparkle-button' ||
      dt === 'new-chat-button' ||
      dt === 'actions-menu-button'
    ) {
      return true
    }
    return false
  }

  function isActionNode(el: any): boolean {
    if (!el) return false
    var t = getTag(el)
    var r = getAttr(el, 'role').toLowerCase()
    if (t === 'BUTTON' || r === 'button' || r === 'toolbar') return true
    var dt = getAttr(el, 'data-testid') || getAttr(el, 'data-test-id')
    if (dt && /(?:turn-actions|action-bar|copy-button|edit-button|actions-menu)$/i.test(dt)) return true
    return false
  }

  function isUserQueryNode(el: any): boolean {
    if (!el) return false
    return getAttr(el, 'data-test-id') === 'user-query' || getAttr(el, 'data-testid') === 'user-query'
  }

  function isExcluded(el: any): boolean {
    if (!el || el === mainScope) return true
    if (excludedTags[getTag(el)]) return true
    if (isActionNode(el) || isSidebarNode(el)) return true
    if (!isVisible(el)) return true
    var r = getAttr(el, 'role').toLowerCase()
    if (excludedRoles[r]) return true
    if (
      hasAncestorMatch(el, function (a: any) {
        var at = getTag(a)
        var ar = getAttr(a, 'role').toLowerCase()
        return Boolean(excludedTags[at] || excludedRoles[ar] || isActionNode(a) || isSidebarNode(a))
      })
    ) {
      return true
    }
    if (comp && (el === comp || containsDeep(el, comp) || containsDeep(comp, el))) return true
    if (compRoot && (el === compRoot || containsDeep(el, compRoot) || containsDeep(compRoot, el))) return true
    return false
  }

  function isResponseExcluded(el: any): boolean {
    if (isExcluded(el)) return true
    if (isUserQueryNode(el) || hasAncestorMatch(el, isUserQueryNode)) return true
    return false
  }

  var baseSigs = base && Array.isArray(base.prevBlockSignatures) ? base.prevBlockSignatures : []
  var baseSigMap: any = {}
  for (var bs = 0; bs < baseSigs.length; bs += 1) {
    baseSigMap[String(baseSigs[bs])] = 1
  }
  var promptNorm = base && typeof base.promptNorm === 'string' ? normText(base.promptNorm) : ''
  var promptFirst = base && typeof base.promptFirstLine === 'string' ? normText(base.promptFirstLine) : ''
  var promptLast = base && typeof base.promptLastLine === 'string' ? normText(base.promptLastLine) : ''
  var promptSnippet = base && typeof base.promptSnippet === 'string' ? normText(base.promptSnippet) : ''

  function matchesBaseSig(textNorm: any): boolean {
    if (!textNorm || baseSigs.length === 0) return false
    var sig = textNorm.slice(0, 120)
    return Boolean(baseSigMap[sig])
  }

  function isPromptEcho(textNorm: any): boolean {
    if (!promptNorm || !textNorm) return false
    if (textNorm === promptNorm) return true
    if (textNorm.length >= 12 && promptNorm.indexOf(textNorm) !== -1) return true
    return false
  }

  function containsPromptAnchor(textNorm: any): boolean {
    if (!textNorm) return false
    if (promptFirst && promptFirst.length >= 6 && textNorm.indexOf(promptFirst) !== -1) return true
    if (promptSnippet && promptSnippet.length >= 6 && textNorm.indexOf(promptSnippet) !== -1) return true
    if (promptNorm && textNorm === promptNorm) return true
    return false
  }

  var promptEl: any = null
  if (promptFirst || promptSnippet || promptNorm) {
    var bestBoth: any = null
    var bestSingle: any = null
    for (var pi = 0; pi < mainEls.length; pi += 1) {
      var pEl = mainEls[pi]
      if (isExcluded(pEl)) continue
      var pt = getText(pEl)
      if (!pt) continue
      if (promptNorm && promptNorm.length < 6) {
        if (pt === promptNorm) bestBoth = pEl
        continue
      }
      var hasFirst = Boolean(promptFirst && pt.indexOf(promptFirst) !== -1)
      var hasLast = Boolean(promptLast && pt.indexOf(promptLast) !== -1)
      var hasSnip = Boolean(promptSnippet && pt.indexOf(promptSnippet) !== -1)
      if (hasFirst && hasLast && promptFirst !== promptLast) {
        if (!bestBoth || containsDeep(bestBoth, pEl) || (!containsDeep(pEl, bestBoth) && pi > 0)) {
          bestBoth = pEl
        }
      } else if (hasFirst || hasSnip) {
        if (!bestSingle || containsDeep(bestSingle, pEl) || (!containsDeep(pEl, bestSingle) && pi > 0)) {
          bestSingle = pEl
        }
      }
    }
    promptEl = bestBoth || bestSingle
  }

  var extracted = ''
  if (promptEl) {
    var cur: any = promptEl
    var levels = 0
    while (cur && cur !== mainScope && levels < 20) {
      var parts: string[] = []
      var sib = cur.nextElementSibling || null
      while (sib) {
        if (!isResponseExcluded(sib)) {
          var sibNorm = getText(sib)
          if (sibNorm && !isPromptEcho(sibNorm) && !matchesBaseSig(sibNorm)) {
            var sibMd = toMd(sib)
            if (sibMd) parts.push(sibMd)
          }
        }
        sib = sib.nextElementSibling || null
      }
      if (parts.length > 0) {
        extracted = parts.join('\n\n').trim()
        break
      }
      cur = getParent(cur)
      levels += 1
    }
  }

  if (!extracted) {
    var newBlocks: any[] = []
    function collectNew(node: any): void {
      if (!node) return
      var kids = getElementChildren(node)
      for (var k = 0; k < kids.length; k += 1) {
        var ch = kids[k]
        if (!ch || excludedTags[getTag(ch)] || isActionNode(ch) || isUserQueryNode(ch) || isSidebarNode(ch)) continue
        if (!isVisible(ch)) continue
        var cr = getAttr(ch, 'role').toLowerCase()
        if (excludedRoles[cr]) continue
        var chText = getText(ch)
        if (!chText) continue
        var hasCompInside = Boolean((comp && (ch === comp || containsDeep(ch, comp))) || (compRoot && (ch === compRoot || containsDeep(ch, compRoot))))
        if (hasCompInside) {
          collectNew(ch)
          continue
        }
        if (matchesBaseSig(chText) || isPromptEcho(chText)) continue

        var chKids = getElementChildren(ch)
        var hasMixedChild = false
        for (var ck = 0; ck < chKids.length; ck += 1) {
          var sub = chKids[ck]
          var subText = getText(sub)
          if (!subText) continue
          if (matchesBaseSig(subText) || isPromptEcho(subText) || containsPromptAnchor(subText)) {
            hasMixedChild = true
            break
          }
        }
        if (hasMixedChild || containsPromptAnchor(chText)) {
          if (chKids.length > 0) collectNew(ch)
          continue
        }
        var hasExcludedDesc = false
        var chDesc = deepElements(ch)
        for (var cd2 = 0; cd2 < chDesc.length; cd2 += 1) {
          var dEl = chDesc[cd2]
          if (dEl === ch) continue
          var dTag = getTag(dEl)
          var dRole = getAttr(dEl, 'role').toLowerCase()
          if (dTag === 'NAV' || dTag === 'ASIDE' || dTag === 'HEADER' || dTag === 'FORM' || excludedRoles[dRole] || isSidebarNode(dEl)) {
            hasExcludedDesc = true
            break
          }
        }
        if (hasExcludedDesc && chKids.length > 0) {
          collectNew(ch)
          continue
        }
        newBlocks.push(ch)
      }
    }
    collectNew(mainScope)
    if (newBlocks.length > 0) {
      var mdParts: string[] = []
      for (var nb = 0; nb < newBlocks.length; nb += 1) {
        var md = toMd(newBlocks[nb])
        if (md) mdParts.push(md)
      }
      extracted = mdParts.join('\n\n').trim()
    }
  }

  var thinkingOnlyRe = /^(?:正在思考|思考中|思考过程|显示思路|正在生成|Thinking|Show thinking|Generating|Searching|Loading)[\s.…·]*$/i
  if (extracted && thinkingOnlyRe.test(normText(extracted))) {
    return {
      busy: true,
      responseCount: 0,
      text: '',
      source: 'structural',
    }
  }

  return {
    busy: busy,
    responseCount: extracted ? 1 : 0,
    text: extracted,
    source: 'structural',
    hasResponseToolbar: false,
  }
}

// Injected into the scripts via .toString(). Which conversation is open at this address: its number, '' at a new chat,
// and null at any other page.
export function readConversationNumber(href: string): string | null {
  const match = /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app(?:\/([^/?#]*))?(?:[?#]|$)/.exec(href)
  return match ? match[1] || '' : null
}

/**
 * Injected into the scripts via .toString(). Whether the page shows the conversation of this round: nothing else is read,
 * and nothing else is stopped. Its number tells, as soon as that is known. Until then its question has to be there.
 * Without `base` there is no sign yet that the round was sent, so it has no conversation.
 */
export function isOwnConversation(doc: any, conversation: string | null, base: any): boolean {
  if (!base) return false
  if (base.conversation) return conversation === base.conversation
  // The page shows a question line by line, and cuts a long one short, but not before the end of the snippet.
  const letters = (text: any) => String(text || '').replace(/[^\p{L}\p{N}]+/gu, '')
  const asked = letters(base.promptSnippet)
  const questions = Array.from(doc.querySelectorAll('user-query, [data-test-id="user-query"], [data-testid="user-query"]'))
  const places = questions.length > 0 ? questions : [doc.querySelector('main, [role="main"]') || doc.body]
  return asked !== '' && places.some((place: any) => letters(place.textContent).includes(asked))
}

function buildTaskSpaceAcquireJs(createIfMissing: boolean): string {
  const missingBranch = createIfMissing ? 'await createTaskSpace(NAME)' : 'null'
  return `(!entry
    ? ${missingBranch}
    : entry.ownership === "user"
      ? await claimTaskSpace(NAME)
      : entry.ownership === "agentDelegatedToUser"
        ? await takeOverTaskSpace(NAME)
        : await useTaskSpace(NAME))`
}

export function buildWebDispatchScript(params: {
  taskSpaceName: string
  /** The tab the slot had last. */
  tab?: WebTab
  prompt: string
  webMode?: WebMode
  model?: GeminiModel | null
  thinkingLevel?: ThinkingLevel | null
  modelMenuKeywords?: string | null
  /** Absolute path of the file the script writes right before it can send. */
  stagePath: string
  /** The stored task, and which round of it this is. A round that has ended by the time it would be sent is not. */
  recordPath?: string
  resultPath?: string
  marker?: string
  language?: BridgeLanguage
}): string {
  const marker = params.marker ?? RESULT_MARKER
  const text = reasonText(params.language ?? 'zh')
  const webMode: WebMode = params.webMode ?? 'chat'
  const modelKeywords = params.model
    ? getWebModelMenuKeywords(params.model, params.modelMenuKeywords)
    : []
  const thinkingLabels = params.thinkingLevel
    ? WEB_THINKING_MENU_LABELS[params.thinkingLevel]
    : null
  const anchor = makePromptAnchor(params.prompt)

  return `
const NAME = ${JSON.stringify(params.taskSpaceName)};
const PAGE_LABEL = ${JSON.stringify(params.tab?.pageLabel ?? 'p1')};
const SPACE_ID = ${JSON.stringify(params.tab?.spaceId ?? null)};
const PROMPT = ${JSON.stringify(params.prompt)};
const PROMPT_ANCHOR = ${JSON.stringify(anchor)};
const WEB_MODE = ${JSON.stringify(webMode)};
const MODEL_KEYWORDS = ${JSON.stringify(modelKeywords)};
const THINKING_ZH = ${JSON.stringify(thinkingLabels?.zh ?? '')};
const THINKING_EN = ${JSON.stringify(thinkingLabels?.en ?? '')};
const MARKER = ${JSON.stringify(marker)};
const STAGE_PATH = ${JSON.stringify(params.stagePath)};
const RECORD_PATH = ${JSON.stringify(params.recordPath ?? null)};
const RESULT_PATH = ${JSON.stringify(params.resultPath ?? null)};
const TEXT = ${JSON.stringify({
    nothingSent: t(params.language ?? 'zh').nothingSent,
    stageFileFailed: text.webStageFileFailed('{cause}'),
    notOpened: text.webNotOpened,
    notSignedIn: text.webNotSignedIn,
    notAtNewChat: text.webNotAtNewChat,
    noInputBox: text.webNoInputBox,
    taskModeFailed: text.webTaskModeFailed,
    promptNotEntered: text.webPromptNotEntered,
    dialog: text.webDialog,
    dialogAfterSend: text.webDialogAfterSend,
    sendUnconfirmed: text.webSendUnconfirmed,
    noSendButton: text.webNoSendButton,
  })};

// The only judge of whether anything was pressed: every failure below reports it as maybeSent.
let sendStarted = false;
// Which tab this is in. Whoever looks at the round later has to look there.
let tab = {};
// Whether the text of a round that was cancelled could not be taken out of the input box.
let textLeft = false;

function emit(obj) {
  console.log(MARKER + JSON.stringify({ ...obj, ...tab }));
}

// Whether the round is still to be sent. A cancel writes that down first and looks for the stage file after that.
async function isWanted() {
  if (!RECORD_PATH) return true;
  const { readFileSync } = await import("node:fs");
  try {
    const { status, resultPath } = JSON.parse(readFileSync(RECORD_PATH, "utf8"));
    return resultPath === RESULT_PATH && (status === "queued" || status === "running");
  } catch {
    return false;
  }
}

const readConversationNumber = ${readConversationNumber.toString()};
// The user may open a conversation of their own in the tab at any time. Nothing is written or sent there.
async function isAtNewChat(page) {
  return readConversationNumber(await page.evaluate(() => location.href).catch(() => "")) === "";
}

// Must finish before any action that can send. No stage file, no send.
async function markSending(page) {
  const { rmSync, writeFileSync } = await import("node:fs");
  const isFirst = !sendStarted;
  if (isFirst) {
    try {
      writeFileSync(STAGE_PATH, JSON.stringify({ stage: "sending", ...tab, ...PROMPT_ANCHOR }) + "\\n", { mode: 0o600 });
    } catch (err) {
      throw new Error(TEXT.stageFileFailed.replace("{cause}", () => String((err && err.code) || err)));
    }
    sendStarted = true;
  }
  const atNewChat = await isAtNewChat(page);
  if (atNewChat && (await isWanted())) return;
  if (isFirst) {
    rmSync(STAGE_PATH);
    sendStarted = false;
  }
  if (!atNewChat) throw new Error(TEXT.notAtNewChat);
  await clearComposer(page);
  await new Promise((r) => setTimeout(r, 250));
  textLeft = !(await clearComposer(page));
  await cleanupMarkers(page);
  throw new Error(TEXT.nothingSent);
}

function formatDiag(inspection, url) {
  let host = 'unknown';
  try {
    host = url ? new URL(url).hostname : 'unknown';
  } catch {
    host = 'unknown';
  }
  const c = inspection && inspection.composerFound ? 1 : 0;
  const s = inspection && inspection.sendFound ? 1 : 0;
  const t = inspection && inspection.taskFound ? 1 : 0;
  const ts = inspection && inspection.taskSelected ? 1 : 0;
  const b = inspection && inspection.busy ? 1 : 0;
  return '[diag: host=' + host + ' composer=' + c + ' send=' + s + ' task=' + t + ' taskSelected=' + ts + ' busy=' + b + ']';
}

async function inspectPage(page, markTargets) {
  return await page.evaluate((mark) => {
    const fn = ${inspectGeminiWebPage.toString()};
    return fn(document, { markTargets: mark });
  }, Boolean(markTargets)).catch(() => null);
}

async function detectBlockingDialog(page) {
  return await page.evaluate(() => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], dialog[open]'));
    for (const d of dialogs) {
      if (!d || d.hidden || d.getAttribute('aria-hidden') === 'true') continue;
      const r = typeof d.getBoundingClientRect === 'function' ? d.getBoundingClientRect() : null;
      if (r && (r.width < 120 || r.height < 80)) continue;
      const txt = String(d.innerText || d.textContent || '').replace(/\\s+/g, ' ').trim();
      if (txt.length > 0) return { found: true };
    }
    return { found: false };
  }).catch(() => ({ found: false }));
}

async function cleanupMarkers(page) {
  await page.evaluate(() => {
    const attrs = ['data-gb-composer', 'data-gb-send', 'data-gb-picker', 'data-gb-task', 'data-gb-stop'];
    const walk = (root) => {
      const list = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
      for (const el of list) {
        for (const a of attrs) {
          if (el.getAttribute && el.getAttribute(a)) el.removeAttribute(a);
        }
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
  }).catch(() => {});
}

async function clickMarked(page, attr, inShadow) {
  if (!inShadow) {
    const ok = await page.click('loc=css:[' + attr + '="1"]').then(() => true).catch(() => false);
    if (ok) return true;
  }
  return await page.evaluate((a) => {
    const findDeep = (root) => {
      const list = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
      for (const el of list) {
        if (el.getAttribute && el.getAttribute(a) === '1') return el;
        if (el.shadowRoot) {
          const hit = findDeep(el.shadowRoot);
          if (hit) return hit;
        }
      }
      return null;
    };
    const target = findDeep(document);
    if (target && typeof target.click === 'function') {
      target.click();
      return true;
    }
    return false;
  }, attr).catch(() => false);
}

async function selectModelAndThinking(page, pickerInfo) {
  if (MODEL_KEYWORDS.length === 0 && !THINKING_ZH) return;
  const openPicker = async () => {
    if (pickerInfo && pickerInfo.pickerFound) {
      const ok = await clickMarked(page, 'data-gb-picker', pickerInfo.pickerInShadow);
      if (ok) return true;
    }
    return await page.click('loc=css:[data-test-id="bard-mode-menu-button"]').then(() => true)
      .catch(() => page.click('loc=css:button[aria-label^="打开模式选择器"]').then(() => true)
        .catch(() => page.click('loc=css:button[aria-label^="Open mode picker"]').then(() => true).catch(() => false)));
  };

  if (MODEL_KEYWORDS.length > 0) {
    const curLabel = (pickerInfo && pickerInfo.pickerLabel) || await page.evaluate(() => {
      const btn = document.querySelector('[data-test-id="bard-mode-menu-button"], [data-testid="bard-mode-menu-button"], button[aria-label^="打开模式选择器"], button[aria-label^="Open mode picker"]');
      return btn ? (btn.getAttribute('aria-label') || btn.innerText || '') : '';
    }).catch(() => '');
    const lowerCur = String(curLabel).toLowerCase();
    const alreadyMatches = MODEL_KEYWORDS.some((kw) => lowerCur.includes(kw.toLowerCase()));
    if (!alreadyMatches) {
      const opened = await openPicker();
      if (opened) {
        await new Promise((r) => setTimeout(r, 400));
        await page.evaluate((kws) => {
          const items = Array.from(document.querySelectorAll('[role="menuitemradio"], [role="option"]'));
          const stripIcons = (s) => String(s || '').replace(/\\b(?:check_small|check|done|radio_button_checked)\\b/gi, ' ').replace(/\\s+/g, ' ').trim();
          for (const kw of kws) {
            const target = kw.toLowerCase();
            const hit = items.find((el) => {
              const cleaned = stripIcons(el.innerText || el.textContent || '');
              return cleaned.toLowerCase().includes(target);
            });
            if (hit) {
              hit.click();
              break;
            }
          }
        }, MODEL_KEYWORDS).catch(() => {});
        await new Promise((r) => setTimeout(r, 450));
      }
    }
  }

  if (THINKING_ZH) {
    const opened = await openPicker();
    if (opened) {
      await new Promise((r) => setTimeout(r, 350));
      const clickedSub = await page.evaluate(() => {
        const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]'));
        const hit = items.find((el) => /思考等级|思考層級|Thinking level/i.test(el.innerText || el.textContent || ''));
        if (hit) {
          hit.click();
          return true;
        }
        return false;
      }).catch(() => false) || await page.click('text=思考等级').then(() => true)
        .catch(() => page.click('text=Thinking level').then(() => true).catch(() => false));
      if (clickedSub) {
        await new Promise((r) => setTimeout(r, 400));
        await page.evaluate(({ zh, en }) => {
          const items = Array.from(document.querySelectorAll('[role="menuitemradio"], [role="option"]'));
          const stripIcons = (s) => String(s || '').replace(/\\b(?:check_small|check|done|radio_button_checked)\\b/gi, ' ').replace(/\\s+/g, ' ').trim();
          const hit = items.find((el) => {
            const firstToken = stripIcons(el.innerText || el.textContent || '').split(/\\s+/)[0] || '';
            return firstToken === zh || firstToken.toLowerCase() === en.toLowerCase();
          });
          if (hit) hit.click();
        }, { zh: THINKING_ZH, en: THINKING_EN }).catch(() => {});
        await new Promise((r) => setTimeout(r, 350));
      }
      await page.keyboard?.press?.("Escape").catch(() => {});
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

// Empties the input box. Says whether it was empty already, so a second call tells whether the first one helped.
async function clearComposer(page) {
  return await page.evaluate(() => {
    const findDeep = (root) => {
      const list = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
      for (const el of list) {
        if (el.getAttribute && el.getAttribute('data-gb-composer') === '1') return el;
        if (el.shadowRoot) {
          const hit = findDeep(el.shadowRoot);
          if (hit) return hit;
        }
      }
      return null;
    };
    const el = findDeep(document);
    if (!el) return false;
    const wasEmpty = !String(typeof el.value === 'string' ? el.value : el.innerText || el.textContent || '').trim();
    if (typeof el.focus === 'function') el.focus();
    const tag = el.tagName ? el.tagName.toUpperCase() : '';
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      return wasEmpty;
    }
    try {
      const sel = window.getSelection ? window.getSelection() : null;
      if (sel && document.createRange) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (document.execCommand) {
        document.execCommand('delete', false);
      }
    } catch (err) {
      // ignore selection errors
    }
    if (String(el.innerText || el.textContent || '').trim()) {
      el.textContent = '';
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    }
    return wasEmpty;
  }).catch(() => false);
}

async function fillComposer(page, text, inShadow, anchorSnip) {
  const verify = async () => await page.evaluate((snip) => {
    const findDeep = (root) => {
      const list = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
      for (const el of list) {
        if (el.getAttribute && el.getAttribute('data-gb-composer') === '1') return el;
        if (el.shadowRoot) {
          const hit = findDeep(el.shadowRoot);
          if (hit) return hit;
        }
      }
      return null;
    };
    const el = findDeep(document);
    if (!el) return { ok: false, text: '' };
    const raw = String(typeof el.value === 'string' ? el.value : el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (!raw) return { ok: false, text: '' };
    const needle = String(snip || '').replace(/\\s+/g, ' ').trim().slice(0, 24);
    return { ok: needle ? raw.indexOf(needle) !== -1 : raw.length > 0, text: raw };
  }, anchorSnip).catch(() => ({ ok: false, text: '' }));

  // Clear any persisted draft before inserting the new prompt.
  await clearComposer(page);

  let filled = false;
  if (!inShadow) {
    filled = await page.fill('loc=css:[data-gb-composer="1"]', text).then(() => true).catch(() => false);
  }
  if (filled && (await verify()).ok) return true;

  const fallbackOk = await page.evaluate((value) => {
    const findDeep = (root) => {
      const list = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
      for (const el of list) {
        if (el.getAttribute && el.getAttribute('data-gb-composer') === '1') return el;
        if (el.shadowRoot) {
          const hit = findDeep(el.shadowRoot);
          if (hit) return hit;
        }
      }
      return null;
    };
    const el = findDeep(document);
    if (!el) return false;
    if (typeof el.focus === 'function') el.focus();
    const tag = el.tagName ? el.tagName.toUpperCase() : '';
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return String(el.value || '').trim().length > 0;
    }
    try {
      const sel = window.getSelection ? window.getSelection() : null;
      if (sel && document.createRange) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (document.execCommand) {
        document.execCommand('delete', false);
        document.execCommand('insertText', false, value);
      }
    } catch (err) {
      // fall through to direct text assignment
    }
    if (!String(el.innerText || el.textContent || '').trim()) {
      el.textContent = value;
      try {
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: value, inputType: 'insertText' }));
      } catch (err) {
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      }
    }
    return String(el.innerText || el.textContent || '').trim().length > 0;
  }, text).catch(() => false);

  return (await verify()).ok;
}

async function probeSubmission(page, checkUrl, baseline, anchor) {
  return await page.evaluate(({ prevBase, prevAnchor, initialUrl }) => {
    const extractFn = ${extractGeminiWebState.toString()};
    const serFn = ${serializeGeminiMessageElement.toString()};
    const st = extractFn(document, Object.assign({}, prevBase, prevAnchor), serFn);
    const findDeep = (root) => {
      const list = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
      for (const el of list) {
        if (el.getAttribute && el.getAttribute('data-gb-composer') === '1') return el;
        if (el.shadowRoot) {
          const hit = findDeep(el.shadowRoot);
          if (hit) return hit;
        }
      }
      return null;
    };
    const comp = findDeep(document);
    const compText = comp ? String(typeof comp.value === 'string' ? comp.value : comp.innerText || comp.textContent || '').trim() : '';
    const mainEl = document.querySelector('main, [role="main"]') || document.body;
    const mainText = mainEl ? String(mainEl.innerText || mainEl.textContent || '').replace(/\\s+/g, ' ').trim() : '';
    const snip = prevAnchor && prevAnchor.promptSnippet ? String(prevAnchor.promptSnippet).trim() : '';
    const promptAppeared = Boolean(snip && snip.length >= 4 && mainText.includes(snip) && compText.indexOf(snip) === -1);
    const curUrl = location.href;
    const msgCount = st && typeof st.responseCount === 'number' ? st.responseCount : 0;
    const newResponse = Boolean(st && st.source === 'structural' && st.text && st.text.length > 0);
    const selectorIncreased = Boolean(st && st.source === 'selector' && msgCount > (prevBase.prevCount || 0));
    const composerCleared = Boolean(comp && compText.length === 0);
    const hasStop = Boolean(st && st.busy);
    const readNumber = ${readConversationNumber.toString()};
    const isOwn = ${isOwnConversation.toString()};
    return {
      submitted: Boolean(hasStop || selectorIncreased || newResponse || curUrl !== initialUrl || composerCleared || promptAppeared),
      // The user may have opened another one since.
      url: isOwn(document, readNumber(curUrl), prevAnchor) ? curUrl : initialUrl,
      hasStop,
      msgCount,
      composerCleared,
      promptAppeared,
    };
  }, {
    prevBase: baseline,
    prevAnchor: anchor,
    initialUrl: checkUrl,
  }).catch(() => null);
}

try {
  const spaces = await listTaskSpaces();
  const entry = spaces.find((s) => s.name === NAME);
  const task = ${buildTaskSpaceAcquireJs(true)};

  // A new Space comes with p1. In one that was there before, the tab of the slot may have been closed, or another Space
  // of this name may have been made since, where the label may be that of a tab of the user. Then this gets a new tab.
  const isSameSpace = entry && (SPACE_ID === null || SPACE_ID === task.spaceId);
  const isOpen = isSameSpace && (await task.pages()).some((one) => one.label === PAGE_LABEL);
  const page = !entry ? task.page("p1") : isOpen ? task.page(PAGE_LABEL) : await task.newPage();
  tab = { pageLabel: page.label, spaceId: task.spaceId };
  // Until "commit" the tab shows the page before, so after an error nothing may go on. The rest of the page may take
  // forever, and is looked at below.
  await page.goto("https://gemini.google.com/app", { waitUntil: "commit" }).catch((err) => {
    throw Object.assign(new Error(TEXT.notOpened), { detail: String((err && err.message) || err) });
  });
  await new Promise((r) => setTimeout(r, 1200));

  const isTaskBox = (seen) => /描述任务|Describe a task|描述任務/i.test(seen.composerLabel || '');
  let inspection = null;
  for (let attempt = 0; attempt < 30; attempt++) {
    inspection = await inspectPage(page, true);
    if (inspection) {
      if (inspection.url && readConversationNumber(inspection.url) !== "") break;
      // A task needs its mode, whose button may come after the page has loaded. It can do without the one for the model.
      const lacksTask = WEB_MODE === "task" && !inspection.taskFound && !isTaskBox(inspection);
      const lacksPicker = (MODEL_KEYWORDS.length > 0 || THINKING_ZH) && !inspection.pickerFound;
      if (inspection.composerFound && !lacksTask && !(inspection.loading && lacksPicker)) break;
    }
    await new Promise((r) => setTimeout(r, 600));
  }

  const checkUrl = (inspection && inspection.url) || await page.evaluate(() => location.href).catch(() => "");
  if (checkUrl.includes("accounts.google.com") || (inspection && inspection.needsLogin)) {
    emit({ ok: false, needsLogin: true, maybeSent: sendStarted, error: TEXT.notSignedIn + " " + formatDiag(inspection, checkUrl) });
  } else if (checkUrl.startsWith("https://gemini.google.com/") && readConversationNumber(checkUrl) !== "") {
    throw new Error(TEXT.notAtNewChat);
  } else if (!inspection || !inspection.composerFound) {
    emit({ ok: false, maybeSent: sendStarted, error: TEXT.noInputBox + " " + formatDiag(inspection, checkUrl) });
  } else {
    let taskReady = true;
    if (WEB_MODE === "task") {
      if (inspection.taskFound && inspection.taskSelected) {
        taskReady = true;
      } else if (inspection.taskFound) {
        const taskClicked = await clickMarked(page, 'data-gb-task', inspection.taskInShadow);
        await new Promise((r) => setTimeout(r, 500));
        if (taskClicked) {
          inspection = await inspectPage(page, true) || inspection;
          taskReady = Boolean(inspection.taskSelected || isTaskBox(inspection));
        } else {
          taskReady = false;
        }
      } else {
        taskReady = isTaskBox(inspection);
      }
    }

    if (!taskReady) {
      await cleanupMarkers(page);
      emit({ ok: false, maybeSent: sendStarted, error: TEXT.taskModeFailed + " " + formatDiag(inspection, checkUrl) });
    } else {
      await selectModelAndThinking(page, inspection);
      inspection = await inspectPage(page, true) || inspection;

      const baseline = await page.evaluate(() => {
        const baseFn = ${captureGeminiWebBaseline.toString()};
        const serFn = ${serializeGeminiMessageElement.toString()};
        return baseFn(document, serFn);
      }).catch(() => ({
        prevCount: 0,
        prevLastText: "",
        prevBlockSignatures: [],
      }));

      if (!(await isWanted())) throw new Error(TEXT.nothingSent);
      if (!(await isAtNewChat(page))) throw new Error(TEXT.notAtNewChat);
      const filled = await fillComposer(page, PROMPT, Boolean(inspection.composerInShadow), PROMPT_ANCHOR.promptSnippet);
      if (!filled) {
        await cleanupMarkers(page);
        emit({ ok: false, maybeSent: sendStarted, error: TEXT.promptNotEntered + " " + formatDiag(inspection, checkUrl) });
      } else {
        for (let w = 0; w < 4; w++) {
          await new Promise((r) => setTimeout(r, 250));
          inspection = await inspectPage(page, true) || inspection;
          if (inspection.sendFound) break;
        }

        let clicked = false;
        if (inspection.sendFound) {
          await markSending(page);
          clicked = await clickMarked(page, 'data-gb-send', inspection.sendInShadow);
        }

        let submitted = false;
        let convUrl = checkUrl;
        if (clicked) {
          for (let i = 0; i < 3; i++) {
            await new Promise((r) => setTimeout(r, 400));
            const probe = await probeSubmission(page, checkUrl, baseline, PROMPT_ANCHOR);
            if (probe) {
              convUrl = probe.url || convUrl;
              if (probe.submitted) {
                submitted = true;
                break;
              }
            }
          }
        }

        let dialogHit = false;
        if (!submitted) {
          const dlg = await detectBlockingDialog(page);
          dialogHit = Boolean(dlg && dlg.found);
        }

        let enterPressed = false;
        if (!dialogHit && !submitted) {
          if (!clicked) {
            await page.evaluate(() => {
              const findDeep = (root) => {
                const list = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
                for (const el of list) {
                  if (el.getAttribute && el.getAttribute('data-gb-composer') === '1') return el;
                  if (el.shadowRoot) {
                    const hit = findDeep(el.shadowRoot);
                    if (hit) return hit;
                  }
                }
                return null;
              };
              const el = findDeep(document);
              if (el && typeof el.focus === 'function') el.focus();
            }).catch(() => {});
            await markSending(page);
            enterPressed = await page.keyboard?.press?.("Enter").then(() => true).catch(() => false);
          }
          for (let j = 0; j < 4; j++) {
            await new Promise((r) => setTimeout(r, 400));
            const probe = await probeSubmission(page, checkUrl, baseline, PROMPT_ANCHOR);
            if (probe) {
              convUrl = probe.url || convUrl;
              if (probe.submitted) {
                submitted = true;
                break;
              }
            }
          }
          if (!submitted) {
            const dlg2 = await detectBlockingDialog(page);
            dialogHit = Boolean(dlg2 && dlg2.found);
          }
        }

        const appliedModeLabel = (inspection && inspection.pickerLabel) || await page.evaluate(() => {
          const btn = document.querySelector('[data-test-id="bard-mode-menu-button"], [data-testid="bard-mode-menu-button"], button[aria-label^="打开模式选择器"], button[aria-label^="Open mode picker"]');
          if (!btn) return '';
          const text = (btn.innerText || '').replace(/\\s+/g, ' ').trim();
          return text || btn.getAttribute('aria-label') || '';
        }).catch(() => '');

        await cleanupMarkers(page);

        if (!submitted) {
          let what;
          if (dialogHit) {
            what = sendStarted ? TEXT.dialogAfterSend : TEXT.dialog;
          } else {
            what = clicked || enterPressed ? TEXT.sendUnconfirmed : TEXT.noSendButton;
          }
          emit({ ok: false, maybeSent: sendStarted, error: what + " " + formatDiag(inspection, convUrl) });
        } else {
          emit({
            ok: true,
            taskSpaceName: NAME,
            convUrl,
            appliedModeLabel,
            done: false,
            prevCount: baseline.prevCount || 0,
            prevLastText: baseline.prevLastText || "",
            prevBlockSignatures: Array.isArray(baseline.prevBlockSignatures) ? baseline.prevBlockSignatures : [],
          });
        }
      }
    }
  }
} catch (err) {
  emit({ ok: false, maybeSent: sendStarted, textLeft, error: err instanceof Error ? err.message : String(err), detail: err?.detail });
}
`.trim()
}

export function buildWebPollScript(
  taskSpaceName: string,
  marker = RESULT_MARKER,
  baseline?: WebBaselineState | null,
  tab: WebTab = baseline ?? {},
): string {
  return `
const NAME = ${JSON.stringify(taskSpaceName)};
const MARKER = ${JSON.stringify(marker)};
const BASELINE = ${JSON.stringify(baseline ?? null)};

function emit(obj) {
  console.log(MARKER + JSON.stringify(obj));
}

try {
  const spaces = await listTaskSpaces();
  const entry = spaces.find((s) => s.name === NAME);
  if (!entry) {
    emit({ reachable: false, busy: false, done: false, spaceMissing: true });
  } else {
    const task = ${buildTaskSpaceAcquireJs(false)};
    const page = task.page(${JSON.stringify(tab.pageLabel ?? 'p1')});
    const url = await page.evaluate(() => location.href);
    if (url.includes("accounts.google.com")) {
      emit({ reachable: true, busy: false, done: false, needsLogin: true });
    } else {
      const state = await page.evaluate((base) => {
        const readNumber = ${readConversationNumber.toString()};
        const isOwn = ${isOwnConversation.toString()};
        // What another conversation says is no reply to this round, which goes on until its own can be seen again.
        if (!isOwn(document, readNumber(location.href), base)) return { busy: true };
        const extractFn = ${extractGeminiWebState.toString()};
        const serFn = ${serializeGeminiMessageElement.toString()};
        const res = extractFn(document, base, serFn);
        return {
          busy: Boolean(res && (res.busy || res.handedOver)),
          responseCount: (res && res.responseCount) || 0,
          text: (res && res.text) || "",
          source: (res && res.source) || "selector",
          hasResponseToolbar: Boolean(res && res.hasResponseToolbar),
          gaveUp: Boolean(res && res.gaveUp),
          url: location.href,
        };
      }, BASELINE);
      emit({
        reachable: true,
        busy: Boolean(state.busy),
        done: false,
        responseText: state.text || "",
        responseCount: state.responseCount || 0,
        source: state.source || "selector",
        hasResponseToolbar: Boolean(state.hasResponseToolbar),
        gaveUp: Boolean(state.gaveUp),
        convUrl: state.url,
      });
    }
  }
} catch (err) {
  emit({ reachable: false, busy: false, done: false, error: err instanceof Error ? err.message : String(err) });
}
`.trim()
}

/** How long a stop script looks. In Task mode Gemini was seen to go on for up to 6 seconds after it was told to stop. */
const WEB_STOP_MS = 15_000
/** How much of that a cancel may spend on a dispatch that has yet to say that it did not send. */
const UNSENT_WAIT_MS = 10_000

/**
 * Says `stopped` only if Gemini was seen to stop: it is not busy, and its conversation can be read. The page is never
 * left, because that stops nothing and takes the Stop button away from the user. In another Space of the same name there
 * is nothing to stop but the tasks that came after.
 */
export function buildWebStopScript(
  taskSpaceName: string,
  marker = RESULT_MARKER,
  baseline?: WebStage | null,
  tab: WebTab = baseline ?? {},
  limitMs = WEB_STOP_MS,
): string {
  return `
const NAME = ${JSON.stringify(taskSpaceName)};
const SPACE_ID = ${JSON.stringify(tab.spaceId ?? null)};
const MARKER = ${JSON.stringify(marker)};
const BASELINE = ${JSON.stringify(baseline ?? null)};
try {
  const spaces = await listTaskSpaces();
  const entry = spaces.find((s) => s.name === NAME && (SPACE_ID === null || s.id === SPACE_ID));
  if (!entry) {
    console.log(MARKER + JSON.stringify({ stopped: false, spaceMissing: true }));
  } else {
    const task = ${buildTaskSpaceAcquireJs(false)};
    const page = task.page(${JSON.stringify(tab.pageLabel ?? 'p1')});
    const until = Date.now() + ${limitMs};
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    // Says what the page shows. Either presses Stop, if it is there, or answers the dialog that Stop has opened.
    const look = (pressStop) => page.evaluate(({ pressStop, base }) => {
      const readNumber = ${readConversationNumber.toString()};
      const isOwn = ${isOwnConversation.toString()};
      // Another conversation is not stopped, and that it is not at work says nothing about this round.
      if (!isOwn(document, readNumber(location.href), base)) return { pressed: false, busy: true };
      const inspectFn = ${inspectGeminiWebPage.toString()};
      const extractFn = ${extractGeminiWebState.toString()};
      const info = inspectFn(document, { markTargets: pressStop, behindDialog: true });
      const reply = extractFn(document, base);
      const dialogs = Array.from(document.querySelectorAll('mat-dialog-container'));
      if (pressStop) for (const el of dialogs) el.setAttribute('data-gb-dialog', 'before');
      const opened = dialogs.filter((el) => el.getAttribute('data-gb-dialog') !== 'before');
      const seen = {
        pressed: false,
        // While only sub-agents are at work there is no Stop button, and nothing is stopped.
        busy: Boolean(info.busy || reply.handedOver) || opened.length > 0,
        reply: reply.responseCount > 0 ? reply.source : '',
        text: reply.text,
        asked: Boolean(document.querySelector('user-query, [data-test-id="user-query"], [data-testid="user-query"]')),
      };
      if (!pressStop) {
        const confirm = 'response-generation-cancel-dialog button[data-test-id="confirm-cancel-button"]';
        opened.map((el) => el.querySelector(confirm)).find(Boolean)?.click();
        return seen;
      }
      const all = (root) => Array.from(root.querySelectorAll('*')).flatMap((el) => [el, ...(el.shadowRoot ? all(el.shadowRoot) : [])]);
      const marked = all(document);
      const stopBtn = marked.find((el) => el.getAttribute('data-gb-stop') === '1');
      for (const el of marked) {
        for (const a of ['data-gb-composer', 'data-gb-send', 'data-gb-picker', 'data-gb-task', 'data-gb-stop']) {
          if (el.hasAttribute(a)) el.removeAttribute(a);
        }
      }
      if (stopBtn) {
        stopBtn.click();
        seen.pressed = true;
      }
      return seen;
    }, { pressStop, base: BASELINE }).catch(() => ({ pressed: false, busy: true })); // Not seen to stop, so not stopped.

    let stopped = false;
    let first = await look(true);
    if (!first.pressed) {
      // Either the reply has just been finished, or Stop is there and was not recognized. Then the reply goes on.
      const earlier = first;
      await wait(3000);
      first = await look(true);
      stopped = !first.pressed && !earlier.busy && !first.busy && Boolean(first.text) && first.text === earlier.text;
    }
    while (first.pressed && !stopped && Date.now() < until) {
      await wait(400);
      const now = await look(false);
      // While Gemini stops, the page is drawn anew, and for a while the reply cannot be found where it was. A reply
      // that had not begun may get its element only now. If there was none yet, the question has to do.
      stopped = !now.busy && (now.reply === 'selector' || (first.reply ? now.reply === first.reply : Boolean(now.reply || now.asked)));
    }
    console.log(MARKER + JSON.stringify({ stopped, pressed: first.pressed }));
  }
} catch {
  console.log(MARKER + JSON.stringify({ stopped: false }));
}
`.trim()
}

export class GeminiWebDriver implements WebDriver {
  readonly runner: EgoCommandRunner
  private readonly language: () => BridgeLanguage
  private readonly writtenText = new Map<string, string>()
  private readonly unreachableStreaks = new Map<string, number>()

  private readonly sleep: (ms: number) => Promise<void>

  /** `language` is asked each time there is something to say, so a change of the setting counts at once. */
  constructor(options?: {
    runner?: EgoCommandRunner
    sleep?: (ms: number) => Promise<void>
    language?: () => BridgeLanguage
  }) {
    this.language = options?.language ?? (() => 'zh')
    this.runner = options?.runner ?? new DefaultEgoRunner(this.language)
    this.sleep = options?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  private get text(): ReasonText {
    return reasonText(this.language())
  }

  async dispatch(input: WebDispatchInput): Promise<WebDispatchOutput> {
    const spaceName = input.slot.taskSpaceName || `gemini-bridge-web-${input.slot.index}`
    this.writtenText.delete(input.resultPath)
    this.unreachableStreaks.delete(input.resultPath)
    const stagePath = getStagePath(input.resultPath)
    rmSync(stagePath, { force: true })
    const script = buildWebDispatchScript({
      taskSpaceName: spaceName,
      tab: input.slot,
      prompt: input.prompt,
      webMode: input.webMode ?? 'chat',
      model: input.model ?? null,
      thinkingLevel: input.thinkingLevel ?? null,
      modelMenuKeywords: input.modelMenuKeywords ?? null,
      stagePath,
      recordPath: input.recordPath,
      resultPath: input.resultPath,
      language: this.language(),
    })
    const res = await this.runner.runScript(script, input.egoServerName, Math.min(60000, input.timeoutSec * 1000))
    // Only a file: that is what the script writes there.
    const sendStarted = statSync(stagePath, { throwIfNoEntry: false })?.isFile() ?? false
    const stage = loadStage(input.resultPath)
    const parsed = parseEgoFromStreams<
      Omit<WebDispatchOutput, 'textLeft'> & {
        textLeft?: boolean
        prevCount?: number
        prevLastText?: string
        prevBlockSignatures?: string[]
      }
    >(res.stdout, res.stderr)
    const { pageLabel, spaceId } = parsed ?? stage ?? {}
    // Either one is enough to doubt it, and it takes both to rule it out.
    const maybeSent = !parsed?.ok && (sendStarted || Boolean(parsed?.maybeSent))
    // Also for a send nobody saw: to stop it, the question has to be told from the reply.
    if (parsed?.ok || maybeSent) {
      const anchor = makePromptAnchor(input.prompt)
      saveBaseline(input.resultPath, {
        pageLabel,
        spaceId,
        prevCount: typeof parsed?.prevCount === 'number' ? parsed.prevCount : 0,
        prevLastText: typeof parsed?.prevLastText === 'string' ? parsed.prevLastText : '',
        promptFirstLine: anchor.promptFirstLine,
        promptLastLine: anchor.promptLastLine,
        promptSnippet: anchor.promptSnippet,
        promptNorm: anchor.promptNorm,
        prevBlockSignatures: Array.isArray(parsed?.prevBlockSignatures)
          ? parsed.prevBlockSignatures.filter((s): s is string => typeof s === 'string')
          : [],
        writtenText: undefined,
        unreachableStreak: 0,
      })
    }
    // Only now: a cancel that finds neither file takes the round for one that was not sent.
    try {
      rmSync(stagePath, { force: true })
    } catch {
      // the next dispatch on this path clears it
    }
    if (parsed) {
      return {
        ok: parsed.ok,
        taskSpaceName: parsed.taskSpaceName,
        pageLabel,
        spaceId,
        convUrl: parsed.convUrl,
        appliedModeLabel: cleanAppliedModeLabel(parsed.appliedModeLabel),
        responseText: parsed.responseText,
        done: parsed.done,
        maybeSent,
        notSent: !parsed.ok && !sendStarted && parsed.maybeSent === false,
        textLeft: parsed.textLeft ? this.text.textLeft.web : undefined,
        error: parsed.error,
        detail: parsed.detail,
        needsLogin: parsed.needsLogin,
      }
    }
    // ego-browser prints only after the script ends, so a killed script leaves just the stage file. Without
    // that file nothing is proven either: the script may still be running when it is looked for.
    return {
      ok: false,
      pageLabel,
      spaceId,
      maybeSent,
      notSent: res.started === false,
      error: res.stderr.trim() || res.stdout.trim() || this.text.webUnreadableReply,
    }
  }

  async poll(slot: SlotRecord, resultPath: string, egoServerName: string): Promise<WebPollOutput> {
    const spaceName = slot.taskSpaceName || `gemini-bridge-web-${slot.index}`
    const baseline = loadBaseline(resultPath)
    const script = buildWebPollScript(spaceName, RESULT_MARKER, baseline, baseline ?? slot)
    const res = await this.runner.runScript(script, egoServerName, 25000)
    const parsed = parseEgoFromStreams<{
      reachable: boolean
      busy: boolean
      spaceMissing?: boolean
      needsLogin?: boolean
      responseText?: string
      responseCount?: number
      source?: 'selector' | 'structural'
      hasResponseToolbar?: boolean
      gaveUp?: boolean
      /** Only of its own conversation. */
      convUrl?: string | null
      error?: string | null
    }>(res.stdout, res.stderr)

    const persistPollState = (patch: {
      writtenText?: string | undefined
      unreachableStreak?: number
    }) => {
      if (!baseline) return
      saveBaseline(resultPath, {
        ...baseline,
        writtenText: patch.writtenText,
        unreachableStreak: patch.unreachableStreak,
      })
    }
    const before = this.writtenText.get(resultPath) ?? baseline?.writtenText

    const currentStreak =
      this.unreachableStreaks.get(resultPath) ?? baseline?.unreachableStreak ?? 0

    if (!parsed) {
      const streak = currentStreak + 1
      if (streak < 3) {
        this.unreachableStreaks.set(resultPath, streak)
        persistPollState({ writtenText: before, unreachableStreak: streak })
        return { reachable: true, busy: true, done: false }
      }
      this.unreachableStreaks.delete(resultPath)
      persistPollState({ unreachableStreak: 0 })
      return {
        reachable: false,
        busy: false,
        done: false,
        error: res.stderr.trim() || this.text.webStateUnreadable,
      }
    }
    if (parsed.needsLogin) {
      this.unreachableStreaks.delete(resultPath)
      this.writtenText.delete(resultPath)
      persistPollState({ writtenText: undefined, unreachableStreak: 0 })
      return {
        reachable: parsed.reachable,
        busy: false,
        done: false,
        needsLogin: true,
        error: parsed.error ?? this.text.webSignInExpired,
      }
    }
    if (!parsed.reachable) {
      const msg = parsed.error ?? ''
      if (parsed.spaceMissing) {
        this.unreachableStreaks.delete(resultPath)
        this.writtenText.delete(resultPath)
        persistPollState({ writtenText: undefined, unreachableStreak: 0 })
        return {
          reachable: false,
          busy: false,
          done: false,
          error: this.text.webSpaceMissing(spaceName),
        }
      }
      const streak = currentStreak + 1
      if (streak < 3) {
        this.unreachableStreaks.set(resultPath, streak)
        persistPollState({ writtenText: before, unreachableStreak: streak })
        return { reachable: true, busy: true, done: false }
      }
      this.unreachableStreaks.delete(resultPath)
      persistPollState({ unreachableStreak: 0 })
      return {
        reachable: false,
        busy: false,
        done: false,
        error: msg || null,
      }
    }
    this.unreachableStreaks.delete(resultPath)
    // The address names a new conversation only after some seconds.
    if (baseline && !baseline.conversation) {
      baseline.conversation = readConversationNumber(parsed.convUrl ?? '') || undefined
      if (baseline.conversation) saveBaseline(resultPath, baseline)
    }

    const text = (parsed.responseText ?? '').trim()
    const count = typeof parsed.responseCount === 'number' ? parsed.responseCount : 0
    const source = parsed.source === 'structural' ? 'structural' : 'selector'

    const isStalePreviousReply =
      source === 'selector' &&
      baseline !== null &&
      ((count > 0 && count <= baseline.prevCount) ||
        (count === 0 && text.length > 0 && text === baseline.prevLastText))

    // Without the notice an empty turn says nothing. One was seen in a research whose report came in the turn after it.
    const hasFailed = !text && parsed.gaveUp === true
    // Only the toolbar below a reply says that it is written to its end, or else the line that it was stopped. A page that
    // shows neither is not understood, and then the task goes on until its time is up rather than end with half a reply.
    const isWritten =
      !parsed.busy &&
      !isStalePreviousReply &&
      (text !== '' || hasFailed) &&
      source === 'selector' &&
      parsed.hasResponseToolbar !== false
    // It takes two looks in a row. An opening has its toolbar about 0.1 seconds before the sub-agents can be seen.
    const hasEnded = isWritten && text === before
    const writtenText = isWritten && !hasEnded ? text : undefined
    if (writtenText === undefined) this.writtenText.delete(resultPath)
    else this.writtenText.set(resultPath, writtenText)
    if (writtenText !== before || currentStreak > 0) persistPollState({ writtenText, unreachableStreak: 0 })
    return {
      reachable: true,
      busy: !hasEnded,
      done: hasEnded && !hasFailed,
      gaveUp: hasEnded && hasFailed,
      responseText: isStalePreviousReply ? '' : text,
      convUrl: parsed.convUrl ?? null,
    }
  }

  async stopTask(
    slot: SlotRecord,
    egoServerName: string,
    resultPath: string,
    isUnsent?: () => boolean,
  ): Promise<StopOutcome> {
    const spaceName = slot.taskSpaceName || `gemini-bridge-web-${slot.index}`
    let left = WEB_STOP_MS
    if (isUnsent && !existsSync(getStagePath(resultPath))) {
      // The script that would send it looks for the cancel first, and then the dispatch says that it did not send.
      while (!isUnsent() && !existsSync(getBaselinePath(resultPath)) && left > WEB_STOP_MS - UNSENT_WAIT_MS) {
        await this.sleep(250)
        left -= 250
      }
    }
    if (isUnsent?.()) return 'not_sent'
    // The first of these files is there once the round has been sent or may have been, the second while it is being sent.
    const baseline = loadBaseline(resultPath)
    const sent = baseline ?? loadStage(resultPath)
    const script = buildWebStopScript(spaceName, RESULT_MARKER, sent, sent ?? slot, left)
    const res = await this.runner.runScript(script, egoServerName, left + 5000)
    const parsed = parseEgoFromStreams<{ stopped?: boolean; pressed?: boolean; spaceMissing?: boolean }>(
      res.stdout,
      res.stderr,
    )
    const isSent = [getStagePath(resultPath), getBaselinePath(resultPath)].some((file) => existsSync(file))
    // Then nothing was pressed. Without a tab there is nothing to stop, and else the dispatch has yet to say what it did.
    if (!isSent) return parsed?.spaceMissing ? 'not_sent' : false
    // Closing the tab does not stop Gemini. And if there was no second file yet, what stood still may be the question or
    // the task before, so only pressing Stop tells.
    return Boolean(parsed?.stopped && (baseline || parsed.pressed))
  }
}
