#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const BIN_DIR = path.join(os.homedir(), '.local', 'bin')

const TARGETS = [
  { name: 'gemini-bridge', src: path.join(REPO_ROOT, 'bin', 'gemini-bridge') },
  { name: 'gemini-bridge-mcp', src: path.join(REPO_ROOT, 'bin', 'gemini-bridge-mcp') },
]

const dryRun = process.argv.includes('--dry-run')

function ensureBuild() {
  const distEntry = path.join(REPO_ROOT, 'dist', 'cli', 'gemini-bridge.js')
  const tscBin = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsc')
  if (existsSync(distEntry)) return
  if (!existsSync(tscBin)) {
    console.log('提示: 未找到 dist/ 与 node_modules/.bin/tsc；Node >= 22.18 可直接运行 .ts 源码，旧版本请先执行 npm install && npm run build')
    return
  }
  if (dryRun) {
    console.log('[dry-run] npm run build')
    return
  }
  console.log('正在构建 dist/ 产物...')
  execFileSync(tscBin, ['-p', path.join(REPO_ROOT, 'tsconfig.build.json')], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  })
}

function ensureExecutable(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`找不到入口文件: ${filePath}`)
  }
  chmodSync(filePath, 0o755)
}

function linkBinary(name, src) {
  const dest = path.join(BIN_DIR, name)
  if (dryRun) {
    console.log(`[dry-run] ln -sf ${src} ${dest}`)
    return
  }
  ensureExecutable(src)
  if (existsSync(dest) || lstatSafe(dest)?.isSymbolicLink()) {
    const stat = lstatSafe(dest)
    if (stat?.isSymbolicLink() && readlinkSync(dest) === src) {
      console.log(`✓ 已就绪: ${dest} -> ${src}`)
      return
    }
    if (!stat?.isSymbolicLink()) {
      throw new Error(`拒绝覆盖非软链接文件: ${dest}（请先手动移走后再安装）`)
    }
    unlinkSync(dest)
  }
  symlinkSync(src, dest)
  console.log(`✓ 已创建软链: ${dest} -> ${src}`)
}

function lstatSafe(p) {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

ensureBuild()
if (!dryRun) {
  mkdirSync(BIN_DIR, { recursive: true })
}
for (const target of TARGETS) {
  linkBinary(target.name, target.src)
}

const inPath = (process.env.PATH || '').split(path.delimiter).includes(BIN_DIR)
if (!inPath) {
  console.log(`提示: ${BIN_DIR} 当前不在 PATH 中，请在 shell 配置中追加: export PATH="$HOME/.local/bin:$PATH"`)
}
