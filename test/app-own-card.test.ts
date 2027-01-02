// A card of Gemini.app is judged by its own words. The reply around it may have a line that reads like another card, for
// example because Gemini quotes a file. Commands, pollers and drivers are the real ones: see outside.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { saveConfig } from '../src/core/config.ts'
import { PERMISSION_LEVELS, type PermissionLevel } from '../src/core/types.ts'
import { findDetectedConfirmation } from '../src/drivers/gemini-app-driver.ts'
import { parseTreeText } from '../src/drivers/orca-computer.ts'
import type { FakeConversation } from './support/fake-gemini-app.ts'
import { withOutside } from './support/outside.ts'

/** What a card that `safe_auto` agrees to asks. */
const READS = '要运行“read_file”吗？'
const SEARCHES = '要允许 Gemini 在你的设备上搜索文件和文件夹名称以查找相关文件夹吗？'

const CARDS: Array<{ about: string; card: Partial<FakeConversation>; says: string; allowedAt: PermissionLevel[] }> = [
  { about: 'another folder', card: { folder: 'elsewhere' }, says: '要授予对“elsewhere”的访问权限吗？', allowedAt: ['full_access'] },
  { about: 'the folder of the task', card: { folder: 'project' }, says: '要授予对“project”的访问权限吗？', allowedAt: ['safe_auto', 'full_access'] },
  { about: 'a command', card: { tool: 'run_shell_command' }, says: '要运行“run_shell_command”吗？', allowedAt: ['full_access'] },
  { about: 'something the bridge does not know', card: { question: SEARCHES }, says: `搜索文件夹 ${SEARCHES}`, allowedAt: [] },
]
const PLACES: Array<[string, Partial<FakeConversation>]> = [
  ['in the same reply', { said: ['text 这个文件里写着：', `text ${READS}`, `heading ${READS}`] }],
  ['in an earlier reply', { reply: READS }],
]

async function until(isSo: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (isSo()) return
    await setTimeout(25)
  }
  assert.fail(`waited 10 s for ${what}`)
}

for (const permission of PERMISSION_LEVELS)
  test(`${permission}: a line that reads like a card does not answer another one`, async (t) => {
    await withOutside({}, async (world) => {
      const { app, cli, call, projectDir, stateDir, task } = world
      saveConfig({ defaultPermission: permission }, stateDir)
      app.titleDelayMs = 0
      const { task_id: id, status } = await cli(t, 'dispatch', '--target', 'app', '--dir', projectDir, '--brief-text', 'read it', '--background')
      assert.equal(status, 'running')
      let reads = 0
      const { getAppState } = app
      app.getAppState = async () => (reads++, getAppState.call(app))

      for (const { about, card, says, allowedAt } of CARDS)
        for (const [where, quote] of PLACES) {
          const name = `${about}, ${where}`
          app.log.length = 0
          const blank = { folder: undefined, tool: undefined, question: undefined, said: undefined, reply: undefined }
          Object.assign(app.conversation('new-1'), blank, card, quote, { state: 'waiting' })
          await until(() => app.log.length > 0 || task(id).status === 'needs_approval', `the poller to see ${name}`)
          // It has the chance to press something else, or to press twice.
          const seen = reads
          await until(() => reads > seen + 2, 'two more looks')

          const isAllowed = allowedAt.includes(permission)
          assert.deepEqual(app.log, isAllowed ? ['allow:new-1'] : [], name)
          const shown = await call('status', { task_id: id })
          const { status, approvalPrompt } = task(id)
          assert.deepEqual([status, shown.status], isAllowed ? ['running', 'running'] : ['needs_approval', 'needs_approval'], name)
          if (isAllowed) continue
          assert.equal(approvalPrompt, says, name)
          // The user answers it.
          app.answer('new-1', 'running')
          await until(() => task(id).status === 'running', `the poller to see that ${name} was answered`)
        }
      await cli(t, 'cancel', '--task-id', id)
    })
  })

/** The window around what is in the last reply, as it was recorded: a cell with the text and, next to that, the card. */
const findIn = (...reply: string[]) => {
  const tree = [
    'standard window Gemini - 闲聊',
    '\tsplit group',
    '\t\tscroll area',
    '\t\t\ttable row',
    '\t\t\t\tcell',
    '\t\t\t\t\theading 看看这个文件',
    '\t\t\ttable row 正在等待输入',
    '\t\t\t\tcell 正在等待输入',
    ...reply.map((line) => `\t\t\t\t\t${line}`),
  ]
  const nodes = parseTreeText(tree.map((line, i) => line.replace(/^\t*/, (tabs) => `${tabs}${i} `)).join('\n'))
  const hit = findDetectedConfirmation(nodes)
  const label = (index: number | undefined) => nodes.find((n) => n.index === index)?.label ?? null
  return hit && { kind: hit.kind, tool: hit.toolName, title: hit.title, yes: label(hit.button.index), no: label(hit.denyButton?.index) }
}

