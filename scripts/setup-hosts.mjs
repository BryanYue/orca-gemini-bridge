#!/usr/bin/env node
// Kept for existing instructions: the same as `gemini-bridge setup-agent`, with the same arguments.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../bin/gemini-bridge', import.meta.url))
const result = spawnSync(process.execPath, [cli, 'setup-agent', ...process.argv.slice(2)], { stdio: 'inherit' })
process.exit(result.status ?? 1)
