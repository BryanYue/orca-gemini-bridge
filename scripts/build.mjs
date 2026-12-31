#!/usr/bin/env node
// The one way dist/ gets built. It is emptied first, so the output of a deleted source cannot reach a
// package or an install.
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TSC = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')

// Checked before anything is removed: without a compiler the dist/ already there stays usable.
if (!existsSync(TSC)) {
  console.error('找不到 TypeScript 编译器（node_modules/typescript），dist/ 保持原样。请先在仓库目录执行 npm ci。')
  process.exit(1)
}
rmSync(path.join(REPO_ROOT, 'dist'), { recursive: true, force: true })
const result = spawnSync(process.execPath, [TSC, '-p', 'tsconfig.build.json'], { cwd: REPO_ROOT, stdio: 'inherit' })
process.exit(result.status ?? 1)
