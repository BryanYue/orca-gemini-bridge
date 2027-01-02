// Every way a task can fail or wait, once in each language: codes, slots and what may be sent again are the same,
// and only the words differ. The drivers, the orchestrator and the store are the real ones; Gemini is made up.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { createMcpHandler } from '../src/cli/mcp-server.ts'
import { loadConfig, saveConfig } from '../src/core/config.ts'
import type { BridgeLanguage } from '../src/core/i18n.ts'
import { withLock } from '../src/core/lock.ts'
import { BridgeError, BridgeOrchestrator } from '../src/core/orchestrator.ts'
import { getEventsPath, getTaskPath } from '../src/core/paths.ts'
import {
  bindPollerPidLocked,
  ensureSlots,
  loadSlots,
  loadTask,
  reapDeadLeasesLocked,
  saveSlots,
  saveTask,
} from '../src/core/store.ts'
import type { TaskRecord } from '../src/core/types.ts'
import { GeminiAppDriver } from '../src/drivers/gemini-app-driver.ts'
import { GeminiWebDriver } from '../src/drivers/gemini-web-driver.ts'
import { FakeGeminiApp } from './support/fake-gemini-app.ts'
import { runDispatchScript, type FakePageOptions } from './support/fake-gemini-page.ts'
import { withStateSandbox } from './support/sandbox.ts'
import { askServer, CHINESE, runQuietly } from './support/surfaces.ts'
import './support/on-macos.ts'

const LANGUAGES = ['zh', 'en'] as const
/** No process has this pid, so it stands for a poller that died. */
const DEAD_PID = 2 ** 31 - 2
const PIN = 'Bridge Slot 1'

type Printed = { ok: boolean; stdout: string; stderr: string; started?: boolean }
const json = (result: object): Printed => ({ ok: true, stdout: `__GEMINI_BRIDGE_JSON__:${JSON.stringify(result)}`, stderr: '' })
const silent = (): Printed => ({ ok: false, stdout: '', stderr: '' })

function createLab(stateDir: string, language: BridgeLanguage) {
  const project = path.join(stateDir, 'project')
  mkdirSync(project)
  const setLanguage = (to: BridgeLanguage) => saveConfig({ ...loadConfig(stateDir), language: to }, stateDir)
  saveConfig({ language, maxAppSlots: 1, maxWebSlots: 1, queueTimeoutSec: 1, approvalTimeoutMin: 10 }, stateDir)
  ensureSlots(loadConfig(stateDir), stateDir)
  const configured = () => loadConfig(stateDir).language

  const app = new FakeGeminiApp()
  app.nextTitle = 'Tidy up the backlog'
  const web = {
    page: {} as FakePageOptions,
    /** Runs before a dispatch script does, or in its place if it returns something. */
    beforeSend: null as ((stagePath: string) => Printed | void) | null,
    poll: () => json({ reachable: true, busy: true }),
    stop: () => json({ stopped: true }),
  }
  const orch = new BridgeOrchestrator({
    stateDir,
    now: () => app.clock,
    sleep: app.sleep,
    appDriver: new GeminiAppDriver({ computer: app, sleep: app.sleep, stateDir, language: configured }),
    webDriver: new GeminiWebDriver({
      language: configured,
      runner: {
        runScript: async (script) => {
          if (script.includes('JSON.stringify({ stopped')) return web.stop()
          const stagePath = script.match(/^const STAGE_PATH = (".*");$/m)?.[1]
          if (!stagePath) return web.poll()
          const early = web.beforeSend?.(JSON.parse(stagePath) as string)
          return early ?? { ok: true, stdout: (await runDispatchScript(script, web.page)).lines.join('\n'), stderr: '' }
        },
      },
    }),
  })
  return {
    app,
    web,
    orch,
    project,
    stateDir,
    setLanguage,
    startWeb: (mode?: 'web_task') => orch.startTask({ briefText: 'Compare two caches', target: 'web', mode }),
    startApp: () => orch.startTask({ briefText: 'Tidy up', target: 'app', projectDir: project }),
    slot: (id: string) => loadSlots(stateDir).find((slot) => slot.id === id)!,
    async finish(task: TaskRecord): Promise<TaskRecord> {
      if (task.target === 'app') {
        writeFileSync(task.resultPath, 'ok\nDONE\n')
        assert.equal((await orch.pollOnce(task.id))?.status, 'done')
        app.open!.state = 'idle'
        return task
      }
      const slots = loadSlots(stateDir)
      Object.assign(slots.find((slot) => slot.id === task.slotId)!, { status: 'idle', currentTaskId: null, leasePid: null })
      saveSlots(slots, stateDir)
      return saveTask({ ...loadTask(task.id, stateDir)!, status: 'done', finishedAt: app.clock }, stateDir)
    },
    /** Slot 1 as `prepare-slots` leaves it. */
    pin(...titles: string[]) {
      const slots = loadSlots(stateDir)
      const mountDir = realpathSync.native(project)
      Object.assign(slots.find((slot) => slot.id === 'app-1')!, { convTitle: PIN, mountDir, status: 'idle' })
      saveSlots(slots, stateDir)
      app.conversations = titles.map((title, i) => ({ name: `chat-${i}`, title, sent: ['hello'], state: 'idle' as const }))
      app.open = app.conversations.find((conv) => conv.title !== PIN) ?? null
    },
    /** Takes lines out of what the window shows. */
    hide(line: RegExp) {
      const render = app.render.bind(app)
      app.render = () => render().split('\n').filter((text) => !line.test(text)).join('\n')
    },
    /** What pressing Send does from now on. */
    onSend(press: { ok: boolean; error?: string }) {
      const [click, setValue] = [app.click.bind(app), app.setValue.bind(app)]
      let typed = false
      app.setValue = async (...args) => {
        typed = true
        return setValue(...args)
      }
      app.click = async (...args) => (typed ? press : click(...args))
    },
  }
}
type Lab = ReturnType<typeof createLab>

