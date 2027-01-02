import { existsSync, rmSync, statSync } from 'node:fs'
import { t, type BridgeLanguage } from '../core/i18n.ts'
import { reasonText, type ReasonText } from '../core/reasons.ts'
import {
  getWebModelMenuKeywords,
  WEB_THINKING_MENU_LABELS,
  type GeminiModel,
  type ThinkingLevel,
  type WebMode,
} from '../core/model-tier.ts'
import type { SlotRecord, WebTab } from '../core/types.ts'
import type { StopOutcome, WebDispatchInput, WebDispatchOutput, WebDriver, WebEnding, WebPollOutput } from './driver.ts'
import { buildTaskSpaceAcquireJs, DefaultEgoRunner, parseEgoFromStreams, RESULT_MARKER, type EgoCommandRunner } from './ego-browser.ts'
import { serializeGeminiMessageElement } from './web-markdown.ts'
import {
  buildWebPollScript,
  captureGeminiWebBaseline,
  extractGeminiWebState,
  inspectGeminiWebPage,
  isOwnConversation,
  readConversationNumber,
} from './web-page.ts'
import {
  getBaselinePath,
  getStagePath,
  loadBaseline,
  loadStage,
  makePromptAnchor,
  saveBaseline,
  type WebBaselineState,
  type WebStage,
} from './web-round-files.ts'

export { DefaultEgoRunner, parseEgoJsonResult, type EgoCommandResult, type EgoCommandRunner } from './ego-browser.ts'
export { serializeGeminiMessageElement } from './web-markdown.ts'
export {
  buildWebPollScript,
  captureGeminiWebBaseline,
  extractGeminiWebState,
  inspectGeminiWebPage,
  isOwnConversation,
  readConversationNumber,
} from './web-page.ts'
export { makePromptAnchor, type PromptAnchor, type WebBaselineState } from './web-round-files.ts'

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
    const compText = comp ? String(typeof comp.value === 'string' ? comp.value : comp.innerText || comp.textContent || '').replace(/\\s+/g, ' ').trim() : '';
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

/** How long a stop script looks. In Task mode Gemini was seen to go on for up to 6 seconds after it was told to stop. */
const WEB_STOP_MS = 15_000
/** How much of that a cancel may spend on a dispatch that has yet to say that it did not send. */
const UNSENT_WAIT_MS = 10_000

