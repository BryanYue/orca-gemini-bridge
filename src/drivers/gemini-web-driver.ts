import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { atomicWriteJson } from '../core/config.ts'
import { resolveEgoBrowserBin } from '../core/paths.ts'
import {
  getWebModelMenuKeywords,
  WEB_THINKING_MENU_LABELS,
  type GeminiModel,
  type ThinkingLevel,
  type WebMode,
} from '../core/model-tier.ts'
import type { SlotRecord } from '../core/types.ts'
import type { WebDispatchInput, WebDispatchOutput, WebDriver, WebPollOutput } from './driver.ts'

export interface EgoCommandRunner {
  runScript(script: string, serverName: string, timeoutMs: number): Promise<{
    ok: boolean
    stdout: string
    stderr: string
  }>
}

interface WebBaselineState {
  prevCount: number
  prevLastText: string
}

function getBaselinePath(resultPath: string): string {
  return path.join(path.dirname(resultPath), '.web-baseline.json')
}

function saveBaseline(resultPath: string, state: WebBaselineState): void {
  try {
    atomicWriteJson(getBaselinePath(resultPath), state, 0o600)
  } catch {
    // non-fatal best effort
  }
}

function loadBaseline(resultPath: string): WebBaselineState | null {
  try {
    const p = getBaselinePath(resultPath)
    if (!existsSync(p)) return null
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Partial<WebBaselineState>
    if (typeof raw.prevCount === 'number' && typeof raw.prevLastText === 'string') {
      return { prevCount: raw.prevCount, prevLastText: raw.prevLastText }
    }
    return null
  } catch {
    return null
  }
}

export class DefaultEgoRunner implements EgoCommandRunner {
  runScript(script: string, serverName: string, timeoutMs: number): Promise<{
    ok: boolean
    stdout: string
    stderr: string
  }> {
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
        resolve({ ok: false, stdout, stderr: `${stderr}\nego-browser 执行超时` })
      }, timeoutMs)

      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok: false, stdout, stderr: err.message })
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
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed) return null
  const zhMatch = collapsed.match(/当前模式为\s*[“"「『]?([^”"」』]+)[”"」』]?/)
  if (zhMatch && zhMatch[1]?.trim()) {
    return zhMatch[1].trim()
  }
  const enMatch = collapsed.match(/current mode is\s*[“"']?([^”"']+)[”"']?/i)
  if (enMatch && enMatch[1]?.trim()) {
    return enMatch[1].trim()
  }
  const stripped = collapsed
    .replace(/^(?:打开模式选择器|Open mode picker)[，,：:\s-]*/i, '')
    .trim()
  return stripped || null
}