/** Everything `lab` holds afterwards, apart as codes and as words. */
async function look(t: TestContext, lab: Lab, act: (lab: Lab) => Promise<{ id: string } | void>) {
  let id: string | undefined
  let refused: Error | null = null
  try {
    id = (await act(lab))?.id
  } catch (err) {
    // Not a TypeError and the like, which would be English in both.
    assert.ok(err instanceof BridgeError || (err as Error).constructor === Error, String(err))
    refused = err as Error
    id = lab.orch.listTasks()[0]?.id
  }
  const { stateDir } = lab
  const words = refused ? [refused.message] : []
  const events = existsSync(getEventsPath(stateDir)) ? readFileSync(getEventsPath(stateDir), 'utf8') : ''
  words.push(events, JSON.stringify(loadSlots(stateDir)))
  const task = id ? loadTask(id, stateDir)! : null
  let attention: { code?: string; phase?: string; retry_safe?: boolean; next_steps?: string[] } = {}
  if (task) {
    const reply = await askServer(createMcpHandler({ orchestrator: lab.orch, stateDir }), 'tools/call', {
      name: 'status',
      arguments: { task_id: task.id },
    })
    attention = (JSON.parse(reply) as { attention?: typeof attention }).attention ?? {}
    // However it ended: it says how to release its slot if, and only if, that waits for the user.
    const releases = attention.next_steps?.some((step) => step.includes(`slots --release ${task.slotId}`)) ?? false
    const held = loadSlots(stateDir).some((slot) => slot.id === task.slotId && slot.status === 'error')
    assert.equal(releases, held, `${task.reason}: ${task.error}`)
    words.push(JSON.stringify(task), reply, (await runQuietly(t, ['status', '--task-id', task.id])).text)
  }
  return {
    error: refused?.message ?? task?.error ?? task?.approvalReason ?? null,
    words: words.join('\n'),
    codes: {
      refused: refused instanceof BridgeError ? refused.code : refused !== null,
      status: task?.status,
      reason: task?.reason,
      maybeSent: task?.maybeSent,
      notSent: task?.notSent,
      clamped: task?.permissionClamped,
      rounds: task?.followups.length,
      attention: [attention.code, attention.phase, attention.retry_safe],
      slots: loadSlots(stateDir).map((slot) => [slot.id, slot.status, slot.lastError !== null]),
      events: events.split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { kind: string }).kind),
    },
  }
}

