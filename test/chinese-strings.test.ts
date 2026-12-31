// Chinese in src/ either has its English next to it, or is one of the words below that are never shown.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const SRC = fileURLToPath(new URL('../src', import.meta.url))
// Han characters and the full-width punctuation around them.
const CHINESE = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u

/** What Gemini shows on screen, by the file that looks for it. Regular expressions in the drivers count as well. */
const ON_SCREEN: Record<string, string[]> = {
  'drivers/gemini-app-driver.ts': [
    '列表', '库', '图片', '已排定', '自定义', '视频', '笔记本', '新建笔记本', '全部', '新对话',
  ],
  'drivers/gemini-web-driver.ts': [
    '打开模式选择器', '思考等级', '思考層級', '描述任务', '描述任務', '是，取消',
  ],
  'drivers/orca-computer.ts': ['列表'],
  'core/model-tier.ts': ['快速', '思考', '深度', '自动', '低', '中', '高', '极高'],
}
/** What Gemini is told, by the function that words it. */
const PROMPTS: Record<string, string[]> = {
  'core/handoff.ts': ['buildAppInitialPrompt', 'buildAppFollowupPrompt', 'buildWebInitialPrompt', 'buildWebFollowupPrompt'],
}
/** The button that switches the panel to Chinese is for those who do not read English. */
const LANGUAGE_BUTTON = ['中文', '切换控制面板为简体中文', '简体中文']

const isText = (node: ts.Node): node is ts.LiteralLikeNode =>
  ts.isStringLiteralLike(node) ||
  ts.isTemplateHead(node) ||
  ts.isTemplateMiddleOrTemplateTail(node) ||
  ts.isRegularExpressionLiteral(node) ||
  ts.isJsxText(node)

function texts(root: ts.Node): ts.LiteralLikeNode[] {
  const found: ts.LiteralLikeNode[] = []
  const visit = (node: ts.Node): void => {
    if (isText(node)) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
  return found
}

const isEnglish = (node: ts.Node | undefined): boolean => {
  const words = node ? texts(node).filter((text) => text.text.trim()) : []
  return words.length > 0 && !words.some((text) => CHINESE.test(text.text))
}

const nameOf = (node: ts.Node): string | undefined =>
  (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isPropertyAssignment(node)) && node.name
    ? node.name.getText()
    : undefined

/** Whether `child` is the Chinese half of a pair that `parent` holds. */
function isPaired(child: ts.Node, parent: ts.Node, declared: Set<string>): boolean {
  // isEn ? 'text' : '文字'
  if (ts.isConditionalExpression(parent)) {
    return (
      child === parent.whenFalse && /\bisEn\b|=== 'en'/.test(parent.condition.getText()) && isEnglish(parent.whenTrue)
    )
  }
  // t('文字', 'text'), new ConfigRefusal('文字', 'text') and ['文字', 'text']
  const list = ts.isCallExpression(parent) || ts.isNewExpression(parent)
    ? parent.arguments
    : ts.isArrayLiteralExpression(parent) ? parent.elements : undefined
  if (list?.length === 2) return child === list[0] && isEnglish(list[1])
  // { zh: '文字', en: 'text' }
  if (ts.isObjectLiteralExpression(parent) && nameOf(child) === 'zh') {
    return isEnglish(parent.properties.find((property) => nameOf(property) === 'en'))
  }
  // const CLI_ZH: CliText = {...} next to const CLI_EN: CliText = {...}, where the type asks both for the same keys
  const table = ts.isVariableDeclaration(child) ? nameOf(child)! : ''
  return /(?:^|_)ZH(?:_|$)/.test(table) && declared.has(table.replace('ZH', 'EN'))
}

/** Every piece of Chinese in `source` that could reach a user who has set English. */
function unpaired(file: string, source: string): string[] {
  const root = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const declared = new Set(root.statements.filter(ts.isVariableStatement).flatMap((s) => s.declarationList.declarations.map((d) => d.name.getText())))
  return texts(root)
    .filter((node) => {
      if (!CHINESE.test(node.text)) return false
      if (ts.isRegularExpressionLiteral(node) && file.startsWith('drivers/')) return false
      if (file === 'core/i18n.ts' && LANGUAGE_BUTTON.includes(node.text)) return false
      const words = node.text.match(/[\p{Script=Han}\u3000-\u303f\uff00-\uffef]+/gu)!
      if (words.every((word) => ON_SCREEN[file]?.includes(word))) return false
      for (let child: ts.Node = node; child.parent; child = child.parent) {
        if (isPaired(child, child.parent, declared)) return false
        if (ts.isFunctionDeclaration(child) && PROMPTS[file]?.includes(nameOf(child)!)) return false
      }
      return true
    })
    .map((node) => `${file}:${root.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText().slice(0, 120)}`)
}

const files = (readdirSync(SRC, { recursive: true }) as string[])
  .map((file) => file.split(path.sep).join('/'))
  .filter((file) => /\.tsx?$/.test(file))
const read = (file: string) => readFileSync(path.join(SRC, file), 'utf8')

test('Chinese in src/ has its English next to it, or is never shown', () => {
  assert.ok(files.includes('panel.tsx') && files.includes('core/reasons.ts'), files.join())
  assert.deepEqual(files.flatMap((file) => unpaired(file, read(file))), [])
})

test('a driver is always told the language, because it speaks Chinese by itself', () => {
  const built = files.flatMap((file) => read(file).match(/new (?:Gemini(?:App|Web)Driver|OrcaComputerClient|DefaultEgoRunner)\(.*/g) ?? [])
  assert.equal(built.length, 8)
  assert.deepEqual(built.filter((call) => !/\blanguage\b/.test(call)), [])
})

test('Chinese that is on its own is found, wherever it is added', () => {
  const alone = [
    `throw new Error('派发失败')`,
    'const line = `槽位 ${id} 忙碌`',
    'const line = `${id}，${id}`',
    `const view = <p>没有任务</p>`,
    `const text = failed ? '失败' : '成功'`,
    `const text = isEn ? '失败' : 'failed'`,
    `const text = isEn ? '失败' : '失败'`,
    `fail('失败', code)`,
    `const texts = { zh: '失败' }`,
    `const texts = { zh: '失败', en: '失败' }`,
    `const TEXT_ZH = { failed: '失败' }`,
    `const TEXT_EN = { failed: '失败' }; const TEXT_ZH = { failed: '失败' }`,
    `const word = /失败/`,
  ]
  for (const source of alone) assert.notDeepEqual(unpaired('panel.tsx', source), [], source)

  // The words a driver looks for do not let it say anything, and neither do the prompts.
  const driver = 'drivers/gemini-web-driver.ts'
  assert.deepEqual(unpaired(driver, `const stop = /停止/; page.click('text=思考等级')`), [])
  assert.notDeepEqual(unpaired(driver, 'const script = `throw new Error("思考等级没有找到")`'), [])
  assert.notDeepEqual(unpaired('core/handoff.ts', `function readResultPreview() { return '内容已截断' }`), [])
})