// Self-contained serializer injected into ego-browser page.evaluate via .toString().
// Keep body free of external helpers and TypeScript-only expressions.
export function serializeGeminiMessageElement(root: any): string {
  if (!root) return ''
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
    if (isSkippedElement(node)) return ''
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
  if (!result) {
    return String(root.innerText || root.textContent || '').trim()
  }
  return result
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
  prompt: string
  isFollowup: boolean
  webMode?: WebMode
  model?: GeminiModel | null
  thinkingLevel?: ThinkingLevel | null
  modelMenuKeywords?: string | null
  convUrl?: string | null
  marker?: string
}): string {
  const marker = params.marker ?? RESULT_MARKER
  const webMode: WebMode = params.webMode ?? 'chat'
  const modelKeywords = params.model
    ? getWebModelMenuKeywords(params.model, params.modelMenuKeywords)
    : []
  const thinkingLabels = params.thinkingLevel
    ? WEB_THINKING_MENU_LABELS[params.thinkingLevel]
    : null

  return `
const NAME = ${JSON.stringify(params.taskSpaceName)};
const PROMPT = ${JSON.stringify(params.prompt)};
const IS_FOLLOWUP = ${JSON.stringify(params.isFollowup)};
const WEB_MODE = ${JSON.stringify(webMode)};
const MODEL_KEYWORDS = ${JSON.stringify(modelKeywords)};
const THINKING_ZH = ${JSON.stringify(thinkingLabels?.zh ?? '')};
const THINKING_EN = ${JSON.stringify(thinkingLabels?.en ?? '')};
const CONV_URL = ${JSON.stringify(params.convUrl ?? '')};
const MARKER = ${JSON.stringify(marker)};

function emit(obj) {
  console.log(MARKER + JSON.stringify(obj));
}

async function selectModelAndThinking(page) {
  if (MODEL_KEYWORDS.length === 0 && !THINKING_ZH) return;

  if (MODEL_KEYWORDS.length > 0) {
    const curLabel = await page.evaluate(() => {
      const btn = document.querySelector('button[aria-label^="打开模式选择器"], button[aria-label^="Open mode picker"]');
      return btn ? (btn.getAttribute('aria-label') || btn.innerText || '') : '';
    }).catch(() => '');
    const lowerCur = curLabel.toLowerCase();
    const alreadyMatches = MODEL_KEYWORDS.some((kw) => lowerCur.includes(kw.toLowerCase()));
    if (!alreadyMatches) {
      const opened = await page.click('loc=css:button[aria-label^="打开模式选择器"]').then(() => true)
        .catch(() => page.click('loc=css:button[aria-label^="Open mode picker"]').then(() => true).catch(() => false));
      if (opened) {
        await new Promise((r) => setTimeout(r, 400));
        await page.evaluate((kws) => {
          const items = Array.from(document.querySelectorAll('[role="menuitemradio"], [role="option"]'));
          for (const kw of kws) {
            const target = kw.toLowerCase();
            const hit = items.find((el) => {
              const firstLine = (el.innerText || '').trim().split(/\\r?\\n/)[0] || '';
              return firstLine.toLowerCase().includes(target);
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
    const opened = await page.click('loc=css:button[aria-label^="打开模式选择器"]').then(() => true)
      .catch(() => page.click('loc=css:button[aria-label^="Open mode picker"]').then(() => true).catch(() => false));
    if (opened) {
      await new Promise((r) => setTimeout(r, 350));
      const clickedSub = await page.click('text=思考等级').then(() => true)
        .catch(() => page.click('text=Thinking level').then(() => true).catch(() => false));
      if (clickedSub) {
        await new Promise((r) => setTimeout(r, 400));
        await page.evaluate(({ zh, en }) => {
          const items = Array.from(document.querySelectorAll('[role="menuitemradio"], [role="option"]'));
          const hit = items.find((el) => {
            const firstToken = (el.innerText || '').trim().split(/\\s+/)[0] || '';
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

try {
  const spaces = await listTaskSpaces();
  const entry = spaces.find((s) => s.name === NAME);
  const task = ${buildTaskSpaceAcquireJs(true)};

  const page = task.page("p1");
  const curUrl = await page.evaluate(() => location.href).catch(() => "");
  if (IS_FOLLOWUP) {
    if (CONV_URL && curUrl !== CONV_URL && CONV_URL.startsWith("https://gemini.google.com/app/")) {
      await page.goto(CONV_URL);
      await new Promise((r) => setTimeout(r, 1800));
    } else if (!curUrl || !curUrl.startsWith("https://gemini.google.com/")) {
      await page.goto("https://gemini.google.com/app");
      await new Promise((r) => setTimeout(r, 2200));
    }
  } else {
    await page.goto("https://gemini.google.com/app");
    await new Promise((r) => setTimeout(r, 1800));
  }

  const checkUrl = await page.evaluate(() => location.href);
  if (checkUrl.includes("accounts.google.com")) {
    emit({ ok: false, needsLogin: true, error: "ego-browser 中的 Gemini 网页版未登录，请先在 ego lite 打开 gemini.google.com 登录个人账号" });
  } else {
    const snapBefore = String(await page.snapshot());
    if (snapBefore.includes("登录") && !snapBefore.includes("为 Gemini 输入提示") && !snapBefore.includes("Enter a prompt for Gemini")) {
      emit({ ok: false, needsLogin: true, error: "检测到 Gemini 网页版处于未登录状态" });
    } else {
      let taskReady = true;
      if (WEB_MODE === "task") {
        const taskClicked = await page.click('loc=role:button[name="任务"]').then(() => true)
          .catch(() => page.click('loc=role:button[name="Task"]').then(() => true).catch(() => false));
        await new Promise((r) => setTimeout(r, 500));
        if (!taskClicked) {
          const snapTask = String(await page.snapshot().catch(() => ""));
          taskReady = snapTask.includes("描述任务") || snapTask.includes("Describe a task");
        }
      }

      if (!taskReady) {
        emit({ ok: false, error: "未能切换到 Gemini 网页版「任务」模式（未找到任务按钮）" });
      } else {
        await selectModelAndThinking(page);

        const baseline = await page.evaluate(() => {
          const extractMessageMarkdown = ${serializeGeminiMessageElement.toString()};
          const items = Array.from(document.querySelectorAll('message-content, .model-response-text'));
          const msgItems = Array.from(document.querySelectorAll('message-content'));
          const chosen = msgItems.length > 0 ? msgItems : items;
          const last = chosen.length > 0 ? chosen[chosen.length - 1] : null;
          return {
            prevCount: msgItems.length,
            prevLastText: last ? extractMessageMarkdown(last) : "",
          };
        }).catch(() => ({ prevCount: 0, prevLastText: "" }));

        const snapInput = String(await page.snapshot());
        const boxSel = snapInput.includes("为 Gemini 输入提示")
          ? 'loc=role:textbox[name="为 Gemini 输入提示"]'
          : 'loc=role:textbox[name="Enter a prompt for Gemini"]';
        await page.fill(boxSel, PROMPT);
        await new Promise((r) => setTimeout(r, 350));
        const snapAfterFill = String(await page.snapshot());
        const sendSel = snapAfterFill.includes('aria-label="发送消息"')
          ? 'loc=css:button[aria-label="发送消息"]'
          : snapAfterFill.includes('aria-label="发送"')
            ? 'loc=css:button[aria-label="发送"]'
            : 'loc=css:button[aria-label="Send message"]';
        const clicked = await page.click(sendSel).then(() => true).catch(() => false);
        let enterPressed = false;
        if (!clicked) {
          enterPressed = await page.keyboard?.press?.("Enter").then(() => true).catch(() => false);
        }

        let submitted = false;
        let convUrl = checkUrl;
        for (let i = 0; i < 5; i++) {
          await new Promise((r) => setTimeout(r, 400));
          const probe = await page.evaluate((prevCount) => {
            const hasStop = Boolean(document.querySelector('button[aria-label*="停止"], button[aria-label*="Stop"]'));
            const msgCount = document.querySelectorAll('message-content').length;
            const box = document.querySelector('[role="textbox"]');
            const boxText = box ? (box.innerText || box.textContent || "").trim() : "";
            return {
              hasStop,
              msgCount,
              hasBox: Boolean(box),
              boxText,
              url: location.href,
            };
          }, baseline.prevCount).catch(() => null);
          if (probe) {
            convUrl = probe.url || convUrl;
            if (probe.hasStop || probe.msgCount > baseline.prevCount || probe.url !== checkUrl || (probe.hasBox && probe.boxText.length === 0)) {
              submitted = true;
              break;
            }
          }
        }

        const appliedModeLabel = await page.evaluate(() => {
          const btn = document.querySelector('button[aria-label^="打开模式选择器"], button[aria-label^="Open mode picker"]');
          if (!btn) return '';
          const text = (btn.innerText || '').replace(/\\s+/g, ' ').trim();
          return text || btn.getAttribute('aria-label') || '';
        }).catch(() => '');

        if (!clicked && !enterPressed && !submitted) {
          emit({ ok: false, error: "未能点击发送按钮且未检测到消息提交" });
        } else {
          emit({
            ok: true,
            taskSpaceName: NAME,
            convUrl,
            appliedModeLabel,
            done: false,
            prevCount: baseline.prevCount,
            prevLastText: baseline.prevLastText,
          });
        }
      }
    }
  }
} catch (err) {
  emit({ ok: false, error: err instanceof Error ? err.message : String(err) });
}
`.trim()
}