const timeOut = async ({ orch }: Lab, task: TaskRecord) => orch.pollUntilSettled(task.id, 1)
const web = (over: Partial<Lab['web']>) => async (lab: Lab) => {
  Object.assign(lab.web, over)
  return lab.startWeb()
}
const goesOn = ({ app }: Lab) => {
  app.onStop = () => {
    app.open!.state = 'running'
  }
}
const asks = async (lab: Lab, permission: 'ask' | 'safe_auto', card: { folder?: string; question?: string }) => {
  saveConfig({ ...loadConfig(lab.stateDir), defaultPermission: permission }, lab.stateDir)
  const task = await lab.startApp()
  Object.assign(lab.app.open!, { state: 'waiting', ...card })
  await lab.app.sleep(3_000)
  await lab.orch.pollOnce(task.id)
  return task
}
const loseThePoller = async (lab: Lab, task: TaskRecord) => {
  saveTask({ ...loadTask(task.id, lab.stateDir)!, workerPid: DEAD_PID }, lab.stateDir)
  saveSlots(loadSlots(lab.stateDir).map((slot) => ({ ...slot, leasePid: slot.leasePid && DEAD_PID })), lab.stateDir)
  await reapDeadLeasesLocked(lab.stateDir)
  return task
}

const SCENARIOS: Array<[name: string, act: (lab: Lab) => Promise<{ id: string } | void>]> = [
  ['Web, no input box', web({ page: { composerFound: false } })],
  ['Web, the prompt is not entered', web({ page: { fillWorks: false } })],
  ['Web, a dialog instead of a Send button', web({ page: { sendFound: false, dialog: true } })],
  ['Web, a dialog after Send', web({ page: { dialog: true, missedProbes: null } })],
  ['Web, Send does nothing', web({ page: { missedProbes: null } })],
  ['Web, neither Send nor Enter works', web({ page: { clickWorks: false, enterWorks: false } })],
  ['Web, not signed in', web({ page: { needsLogin: true } })],
  ['Web, no Task mode', (lab) => lab.startWeb('web_task')],
  // A directory in its place makes the write fail.
  ['Web, no stage file', web({ beforeSend: (stage) => void mkdirSync(stage) })],
  ['Web, killed before it printed', web({ beforeSend: silent })],
  ['Web, killed after it was about to send', web({ beforeSend: (stage) => (writeFileSync(stage, ''), silent()) })],
  ['Web, a follow-up is not sent', async (lab) => {
    const task = await lab.finish(await lab.startWeb())
    lab.web.page = { composerFound: false }
    return lab.orch.startFollowup({ taskId: task.id, text: 'more' })
  }],
  ['Web, signed out while it runs', async (lab) => {
    const task = await lab.startWeb()
    lab.web.poll = () => json({ reachable: true, busy: false, needsLogin: true })
    await lab.orch.pollOnce(task.id)
    return task
  }],
  ['Web, its browser space is gone', async (lab) => {
    const task = await lab.startWeb()
    lab.web.poll = () => json({ reachable: false, spaceMissing: true })
    await lab.orch.pollOnce(task.id)
    return task
  }],
  ['Web, the page cannot be read', async (lab) => {
    const task = await lab.startWeb()
    lab.web.poll = silent
    for (let i = 0; i < 3; i++) await lab.orch.pollOnce(task.id)
    return task
  }],
  ['Web, Gemini gives up', async (lab) => {
    const task = await lab.startWeb()
    lab.web.poll = () => json({ reachable: true, ending: 'gave_up', responseText: 'A', responseCount: 1, source: 'selector' })
    for (let i = 0; i < 2; i++) await lab.orch.pollOnce(task.id)
    return task
  }],
  ...['A', ''].map((responseText): (typeof SCENARIOS)[number] => [
    `Web, stopped in the browser ${responseText ? 'in the middle' : 'before its first word'}`,
    async (lab) => {
      const task = await lab.startWeb()
      lab.web.poll = () => json({ reachable: true, ending: 'stopped', responseText, responseCount: 1, source: 'selector' })
      for (let i = 0; i < 2; i++) await lab.orch.pollOnce(task.id)
      return task
    },
  ]),
  ['Web, timed out and stopped', async (lab) => timeOut(lab, await lab.startWeb())],
  ['Web, timed out and not stopped', async (lab) => ((lab.web.stop = silent), timeOut(lab, await lab.startWeb()))],
  ['Web, cancelled and not stopped', async (lab) => ((lab.web.stop = silent), lab.orch.cancel((await lab.startWeb()).id))],
  ['Web, its slot is gone', async (lab) => {
    const task = await lab.startWeb()
    saveSlots([], lab.stateDir)
    await lab.orch.pollOnce(task.id)
    return task
  }],
  ['Web, its poller died', async (lab) => loseThePoller(lab, await lab.startWeb())],
  ['Web, its poller did not start', async (lab) => {
    const task = await lab.startWeb()
    await bindPollerPidLocked(task.id, task.slotId, null, lab.stateDir)
    return task
  }],

  ['App, the window cannot be read', async (lab) => ((lab.app.getAppState = async () => ({ ok: false }) as never), lab.startApp())],
  ['App, it does not start', async (lab) => {
    lab.app.getAppState = async () => ({ ok: false }) as never
    lab.app.launchAppBackground = async () => ({ ok: false }) as never
    return lab.startApp()
  }],
  ['App, no New chat button', async (lab) => (lab.hide(/发起新对话/), lab.startApp())],
  ['App, a text in the input box', async (lab) => ((lab.app.draft = 'where to go in May'), lab.startApp())],
  ['App, a follow-up and a text in the input box', async (lab) => {
    const task = await lab.finish(await lab.startApp())
    lab.app.draft = 'where to go in May'
    return lab.orch.startFollowup({ taskId: task.id, text: 'more' })
  }],
  ['App, another conversation is opened before Send', async (lab) => {
    const setValue = lab.app.setValue.bind(lab.app)
    lab.app.conversations = [{ name: 'chat', title: 'Lunch', sent: ['hello'], state: 'idle' }]
    lab.app.setValue = async (...args) => ((lab.app.open = lab.app.conversation('chat')), setValue(...args))
    return lab.startApp()
  }],
  ['App, no input box', async (lab) => (lab.hide(/text entry area/), lab.startApp())],
  ['App, the prompt is not entered', async (lab) => ((lab.app.setValue = async () => ({ ok: false }) as never), lab.startApp())],
  ['App, no Send button', async (lab) => (lab.hide(/提交/), lab.startApp())],
  ['App, Send returns an error', async (lab) => (lab.onSend({ ok: false }), lab.startApp())],
  ['App, Send does nothing', async (lab) => (lab.onSend({ ok: true }), lab.startApp())],
  ['App, the slot has no conversation', async (lab) => (lab.pin('Lunch'), lab.startApp())],
  ['App, the slot has two conversations', async (lab) => (lab.pin('Lunch', PIN, PIN), lab.startApp())],
  ['App, the sidebar cannot be read', async (lab) => (lab.pin('Lunch', PIN), lab.hide(/列表 边栏/), lab.startApp())],
  ['App, the conversation of the slot does not open', async (lab) => {
    lab.pin('Lunch', PIN)
    lab.app.click = async () => ({ ok: true })
    return lab.startApp()
  }],
  ['App, a slot has to be set up by hand', async (lab) => void (await lab.orch.prepareAppSlots({ mountDir: lab.project }))],
  ['App, the folder for its files is a symlink', async (lab) => {
    const elsewhere = path.join(lab.stateDir, 'elsewhere')
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, path.join(lab.project, '.gemini-bridge'))
    return lab.startApp()
  }],
  ['App, its conversation is gone', async (lab) => {
    const task = await lab.finish(await lab.startApp())
    lab.app.conversations = []
    lab.app.open = null
    return lab.orch.startFollowup({ taskId: task.id, text: 'more' })
  }],
  ['App, waits for the user', (lab) => asks(lab, 'ask', { folder: 'project' })],
  ['App, a card nobody knows', (lab) => asks(lab, 'safe_auto', { question: 'Is that all right?' })],
  ['App, a card that is allowed by itself', (lab) => asks(lab, 'safe_auto', { folder: 'project' })],
  ['App, nobody answered the card', async (lab) => {
    const task = await asks(lab, 'ask', { folder: 'project' })
    await lab.app.sleep(11 * 60_000)
    await lab.orch.pollOnce(task.id)
    return task
  }],
  ['App, nobody answered the card and it goes on', async (lab) => {
    const task = await asks(lab, 'ask', { folder: 'project' })
    lab.app.onDeny = () => {
      lab.app.open!.state = 'waiting'
    }
    await lab.app.sleep(11 * 60_000)
    await lab.orch.pollOnce(task.id)
    return task
  }],
  ['App, timed out and stopped', async (lab) => timeOut(lab, await lab.startApp())],
  ['App, timed out and not stopped', async (lab) => (goesOn(lab), timeOut(lab, await lab.startApp()))],
  ['App, its poller died', async (lab) => loseThePoller(lab, await lab.startApp())],
  ['App, less permission than set', async (lab) => {
    saveConfig({ ...loadConfig(lab.stateDir), defaultPermission: 'safe_auto' }, lab.stateDir)
    return lab.orch.startTask({ briefText: 'x', target: 'app', projectDir: lab.project, permissionCap: 'ask' })
  }],
  ['App, more permission than set', (lab) =>
    lab.orch.startTask({ briefText: 'x', target: 'app', projectDir: lab.project, permissionCap: 'full_access' })],
  ['A result too long to show', async (lab) => {
    const task = await lab.startApp()
    writeFileSync(task.resultPath, `${'word '.repeat(5_000)}\nDONE\n`)
    await lab.orch.pollOnce(task.id)
    return task
  }],
  ['The slots stay locked', ({ stateDir }) =>
    withLock('slots', () => withLock('slots', () => {}, { stateDir, timeoutMs: 0 }), { stateDir })],
  ['No slot is free', async (lab) => (await lab.startWeb(), lab.startWeb())],
  ['A follow-up while it runs', async (lab) => lab.orch.startFollowup({ taskId: (await lab.startWeb()).id, text: 'more' })],
  ['A follow-up while another task has the slot', async (lab) => {
    const task = await lab.finish(await lab.startWeb())
    await lab.startWeb()
    return lab.orch.startFollowup({ taskId: task.id, text: 'more' })
  }],
  ['A follow-up while the slot waits for the user', async (lab) => {
    goesOn(lab)
    const task = await lab.orch.cancel((await lab.startApp()).id)
    return lab.orch.startFollowup({ taskId: task.id, text: 'more' })
  }],
]

