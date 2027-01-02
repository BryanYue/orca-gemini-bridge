import { t, type BridgeLanguage } from '../core/i18n.ts'
import {
  getWebModelMenuKeywords,
  WEB_THINKING_MENU_LABELS,
  type GeminiModel,
  type ThinkingLevel,
  type WebMode,
} from '../core/model-tier.ts'
import { reasonText } from '../core/reasons.ts'
import type { WebTab } from '../core/types.ts'
import { buildTaskSpaceAcquireJs, RESULT_MARKER } from './ego-browser.ts'
import { serializeGeminiMessageElement } from './web-markdown.ts'
import {
  captureGeminiWebBaseline,
  extractGeminiWebState,
  inspectGeminiWebPage,
  isOwnConversation,
  pageTools,
  readConversationNumber,
} from './web-page.ts'
import { makePromptAnchor } from './web-round-files.ts'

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
    const pageTools = ${pageTools.toString()};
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
    const pageTools = ${pageTools.toString()};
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
        const pageTools = ${pageTools.toString()};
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
