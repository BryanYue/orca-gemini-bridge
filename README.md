# orca-gemini-bridge

[English](README.md) | [简体中文](README.zh-CN.md)

> **Unofficial Community Plugin**: This project is an independent, unofficial tool and is **not** affiliated with, endorsed by, or sponsored by Google. "Gemini" and "Gemini.app" are trademarks of Google LLC.

A local, background, focus-safe bridge that connects **Gemini Web** (via `ego-browser`) and **Gemini.app Task mode** (macOS, via `orca computer`) to a unified **CLI**, **stdio MCP server**, and **native Orca right-sidebar plugin**.

## Why This Exists

Many developers already pay for Gemini Web / desktop subscriptions while doing most coding inside **Claude Code**, **Codex CLI**, or **Antigravity**. Copy-pasting tasks into Gemini interrupts flow, while unofficial API proxies carry account and compliance risks.

`orca-gemini-bridge` delegates well-scoped research, reviews, and small local tasks to the official Gemini UIs **in the background without stealing window or keyboard focus**, tracks slots and progress in Orca's right sidebar, and returns structured Markdown results straight back to the calling agent.

## Architecture

```text
Coding Agents (Claude Code / Codex CLI / Antigravity / Terminal)
              │
              ▼
  gemini-bridge CLI  /  gemini-bridge-mcp (stdio MCP)
              │
              ▼
  Orchestrator (routing · 5+5 slot locks · permission guardrails)
   ├── .gemini-bridge/<task_id>/{brief.md,result.md}  (git info/exclude)
   ├── ~/.local/state/gemini-bridge/  (tasks, slots, events.jsonl, logs)
   │
   ├──► GeminiWebDriver   ──► ego-browser (gemini.google.com, cross-platform)
   ├──► GeminiAppDriver   ──► orca computer (Gemini.app Task mode, macOS)
   └──► Orca Plugin UI    ──► Right-sidebar panel, status bar & notifications
```

## Core Features

- **Dual-carrier routing**
  - Text-only research, comparisons, and planning route to **Gemini Web** (`readonly_text` or `web_task`).
  - Web `code` / `review` tasks automatically default to Gemini Web **Task mode** (`web_task`) when `mode` is omitted (explicit `mode: "readonly_text"` stays in plain chat).
  - Workspace read/write tasks with an explicit `--dir` route to **Gemini.app** Task mode on macOS.
- **Markdown-preserving Web extraction & streaming**
  - Extracts structured Markdown directly from the Gemini Web DOM — preserving GFM tables (`| --- |`), fenced code blocks with language tags, 4-space indentation, headings, nested lists, inline code, bold/italic, and links while stripping copy/export UI buttons.
  - Cleans accessible mode-picker labels (e.g. `appliedModeLabel: "Helium 中"`).
  - Writes incremental Gemini Web output to `result.md` during `running` (live view auto-transitions from waiting to live output and reloads up to 64 KB from offset 0 without mid-table or UTF-8 corruption).
  - Streams large completed files via UTF-8/newline-safe byte-range paging (`36 KiB`/page, `200 KiB` sliding window, balanced fenced code blocks across pages, chunked streaming export up to `10 MiB`).
- **Portable semantic model tiers**
  - Canonical tiers: `auto` / `fast` / `thinking` / `pro` (with backwards-compatible aliases `flash` / `helium` / `carbon` / `neon`).
  - `work_type` presets: `extract` (`fast`/`medium`), `implement` (`fast`/`high`), `code` (`pro`/`xhigh`), `review` (`pro`/`xhigh`; Web `xhigh` maps to the highest menu option `High` / `高`).
  - Optional `modelMenuKeywords` setting (e.g. `fast=Flash,thinking=Thinking,pro=Pro`) for regional or preview UI labels.
- **Multi-slot concurrency & clean handoff**
  - Default **5 App slots + 5 Web slots** (each configurable `1–10` in Orca Settings), backed by file locks, slot leases, and dead-lease reaping.
  - Stores local task handoff in `.gemini-bridge/<task_id>/{brief.md,result.md}` and idempotently adds `.gemini-bridge/` to `.git/info/exclude` (worktree-aware) without modifying `.gitignore` or dirtying `git status`.
- **Guardrailed permissions**
  - `ask` (default — all confirmation prompts require manual approval) / `safe_auto` (opt-in: auto-approves read/edit confirmation cards by tool name without path parsing; folder-access prompts match the current task folder name) / `full_access` (opt-in, high risk, personal trusted directories only).
  - Calling agents can downgrade permissions per task but can never elevate above your configured default.
  - In `safe_auto`, folder-access checks validate strictly against the current `task.projectDir` folder name (never auto-allowing a parent connected folder); tool-confirmation cards match read/edit tool names without path parsing.
  - Refuses `~/.orca/bots/` as a workspace directory (including via symlinks).
  - Cancelling a `needs_approval` task denies the confirmation dialog first and then clicks Stop if generation resumes.
- **Orca right-sidebar observability & caller jump**
  - Clicking the status bar item (`Gemini 空闲` / `运行中` / `待审批`) opens the right-sidebar panel directly.
  - Displays **session RSS memory** (`Gemini.app`, `ego-browser`, MCP server instances, pollers) and **disk footprint** (`tasks/`, `task-files/`, `events.jsonl` rotation bar with percentage, project `.gemini-bridge/`).
  - Captures originating caller metadata and jumps back via `terminal.focus` (terminals), `orca bot chats open --focus` (Orca bot branch chats), or `workspace.open` (other chat sessions, labeled **打开所在工作区**).
  - Supports expandable finished task list (`12/N`), dismissible feedback bar, result preview/full streaming, open in editor/file manager, copy path, chunked streaming `files.saveAs` export, and bilingual UI (`zh` default + one-click `EN` switch).