/** The errors that say something else than in 0.2.0, and those next to them that do not. */
const SAID: Record<string, Record<BridgeLanguage, string>> = {
  'Web, a dialog instead of a Send button': {
    zh: '网页弹出了对话框 [diag: ',
    en: 'The page opened a dialog [diag: ',
  },
  'Web, Gemini gives up': {
    zh: 'Gemini 没有写完这一轮就放弃了',
    en: 'Gemini gave up before it had finished this answer',
  },
  'Web, timed out and stopped': {
    zh: '任务执行超过 1 分钟，已停止并返回当前进度',
    en: 'The task ran for more than 1 min. It was stopped, and its progress so far was kept.',
  },
  'App, a text in the input box': {
    zh: '没能在 Gemini.app 换到新对话，输入框里有没发出去的文字。请先清空，再点开侧边栏里的任意一条对话，然后重新派发',
    en: 'Could not get to a new chat in Gemini.app, and its input box has a text that was not sent. Clear the box, open any conversation in the sidebar, then dispatch the task again.',
  },
  'App, timed out and not stopped': {
    zh: '任务执行超过 1 分钟，但没能确认 Gemini 已停下，槽位留着等手动释放',
    en: 'The task ran for more than 1 min. Could not confirm that Gemini has stopped. The slot stays held until you release it.',
  },
  'App, nobody answered the card': {
    zh: '等待审批超过 10 分钟，已自动中止并返回已有中间进度',
    en: 'The task waited more than 10 min for approval. It was stopped, and its progress so far was kept.',
  },
  'App, nobody answered the card and it goes on': {
    zh: '等待审批超过 10 分钟，但没能确认 Gemini 已停下，槽位留着等手动释放',
    en: 'The task waited more than 10 min for approval. Could not confirm that Gemini has stopped. The slot stays held until you release it.',
  },
  'App, a follow-up and a text in the input box': {
    zh: 'Gemini.app 的输入框里有没发出去的内容，所以没有写入，也没有发送。请先把它发出去或清空',
    en: 'There is something in the input box of Gemini.app that was not sent, so nothing was written there. Send it or clear the box first.',
  },
  'App, another conversation is opened before Send': {
    zh: '发送之前，Gemini.app 被切到了别的对话，所以没有发送。这次的文字留在了现在这条对话的输入框里，请先删掉',
    en: 'Gemini.app was switched to another conversation before Send was pressed, so nothing was sent. The text is in the input box of that conversation now. Delete it there first.',
  },
  'App, its poller died': { zh: '后台轮询进程已意外退出', en: 'The background poller exited unexpectedly' },
  'App, the slot has two conversations': {
    zh: '侧边栏有 2 条名为「Bridge Slot 1」的对话，无法确定用哪一条；请在 Gemini.app 里只留一条叫这个名字',
    en: 'The sidebar has 2 conversations named "Bridge Slot 1", so it is unclear which one to use. Keep only one with that name in Gemini.app.',
  },
  'No slot is free': {
    zh: '槽位全忙且等待超过 1s，可调大并发槽位',
    en: 'No slot became free within 1 s. You can raise the number of slots.',
  },
  'A follow-up while another task has the slot': {
    zh: '原槽位 web-1 当前忙碌，请稍后再试',
    en: 'Slot web-1 of this task is busy',
  },
  'A follow-up while the slot waits for the user': {
    zh: '原槽位 app-1 在等手动释放，暂不可追问',
    en: 'Slot app-1 of this task is waiting for you to release it',
  },
}