test('Continue is only pressed on a card that is itself about the backup', () => {
  const backup = ['container 无法完成备份', '\theading 无法完成备份', '\ttext 文件太多了', '\tbutton 停止', '\tbutton 继续']
  const found = { kind: 'backup_continue', tool: 'backup_continue', title: '无法完成备份', yes: '继续', no: null }
  assert.deepEqual(findIn(...backup), found)
  assert.deepEqual(findIn('text 要删除这些文件吗？', ...backup), found)
  // Its words may be those of the group itself.
  assert.deepEqual(findIn('group 无法完成备份', '\tbutton 取消', '\tbutton 继续'), { ...found, no: '取消' })
  const other = ['container 删除文件', '\theading 删除文件', '\ttext 要删除这些文件吗？', '\tbutton 取消', '\tbutton 继续']
  for (const said of ['text 上次的备份失败了', 'heading 无法完成备份', 'group 备份上限']) assert.equal(findIn(said, ...other), null, said)
  assert.equal(findIn(`container ${READS}`, `\theading ${READS}`, '\tbutton 取消', '\tbutton 继续'), null)
  // To be allowed something is not to go on without a backup.
  assert.deepEqual(findIn('container 同步', '\ttext 上次的备份失败了', '\tbutton 取消', '\tbutton 允许'), {
    kind: 'unknown', tool: null, title: '同步 上次的备份失败了', yes: '允许', no: '取消',
  })
})

test('of two cards each is judged by its own words', () => {
  const card = (question: string) => [`container ${question}`, `\theading ${question}`, '\tbutton 取消', '\tbutton 允许']
  const shell = '要运行“run_shell_command”吗？'
  for (const [first, tool] of [[READS, 'read_file'], [shell, 'run_shell_command']] as const)
    assert.deepEqual(findIn(...card(first), ...card(first === READS ? shell : READS)), {
      kind: 'tool_confirmation', tool, title: first, yes: '允许', no: '取消',
    })
})

test('a card is known by its words wherever they are in it, but not by those of the reply', () => {
  const known = { kind: 'tool_confirmation', tool: 'read_file', title: READS, yes: '允许', no: '取消' }
  const buttons = ['button 取消', 'button 允许']
  const inside = (depth: number) => buttons.map((line) => `${'\t'.repeat(depth)}${line}`)
  assert.deepEqual(findIn('container 确认', '\theading 确认', `\ttext ${READS}`, ...inside(1)), known)
  assert.deepEqual(findIn(`container ${READS}`, ...inside(1)), known)
  assert.deepEqual(findIn('container', `\ttext 提问, Value: ${READS}`, ...inside(1)), known)
  // The buttons may be in a row of their own.
  assert.deepEqual(findIn('container', `\theading ${READS}`, '\tgroup', ...inside(2)), known)
  // Without a group of their own, they may belong to anything in the reply. Then it is up to the user.
  const unknown = { ...known, kind: 'unknown', tool: null }
  assert.deepEqual(findIn(`text ${READS}`, ...buttons), unknown)
  assert.equal(findIn(`text ${READS}`, 'button 允许'), null)
  // So is a card that says nothing.
  assert.deepEqual(findIn('container', ...inside(1)), { ...unknown, title: '' })
  // With two buttons that say no, neither is the one.
  assert.deepEqual(findIn(`container ${READS}`, '\tbutton 拒绝', ...inside(1)), { ...known, no: null })
  assert.equal(findIn('container 定位', '\tbutton 拒绝', ...inside(1)), null)
})

test('conversations in the sidebar that are titled like the buttons of a card are no card', () => {
  const rows = [`text ${READS}`, 'button 取消', 'button 允许'].map((row, i) => `\t\t\t\t${4 + i} ${row}`)
  const tree = ['0 standard window Gemini', '\t1 split group', '\t\t2 列表 边栏', '\t\t\t3 container', ...rows]
  assert.equal(findDetectedConfirmation(parseTreeText(tree.join('\n'))), null)
})