export function buildWebPollScript(taskSpaceName: string, marker = RESULT_MARKER): string {
  return `
const NAME = ${JSON.stringify(taskSpaceName)};
const MARKER = ${JSON.stringify(marker)};

function emit(obj) {
  console.log(MARKER + JSON.stringify(obj));
}

try {
  const spaces = await listTaskSpaces();
  const entry = spaces.find((s) => s.name === NAME);
  if (!entry) {
    emit({ reachable: false, busy: false, done: false, error: "网页版 TaskSpace 不存在：" + NAME });
  } else {
    const task = ${buildTaskSpaceAcquireJs(false)};
    const page = task.page("p1");
    const url = await page.evaluate(() => location.href);
    if (url.includes("accounts.google.com")) {
      emit({ reachable: true, busy: false, done: false, needsLogin: true, error: "Gemini 网页版登录态已失效" });
    } else {
      const state = await page.evaluate(() => {
        const extractMessageMarkdown = ${serializeGeminiMessageElement.toString()};
        const stopBtn = document.querySelector('button[aria-label*="停止"], button[aria-label*="Stop"]');
        const msgNodes = Array.from(document.querySelectorAll('message-content'));
        const fallbackNodes = msgNodes.length > 0
          ? msgNodes
          : Array.from(document.querySelectorAll('.model-response-text'));
        const last = fallbackNodes.length > 0 ? fallbackNodes[fallbackNodes.length - 1] : null;
        const text = last ? extractMessageMarkdown(last) : "";
        return {
          busy: Boolean(stopBtn),
          responseCount: msgNodes.length,
          text,
          url: location.href,
        };
      });
      emit({
        reachable: true,
        busy: Boolean(state.busy),
        done: false,
        responseText: state.text || "",
        responseCount: state.responseCount || 0,
        convUrl: state.url || url,
      });
    }
  }
} catch (err) {
  emit({ reachable: false, busy: false, done: false, error: err instanceof Error ? err.message : String(err) });
}
`.trim()
}

