import type { WebTab } from '../core/types.ts'
import { buildTaskSpaceAcquireJs, RESULT_MARKER } from './ego-browser.ts'
import { extractGeminiWebState, inspectGeminiWebPage, isOwnConversation, pageTools, readConversationNumber } from './web-page.ts'
import type { WebStage } from './web-round-files.ts'

/** How long a stop script looks. In Task mode Gemini was seen to go on for up to 6 seconds after it was told to stop. */
export const WEB_STOP_MS = 15_000
/** How much of that a cancel may spend on a dispatch that has yet to say that it did not send. */
export const UNSENT_WAIT_MS = 10_000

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
      const pageTools = ${pageTools.toString()};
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