/** What Gemini.app, which is set to Chinese here, wrote on a card. It is quoted. */
const ON_CARD = /要授予对“[^”]*”的访问权限吗？|搜索文件夹/g

test('in either language a task ends the same way, and in English nothing about it is Chinese', async (t) => {
  const unchecked = new Set(Object.keys(SAID))
  for (const [name, act] of SCENARIOS) {
    const seen = {} as Record<BridgeLanguage, Awaited<ReturnType<typeof look>>>
    for (const language of LANGUAGES) {
      await withStateSandbox(async (stateDir) => {
        seen[language] = await look(t, createLab(stateDir, language), act)
      })
      const said = SAID[name]?.[language]
      if (said) assert.equal(said.endsWith('[diag: ') ? seen[language].error?.slice(0, said.length) : seen[language].error, said)
    }
    unchecked.delete(name)
    assert.deepEqual(seen.en.codes, seen.zh.codes, name)
    if (seen.zh.error !== null) assert.match(seen.zh.error, CHINESE, name)
    const chinese = seen.en.words.replaceAll(ON_CARD, '').split('\n').filter((line) => CHINESE.test(line))
    assert.deepEqual(chinese, [], name)
  }
  assert.deepEqual([...unchecked], [])
})

for (const language of LANGUAGES) {
  const fact = { zh: '任务执行超过 1 分钟', en: 'The task ran for more than 1 min' }[language]

  test(`a task that timed out says so before it is known whether Gemini stops (${language})`, async () => {
    await withStateSandbox(async (stateDir) => {
      const lab = createLab(stateDir, language)
      const failures = () =>
        readFileSync(getEventsPath(stateDir), 'utf8').split('\n').filter((line) => line.includes('"task_failed"'))
      const task = await lab.startWeb()
      const meanwhile: unknown[] = []
      lab.web.stop = () => {
        const { status, reason, error } = loadTask(task.id, stateDir)!
        meanwhile.push([status, reason, error, failures().length, lab.slot('web-1').status])
        lab.app.clock += 5_000
        return silent()
      }
      const ended = await timeOut(lab, task)
      assert.deepEqual(meanwhile, [['failed', 'timeout', fact, 0, 'busy']])
      assert.ok(ended.error!.length > fact.length && ended.error!.startsWith(fact), ended.error!)
      assert.deepEqual(loadTask(task.id, stateDir), ended)
      // One event, with the words of the record and the time at which the task ended.
      assert.deepEqual(failures().map((line) => JSON.parse(line)), [
        { ts: ended.finishedAt, taskId: task.id, kind: 'task_failed', message: ended.error },
      ])
      assert.equal(lab.slot('web-1').status, 'error')
    })
  })

  test(`so does one that nobody approved in time (${language})`, async () => {
    await withStateSandbox(async (stateDir) => {
      const lab = createLab(stateDir, language)
      const task = await asks(lab, 'ask', { folder: 'project' })
      const meanwhile: unknown[] = []
      lab.app.onDeny = () => meanwhile.push(loadTask(task.id, stateDir)!.error)
      await lab.app.sleep(11 * 60_000)
      await lab.orch.pollOnce(task.id)
      assert.deepEqual(meanwhile, [{ zh: '等待审批超过 10 分钟', en: 'The task waited more than 10 min for approval' }[language]])
    })
  })

  test(`a follow-up that began while the round before was being stopped keeps its record (${language})`, async () => {
    await withStateSandbox(async (stateDir) => {
      const lab = createLab(stateDir, language)
      saveConfig({ ...loadConfig(stateDir), maxWebSlots: 2 }, stateDir)
      ensureSlots(loadConfig(stateDir), stateDir)
      const task = await lab.startWeb()
      let asked: Promise<TaskRecord> | undefined
      lab.web.stop = () => {
        asked = lab.orch.startFollowup({ taskId: task.id, text: 'more' })
        return silent()
      }
      await timeOut(lab, task)
      const followup = await asked!
      assert.deepEqual([followup.status, followup.slotId, followup.error], ['running', 'web-2', null])
      assert.deepEqual(loadTask(task.id, stateDir), followup)
      assert.deepEqual([lab.slot('web-1').status, lab.slot('web-2').status], ['error', 'busy'])
    })
  })

  test(`a task that timed out just as it lost its slot only says that it timed out (${language})`, async () => {
    await withStateSandbox(async (stateDir) => {
      const lab = createLab(stateDir, language)
      const task = await lab.startWeb()
      let stops = 0
      lab.web.stop = () => {
        stops += 1
        return silent()
      }
      lab.web.poll = () => {
        saveSlots([], stateDir)
        lab.app.clock += 2 * 60_000
        return json({ reachable: true, busy: true })
      }
      const ended = await timeOut(lab, task)
      assert.deepEqual([ended.status, ended.reason, ended.error, stops], ['failed', 'timeout', fact, 0])
      const last = readFileSync(getEventsPath(stateDir), 'utf8').trim().split('\n').at(-1)!
      assert.deepEqual(JSON.parse(last), { ts: ended.finishedAt, taskId: task.id, kind: 'task_failed', message: fact })
    })
  })
}