export function buildWebStopScript(taskSpaceName: string, marker = RESULT_MARKER): string {
  return `
const NAME = ${JSON.stringify(taskSpaceName)};
const MARKER = ${JSON.stringify(marker)};
try {
  const spaces = await listTaskSpaces();
  const entry = spaces.find((s) => s.name === NAME);
  if (!entry) {
    console.log(MARKER + JSON.stringify({ stopped: true }));
  } else {
    const task = ${buildTaskSpaceAcquireJs(false)};
    const page = task.page("p1");
    const stopped = await page.evaluate(() => {
      const stopBtn = document.querySelector('button[aria-label*="停止"], button[aria-label*="Stop"]');
      if (stopBtn) {
        stopBtn.click();
        return true;
      }
      return false;
    });
    console.log(MARKER + JSON.stringify({ stopped: Boolean(stopped) }));
  }
} catch {
  console.log(MARKER + JSON.stringify({ stopped: false }));
}
`.trim()
}

export class GeminiWebDriver implements WebDriver {
  readonly runner: EgoCommandRunner
  private readonly lastSeenText = new Map<string, { text: string; stableCount: number }>()
  private readonly unreachableStreaks = new Map<string, number>()

  constructor(options?: { runner?: EgoCommandRunner }) {
    this.runner = options?.runner ?? new DefaultEgoRunner()
  }

  async dispatch(input: WebDispatchInput): Promise<WebDispatchOutput> {
    const spaceName = input.slot.taskSpaceName || `gemini-bridge-web-${input.slot.index}`
    this.lastSeenText.delete(spaceName)
    const script = buildWebDispatchScript({
      taskSpaceName: spaceName,
      prompt: input.prompt,
      isFollowup: input.isFollowup,
      webMode: input.webMode ?? 'chat',
      model: input.model ?? null,
      thinkingLevel: input.thinkingLevel ?? null,
      modelMenuKeywords: input.modelMenuKeywords ?? null,
      convUrl: input.slot.convId,
    })
    const res = await this.runner.runScript(script, input.egoServerName, Math.min(60000, input.timeoutSec * 1000))
    const parsed = parseEgoFromStreams<
      WebDispatchOutput & { prevCount?: number; prevLastText?: string }
    >(res.stdout, res.stderr)
    if (parsed) {
      if (parsed.ok) {
        saveBaseline(input.resultPath, {
          prevCount: typeof parsed.prevCount === 'number' ? parsed.prevCount : 0,
          prevLastText: typeof parsed.prevLastText === 'string' ? parsed.prevLastText : '',
        })
      }
      return {
        ok: parsed.ok,
        taskSpaceName: parsed.taskSpaceName,
        convUrl: parsed.convUrl,
        appliedModeLabel: cleanAppliedModeLabel(parsed.appliedModeLabel),
        responseText: parsed.responseText,
        done: parsed.done,
        error: parsed.error,
        needsLogin: parsed.needsLogin,
      }
    }
    return {
      ok: false,
      error: res.stderr.trim() || res.stdout.trim() || 'ego-browser 返回无法解析',
    }
  }

