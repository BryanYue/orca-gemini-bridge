#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const ALLOWED_USERS = new Set([
  'dev',
  'me',
  'user',
  'alice',
  'bob',
  'runner',
  'example',
  '<your-username>',
  '<user>',
  '<username>',
  '...',
])

const BUILTIN_REGEXES = [
  { rule: 'private_key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { rule: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { rule: 'openai_key', re: /\bsk-[A-Za-z0-9_-]{24,}\b/ },
]

function parseArgs(argv) {
  let historyRef = null
  let termsFile = process.env.PRIVACY_CHECK_TERMS_FILE || null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--git-history' && argv[i + 1]) {
      historyRef = argv[i + 1]
      i += 1
    } else if (a === '--terms-file' && argv[i + 1]) {
      termsFile = argv[i + 1]
      i += 1
    }
  }
  return { historyRef, termsFile }
}

function loadExtraTerms(termsFile) {
  const raw = []
  if (process.env.PRIVACY_CHECK_TERMS) {
    raw.push(...process.env.PRIVACY_CHECK_TERMS.split(','))
  }
  if (termsFile && existsSync(termsFile)) {
    raw.push(...readFileSync(termsFile, 'utf8').split(/\r?\n/))
  }
  return raw
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
}

function scanText(source, text, extraTerms, findings) {
  for (const { rule, re } of BUILTIN_REGEXES) {
    if (re.test(text)) {
      findings.push({ source, rule, detail: 'matched built-in secret pattern' })
    }
  }

  const userPathRe = /(?:^|[\s"'`(=:])\/(?:Users|home)\/([^/\s"'`<>:;,)]+)/g
  let match
  while ((match = userPathRe.exec(text)) !== null) {
    const user = match[1]
    if (!ALLOWED_USERS.has(user) && !user.startsWith('$') && !user.startsWith('<')) {
      findings.push({ source, rule: 'abs_user_path', detail: match[0].trim() })
    }
  }

  const lower = text.toLowerCase()
  for (const term of extraTerms) {
    if (lower.includes(term.toLowerCase())) {
      findings.push({ source, rule: 'custom_term', detail: `matched term (len=${term.length})` })
    }
  }
}

const { historyRef, termsFile } = parseArgs(process.argv.slice(2))
const extraTerms = loadExtraTerms(termsFile)
const findings = []

const filesRaw = execFileSync('git', ['ls-files'], { encoding: 'utf8' })
const files = filesRaw.split(/\r?\n/).filter(Boolean)

for (const rel of files) {
  if (!existsSync(rel)) continue
  try {
    const buf = readFileSync(path.resolve(rel))
    if (buf.includes(0)) continue
    scanText(rel, buf.toString('utf8'), extraTerms, findings)
  } catch {
    // ignore unreadable file
  }
}

if (historyRef) {
  const patch = execFileSync('git', ['log', historyRef, '-p'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  scanText(`git-log:${historyRef}`, patch, extraTerms, findings)
}

if (findings.length > 0) {
  console.error(`privacy-check FAILED: ${findings.length} finding(s)`)
  for (const f of findings.slice(0, 40)) {
    console.error(`  - [${f.rule}] ${f.source}: ${f.detail}`)
  }
  process.exit(1)
}

console.log(
  `privacy-check OK: scanned ${files.length} tracked files${historyRef ? ` + git history (${historyRef})` : ''}, ${extraTerms.length} custom rules, 0 findings`,
)