/**
 * Says `stopped` only if Gemini was seen to stop: after Stop was pressed it is not busy, and its conversation can be read.
 * If there is no Stop, the page has to say how the round has ended. It is never left, because that stops nothing and
 * takes the Stop button away from the user. In another Space of the same name there is nothing to stop but the tasks that
 * came after.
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
      const reply = extractFn(document, base, null, true);
      const dialogs = Array.from(document.querySelectorAll('mat-dialog-container'));
      if (pressStop) for (const el of dialogs) el.setAttribute('data-gb-dialog', 'before');
      const opened = dialogs.filter((el) => el.getAttribute('data-gb-dialog') !== 'before');
      const seen = {
        pressed: false,
        // While only sub-agents are at work there is no Stop button, and nothing is stopped.
        busy: Boolean(info.busy || reply.handedOver) || opened.length > 0,
        reply: reply.responseCount > 0 ? reply.source : '',
        ending: reply.ending,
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
    // What the page showed when Stop was pressed. Until then, how the round had ended at the last look.
    let first = null;
    let ending = null;
    for (;;) {
      const now = await look(!first);
      if (first) {
        // While Gemini stops, the page is drawn anew, and for a while the reply cannot be found where it was. A reply
        // that had not begun may get its element only now. If there was none yet, the question has to do.
        stopped = !now.busy && (now.reply === 'selector' || (first.reply ? now.reply === first.reply : Boolean(now.reply || now.asked)));
      } else {
        // There is nothing to press once the round has ended, which takes two looks in a row, as it does in a poll.
        stopped = Boolean(now.ending) && now.ending === ending;
        ending = now.ending;
        if (now.pressed) first = now;
      }
      if (stopped || Date.now() >= until) break;
      await wait(400);
    }
    console.log(MARKER + JSON.stringify({ stopped }));
  }
} catch {
  console.log(MARKER + JSON.stringify({ stopped: false }));
}
`.trim()
}

export class GeminiWebDriver implements WebDriver {
  readonly runner: EgoCommandRunner
  private readonly language: () => BridgeLanguage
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
      spaceMissing?: boolean
      needsLogin?: boolean
      // These only if the tab shows the conversation of the round.
      ending?: WebEnding | null
      responseText?: string
      responseCount?: number
      source?: 'selector' | 'structural'
      convUrl?: string | null
      error?: string | null
    }>(res.stdout, res.stderr)

    const keep = (patch: Pick<WebBaselineState, 'ending' | 'unreachableStreak'>) => {
      if (baseline) saveBaseline(resultPath, { ...baseline, ...patch })
    }
    const nothing = { ending: undefined, unreachableStreak: 0 }

    const currentStreak =
      this.unreachableStreaks.get(resultPath) ?? baseline?.unreachableStreak ?? 0

    if (!parsed) {
      const streak = currentStreak + 1
      if (streak < 3) {
        this.unreachableStreaks.set(resultPath, streak)
        keep({ unreachableStreak: streak })
        return { reachable: true }
      }
      this.unreachableStreaks.delete(resultPath)
      keep(nothing)
      return {
        reachable: false,
        error: res.stderr.trim() || this.text.webStateUnreadable,
      }
    }
    if (parsed.needsLogin) {
      this.unreachableStreaks.delete(resultPath)
      keep(nothing)
      return {
        reachable: parsed.reachable,
        needsLogin: true,
        error: parsed.error ?? this.text.webSignInExpired,
      }
    }
    if (!parsed.reachable) {
      const msg = parsed.error ?? ''
      if (parsed.spaceMissing) {
        this.unreachableStreaks.delete(resultPath)
        keep(nothing)
        return {
          reachable: false,
          error: this.text.webSpaceMissing(spaceName),
        }
      }
      const streak = currentStreak + 1
      if (streak < 3) {
        this.unreachableStreaks.set(resultPath, streak)
        keep({ unreachableStreak: streak })
        return { reachable: true }
      }
      this.unreachableStreaks.delete(resultPath)
      keep(nothing)
      return {
        reachable: false,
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

    // A page that does not say how the round has ended is not understood, and then the task goes on until its time is up
    // rather than end with half a reply. It takes two looks in a row that say the same: an opening has its toolbar about
    // 0.1 seconds before the sub-agents can be seen.
    const ending = parsed.ending && !isStalePreviousReply ? { how: parsed.ending, text } : undefined
    const before = baseline?.ending
    const isSame = ending?.how === before?.how && ending?.text === before?.text
    if (!isSame || currentStreak > 0) keep({ ending, unreachableStreak: 0 })
    return {
      reachable: true,
      ending: isSame ? ending?.how : undefined,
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
    const sent = loadBaseline(resultPath) ?? loadStage(resultPath)
    const script = buildWebStopScript(spaceName, RESULT_MARKER, sent, sent ?? slot, left)
    const res = await this.runner.runScript(script, egoServerName, left + 5000)
    const parsed = parseEgoFromStreams<{ stopped?: boolean; spaceMissing?: boolean }>(res.stdout, res.stderr)
    const isSent = [getBaselinePath(resultPath), getStagePath(resultPath)].some((file) => existsSync(file))
    // Without a tab a round that was not sent has nothing to stop. With one, the dispatch has yet to say that it did not
    // send. Once it is sent, closing the tab does not stop Gemini.
    if (!isSent && parsed?.spaceMissing) return 'not_sent'
    return Boolean(parsed?.stopped)
  }
}