- **Automatic retention & rotation**
  - Every 6 hours, prunes terminal tasks older than 14 days or beyond 200 entries (protecting active tasks), rotates `events.jsonl` at `5 MiB`, and provides `gemini-bridge prune [--dry-run]`.

## Requirements

- **Node.js** `>= 20.10.0` (builds `dist/` via `npm run build` for Node 20/22 LTS; Node `>= 22.18` can also run `.ts` directly).
- **Gemini Web mode** (cross-platform): `ego-browser` (`ego lite`) signed in to `https://gemini.google.com/app`.
- **Gemini.app Task mode** (macOS only, optional): macOS 15+ Apple Silicon, official `Gemini.app`, and **Orca** (`>= 1.4.276`) with Accessibility permission for `orca computer`. On Linux/Windows, `gemini-bridge doctor` gracefully reports App mode as skipped and keeps Web mode ready.

## Quick Start

### 1. Install CLI & MCP Server

```bash
git clone https://github.com/BryanYue/orca-gemini-bridge.git
cd orca-gemini-bridge
npm install
npm run build
node scripts/install.mjs   # creates symlinks in ~/.local/bin (ensure it is in PATH)
gemini-bridge doctor
```

### 2. Wire Standalone Coding Agents (MCP + Skill)

When installed as an Orca plugin, Orca registers `gemini-bridge` MCP natively from `orca-plugin.json` (`contributes.mcpServers`). Use `setup-hosts.mjs` only for standalone CLIs outside Orca.

Preview changes first:

```bash
node scripts/setup-hosts.mjs --agent all --dry-run
```

Apply when ready (`antigravity`, `codex`, `claude`, or `all`):

```bash
node scripts/setup-hosts.mjs --agent all
```

`setup-hosts.mjs` creates `0600` `.bak` backups and atomically updates:
- **Antigravity**: `~/.gemini/config/mcp_config.json` + `~/.agents/skills/gemini-bridge`
- **Codex CLI**: `~/.codex/config.toml` + `~/.agents/skills/gemini-bridge`
- **Claude Code**: `~/.claude.json`, `~/.claude/.claude.json` (if present) + `~/.claude/skills/gemini-bridge`

### 3. Install Orca Plugin (Optional)

> **Prerequisite**: Orca loads `gemini-bridge-mcp` from `PATH`. Before installing the plugin from GitHub, complete step 1 (`npm install && npm run build && node scripts/install.mjs`) and confirm `gemini-bridge doctor` passes.

From GitHub:

```bash
orca plugin install https://github.com/BryanYue/orca-gemini-bridge
```

Or locally for development:

```bash
orca plugin validate .
orca plugin dev load .
```

The manifest declares `mcpServers[0].command = "gemini-bridge-mcp"` (resolved via `PATH`, zero hardcoded user paths) and requests minimal capabilities (`notifications:show`, `settings:own`, `workspace:read`, `workspace:write`, `agent:read`).

## CLI Usage

```bash
# Dispatch a Web review (auto-routes to web_task with pro/xhigh)
gemini-bridge dispatch --brief task.md --target web --work-type review --json

# Dispatch a local macOS App task (directory must be connected in Gemini.app settings)
gemini-bridge dispatch --brief task.md --dir /path/to/repo --target app --work-type implement --json

# Follow up (Web automatically opens a clean session carrying prior context)
gemini-bridge followup --task-id <id> --text "Compare edge cases" --json

# Inspect status, slots, and history retention
gemini-bridge status --json
gemini-bridge status --all --json
gemini-bridge slots --json
gemini-bridge prune --dry-run --json
```

## Known Limitations & Troubleshooting

- **Live streaming cap while running**: During `running`, the panel's live view refreshes the first `64 KB` from offset 0 so rewrites never corrupt tables or UTF-8 characters. Longer outputs remain fully readable via streaming pagination once the task finishes.
- **Chat-only caller jump**: Orca's Host API provides `terminal.focus` for terminal sessions and `orca bot chats open --focus` for Bot branch chats; ordinary chat sessions fall back to opening their workspace (`打开所在工作区`).
- **Gemini Web sign-in**: If a task fails with `needs_login`, sign in once to `https://gemini.google.com/app` inside `ego lite` and retry.
- **Gemini.app Accessibility**: If `doctor` reports `orca computer` unavailable on macOS, grant Accessibility permission to Orca in System Settings → Privacy & Security → Accessibility.
- **Permission caution**: `defaultPermission` defaults to `ask` (all confirmation prompts require manual approval). Only opt in to `safe_auto` or `full_access` if you explicitly accept automated confirmation clicking on trusted directories.

## Security & Compliance Disclaimer

- Drives the official **Gemini.app** (via macOS Accessibility through `orca computer`) and **Gemini Web** (via user-authenticated `ego-browser`) strictly on the user's own local machine.
- Performs **no** private API reverse engineering, **no** credential extraction, **no** CAPTCHA/anti-bot bypassing, and **no** automated account switching or commercial resale.
- On macOS, `gemini-bridge doctor` reads `~/Library/Preferences/com.google.GeminiMacOS.plist` and `~/Library/Application Support/com.google.GeminiMacOS/account_config` strictly **read-only** to list your connected folders (never modified or transmitted).
- Users are responsible for complying with Google's and their organization's terms of service, data handling policies, and rate limits.

## Development & Verification

```bash
npm run build
npm run typecheck:cli
npm run typecheck       # after `orca plugin types` or `orca plugin dev load .`
npm test
orca plugin test .
orca plugin check .
orca plugin validate .
npm run privacy:check
```

## License

[MIT](LICENSE)
