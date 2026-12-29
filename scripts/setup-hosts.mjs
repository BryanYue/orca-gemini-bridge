#!/usr/bin/env node
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const MCP_BIN = path.join(os.homedir(), '.local', 'bin', 'gemini-bridge-mcp')
const SKILL_SRC = path.join(REPO_ROOT, 'skills', 'gemini-bridge')
const SERVER_NAME = 'gemini-bridge'

function parseFlags(argv) {
  let agent = ''
  let dryRun = false
  let uninstall = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') dryRun = true
    else if (a === '--uninstall') uninstall = true
    else if (a === '--agent' && argv[i + 1]) {
      agent = argv[i + 1]
      i += 1
    } else if (a.startsWith('--agent=')) {
      agent = a.slice('--agent='.length)
    } else if (a === '-h' || a === '--help') {
      console.log('用法: node scripts/setup-hosts.mjs --agent <antigravity|codex|claude|all> [--dry-run] [--uninstall]')
      process.exit(0)
    }
  }
  if (!agent) {
    console.error('错误: 请指定 --agent <antigravity|codex|claude|all>')
    process.exit(2)
  }
  return { agent, dryRun, uninstall }
}

function atomicWriteText(filePath, content) {
  const dir = path.dirname(filePath)
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}`)
  writeFileSync(tmpPath, content, 'utf8')
  renameSync(tmpPath, filePath)
}

function discoverOrcaSubConfigs(rootDir, relFile) {
  if (!existsSync(rootDir)) return []
  const out = []
  for (const entry of readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue
    const candidate = path.join(rootDir, entry.name, relFile)
    if (existsSync(candidate)) {
      out.push({ id: entry.name, path: candidate })
    }
  }
  return out
}

function getOrcaAppDataDir(home) {
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'orca')
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orca')
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca')
}

function backupIfExists(filePath, dryRun) {
  if (!existsSync(filePath)) return
  const bak = `${filePath}.bak`
  if (dryRun) {
    console.log(`[dry-run] 备份 ${filePath} -> ${bak}`)
    return
  }
  copyFileSync(filePath, bak)
  try {
    chmodSync(bak, 0o600)
  } catch {
    // ignore on filesystems that restrict chmod
  }
}

function updateJsonMcp(cfgPath, label, { dryRun, uninstall }) {
  let data = {}
  if (existsSync(cfgPath)) {
    const raw = readFileSync(cfgPath, 'utf8').trim()
    if (raw) {
      data = JSON.parse(raw)
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error(`${label} 配置根节点不是 JSON 对象: ${cfgPath}`)
      }
    }
  }
  const servers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {}
  if (uninstall) {
    if (!(SERVER_NAME in servers)) {
      console.log(`- ${label}: 未包含 ${SERVER_NAME}，无需移除 (${cfgPath})`)
      return
    }
    delete servers[SERVER_NAME]
  } else {
    servers[SERVER_NAME] = {
      command: MCP_BIN,
      args: [],
    }
  }
  data.mcpServers = servers

  backupIfExists(cfgPath, dryRun)
  if (dryRun) {
    console.log(`[dry-run] ${uninstall ? '移除' : '写入'} ${label} (${cfgPath}) -> mcpServers.${SERVER_NAME}`)
    return
  }
  mkdirSync(path.dirname(cfgPath), { recursive: true })
  atomicWriteText(cfgPath, `${JSON.stringify(data, null, 2)}\n`)
  console.log(`✓ 已${uninstall ? '移除' : '更新'} ${label}: ${cfgPath}`)
}

function updateCodexToml(cfgPath, { dryRun, uninstall }) {
  const existing = existsSync(cfgPath) ? readFileSync(cfgPath, 'utf8') : ''
  const sectionRe = /^\[mcp_servers\.gemini-bridge\]\s*\n[\s\S]*?(?=^\[|(?![\s\S]))/m
  const block = [
    '[mcp_servers.gemini-bridge]',
    `command = "${MCP_BIN}"`,
    'args = []',
    'startup_timeout_sec = 30',
    'tool_timeout_sec = 300',
    '',
  ].join('\n')

  let next = existing
  if (uninstall) {
    if (!sectionRe.test(existing)) {
      console.log(`- Codex: 未包含 ${SERVER_NAME}，无需移除 (${cfgPath})`)
      return
    }
    next = `${existing.replace(sectionRe, '').trimEnd()}\n`
  } else if (sectionRe.test(existing)) {
    next = existing.replace(sectionRe, `${block}\n`)
  } else {
    const sep = existing.length === 0 ? '' : existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n'
    next = `${existing}${sep}${block}`
  }

  backupIfExists(cfgPath, dryRun)
  if (dryRun) {
    console.log(`[dry-run] ${uninstall ? '移除' : '写入'} Codex (${cfgPath}) -> [mcp_servers.gemini-bridge]`)
    return
  }
  mkdirSync(path.dirname(cfgPath), { recursive: true })
  atomicWriteText(cfgPath, next)
  console.log(`✓ 已${uninstall ? '移除' : '更新'} Codex: ${cfgPath}`)
}

function syncSkill(destDir, label, { dryRun, uninstall }) {
  if (uninstall) {
    if (!existsSync(destDir)) return
    if (dryRun) {
      console.log(`[dry-run] 删除 Skill (${label}): ${destDir}`)
      return
    }
    rmSync(destDir, { recursive: true, force: true })
    console.log(`✓ 已移除 Skill (${label}): ${destDir}`)
    return
  }
  if (!existsSync(SKILL_SRC)) return
  if (dryRun) {
    console.log(`[dry-run] 安装 Skill (${label}): ${destDir}/SKILL.md`)
    return
  }
  mkdirSync(destDir, { recursive: true })
  cpSync(SKILL_SRC, destDir, { recursive: true })
  console.log(`✓ 已安装 Skill (${label}): ${destDir}/SKILL.md`)
}

const { agent, dryRun, uninstall } = parseFlags(process.argv.slice(2))
const home = os.homedir()
const orcaAppDir = getOrcaAppDataDir(home)
const targets = agent === 'all' ? ['antigravity', 'codex', 'claude'] : [agent]

for (const t of targets) {
  if (t === 'antigravity') {
    const cfg = path.join(home, '.gemini', 'config', 'mcp_config.json')
    if (agent === 'all' && !existsSync(cfg)) continue
    updateJsonMcp(cfg, 'Antigravity', { dryRun, uninstall })
    // Shared skill dir scanned by both Antigravity and Codex CLI.
    syncSkill(path.join(home, '.agents', 'skills', 'gemini-bridge'), 'Shared/AGY+Codex', { dryRun, uninstall })
  } else if (t === 'codex') {
    const cfg = path.join(home, '.codex', 'config.toml')
    if (existsSync(cfg) || agent !== 'all') {
      updateCodexToml(cfg, { dryRun, uninstall })
    }
    for (const acc of discoverOrcaSubConfigs(path.join(orcaAppDir, 'codex-accounts'), path.join('home', 'config.toml'))) {
      updateCodexToml(acc.path, { dryRun, uninstall })
      console.log(`  ↳ Codex Account ${acc.id.slice(0, 8)}`)
    }
    syncSkill(path.join(home, '.agents', 'skills', 'gemini-bridge'), 'Shared/AGY+Codex', { dryRun, uninstall })
  } else if (t === 'claude') {
    const cfg = path.join(home, '.claude.json')
    if (existsSync(cfg) || agent !== 'all') {
      updateJsonMcp(cfg, 'Claude Code', { dryRun, uninstall })
    }
    const dotClaudeCfg = path.join(home, '.claude', '.claude.json')
    if (existsSync(dotClaudeCfg)) {
      updateJsonMcp(dotClaudeCfg, 'Claude Code (CLAUDE_CONFIG_DIR=~/.claude)', { dryRun, uninstall })
    }
    for (const prof of discoverOrcaSubConfigs(path.join(orcaAppDir, 'claude-profiles'), path.join('home', '.claude.json'))) {
      updateJsonMcp(prof.path, `Claude Profile ${prof.id.slice(0, 8)}`, { dryRun, uninstall })
    }
    syncSkill(path.join(home, '.claude', 'skills', 'gemini-bridge'), 'Claude Code', { dryRun, uninstall })
  } else {
    console.error(`错误: 不支持的 --agent 值 "${t}"（可选 antigravity | codex | claude | all）`)
    process.exit(2)
  }
}