test('an error is stored in the language of its moment and stays as it was written', async (t) => {
  await withStateSandbox(async (stateDir) => {
    const lab = createLab(stateDir, 'zh')
    const record = (id: string) => readFileSync(getTaskPath(id, stateDir), 'utf8')
    lab.web.page = { composerFound: false }
    const chinese = await lab.startWeb()
    // As 0.2.0 left it, when the stop had not been confirmed either.
    const old = '任务执行超过 45 分钟，已停止并返回当前进度'
    saveTask({ ...loadTask(chinese.id, stateDir)!, id: 'old', reason: 'timeout', error: old }, stateDir)

    lab.web.page = {}
    const running = await lab.startWeb()
    lab.setLanguage('en')
    lab.web.poll = silent
    for (let i = 0; i < 3; i++) await lab.orch.pollOnce(running.id)
    assert.equal(loadTask(running.id, stateDir)!.error, 'Could not read the Gemini page')

    const ids = ['old', chinese.id, running.id]
    const before = ids.map(record)
    for (const language of ['en', 'zh'] as const) {
      lab.setLanguage(language)
      await reapDeadLeasesLocked(stateDir)
      const handle = createMcpHandler({ orchestrator: lab.orch, stateDir })
      for (const id of ids) {
        const { error } = loadTask(id, stateDir)!
        const reply = JSON.parse(await askServer(handle, 'tools/call', { name: 'status', arguments: { task_id: id } })) as TaskRecord
        assert.equal(reply.error, error)
        assert.ok((await runQuietly(t, ['status', '--task-id', id])).text.includes(`\n${error}\n`))
        assert.equal((await lab.orch.waitForTask(id, 1)).error, error)
      }
      assert.deepEqual(ids.map(record), before)
    }
    assert.equal(loadTask('old', stateDir)!.error, old)
  })
})
