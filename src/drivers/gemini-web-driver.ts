import { existsSync, rmSync, statSync } from 'node:fs'
import type { BridgeLanguage } from '../core/i18n.ts'
import { reasonText, type ReasonText } from '../core/reasons.ts'
import type { SlotRecord, WebTab } from '../core/types.ts'
import type { StopOutcome, WebDispatchInput, WebDispatchOutput, WebDriver, WebEnding, WebPollOutput } from './driver.ts'
import { buildTaskSpaceAcquireJs, DefaultEgoRunner, parseEgoFromStreams, RESULT_MARKER, type EgoCommandRunner } from './ego-browser.ts'
import {
  buildWebPollScript,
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
import { buildWebDispatchScript, cleanAppliedModeLabel } from './web-send.ts'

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
export { buildWebDispatchScript, cleanAppliedModeLabel } from './web-send.ts'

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