  async poll(slot: SlotRecord, resultPath: string, egoServerName: string): Promise<WebPollOutput> {
    const spaceName = slot.taskSpaceName || `gemini-bridge-web-${slot.index}`
    const script = buildWebPollScript(spaceName)
    const res = await this.runner.runScript(script, egoServerName, 25000)
    const parsed = parseEgoFromStreams<{
      reachable: boolean
      busy: boolean
      needsLogin?: boolean
      responseText?: string
      responseCount?: number
      convUrl?: string | null
      error?: string | null
    }>(res.stdout, res.stderr)

    if (!parsed) {
      const streak = (this.unreachableStreaks.get(resultPath) ?? 0) + 1
      if (streak < 3) {
        this.unreachableStreaks.set(resultPath, streak)
        return { reachable: true, busy: true, done: false }
      }
      this.unreachableStreaks.delete(resultPath)
      return {
        reachable: false,
        busy: false,
        done: false,
        error: res.stderr.trim() || '读取 Gemini 网页版状态失败',
      }
    }
    if (parsed.needsLogin) {
      this.unreachableStreaks.delete(resultPath)
      return {
        reachable: parsed.reachable,
        busy: false,
        done: false,
        needsLogin: true,
        error: parsed.error ?? null,
      }
    }
    if (!parsed.reachable) {
      const msg = parsed.error ?? ''
      if (msg.includes('TaskSpace 不存在')) {
        this.unreachableStreaks.delete(resultPath)
        return {
          reachable: false,
          busy: false,
          done: false,
          error: msg || null,
        }
      }
      const streak = (this.unreachableStreaks.get(resultPath) ?? 0) + 1
      if (streak < 3) {
        this.unreachableStreaks.set(resultPath, streak)
        return { reachable: true, busy: true, done: false }
      }
      this.unreachableStreaks.delete(resultPath)
      return {
        reachable: false,
        busy: false,
        done: false,
        error: msg || null,
      }
    }
    this.unreachableStreaks.delete(resultPath)

    const text = (parsed.responseText ?? '').trim()
    const count = typeof parsed.responseCount === 'number' ? parsed.responseCount : 0
    const baseline = loadBaseline(resultPath)

    const isStalePreviousReply =
      baseline !== null &&
      ((count > 0 && count <= baseline.prevCount) ||
        (count === 0 && text.length > 0 && text === baseline.prevLastText))

    if (parsed.busy || !text || isStalePreviousReply) {
      if (text && !isStalePreviousReply) {
        this.lastSeenText.set(spaceName, { text, stableCount: 0 })
      }
      return {
        reachable: true,
        busy: true,
        done: false,
        responseText: isStalePreviousReply ? '' : text,
        convUrl: parsed.convUrl ?? null,
      }
    }

    const prev = this.lastSeenText.get(spaceName)
    if (prev && prev.text === text) {
      const nextCount = prev.stableCount + 1
      this.lastSeenText.set(spaceName, { text, stableCount: nextCount })
      if (nextCount >= 1) {
        this.lastSeenText.delete(spaceName)
        return {
          reachable: true,
          busy: false,
          done: true,
          responseText: text,
          convUrl: parsed.convUrl ?? null,
        }
      }
      return {
        reachable: true,
        busy: true,
        done: false,
        responseText: text,
        convUrl: parsed.convUrl ?? null,
      }
    }
    this.lastSeenText.set(spaceName, { text, stableCount: 0 })
    return {
      reachable: true,
      busy: true,
      done: false,
      responseText: text,
      convUrl: parsed.convUrl ?? null,
    }
  }

  async stopTask(slot: SlotRecord, egoServerName: string): Promise<boolean> {
    const spaceName = slot.taskSpaceName || `gemini-bridge-web-${slot.index}`
    const script = buildWebStopScript(spaceName)
    const res = await this.runner.runScript(script, egoServerName, 15000)
    const parsed = parseEgoFromStreams<{ stopped?: boolean }>(res.stdout, res.stderr)
    return Boolean(parsed?.stopped)
  }
}
