# orca-gemini-bridge

[English](README.md) | [简体中文](README.zh-CN.md)

> **Unofficial Community Plugin**: This project is an independent, unofficial tool and is **not** affiliated with, endorsed by, or sponsored by Google. "Gemini" and "Gemini.app" are trademarks of Google LLC.

A local bridge that connects **Gemini Web** (via `ego-browser`) and **Gemini.app Task mode** (macOS, via `orca computer`) to a **CLI**, a **stdio MCP server**, and an **Orca right-sidebar plugin**.

## Why This Exists

Many developers already pay for Gemini Web / desktop subscriptions while doing most coding inside **Claude Code**, **Codex CLI**, or **Antigravity**. Copy-pasting tasks into Gemini interrupts flow, while unofficial API proxies carry account and compliance risks.

`orca-gemini-bridge` sends well-scoped research, reviews, and small local tasks to the official Gemini UIs and drives them in the background. The bridge brings Gemini.app to the front only when you ask it to (the **Open Gemini to Approve** button or the focus command). With the Orca plugin installed, the right sidebar shows slots and progress. Results are saved as Markdown: the calling agent gets them from the dispatch call if the task finishes in time, otherwise by calling `status`.

## Architecture

```text
Coding Agents (Claude Code / Codex CLI / Antigravity / Terminal)
              │
              ▼
  gemini-bridge CLI  /  gemini-bridge-mcp (stdio MCP)
              │
              ▼
  Orchestrator (routing · 5+5 slot locks · permission levels)
   ├── .gemini-bridge/<task_id>/{brief.md,result.md}  (App tasks; git info/exclude)
   ├── ~/.local/state/gemini-bridge/  (tasks, task-files, slots, events.jsonl)
   │
   ├──► GeminiWebDriver   ──► ego-browser (gemini.google.com)
   ├──► GeminiAppDriver   ──► orca computer (Gemini.app Task mode, macOS)
   └──► Orca Plugin UI    ──► Right-sidebar panel, status bar & approval notifications
```

## Core Features

- **Dual-carrier routing**
  - Without `--dir`, tasks go to **Gemini Web** (`readonly_text` or `web_task`). The Web never reads or writes your local files.
  - Web `code` / `review` tasks (no `--dir`, or `target=web`) default to Gemini Web **Task mode** (`web_task`) when `mode` is omitted (explicit `mode: "readonly_text"` stays in plain chat).
  - With `--dir`, automatic routing picks **Gemini.app** Task mode unless `mode` is `readonly_text` or `web_task`. The App route needs macOS: elsewhere anything that would use the App fails with `app_unsupported`, also with `--allow-web-fallback`. If the Web carrier is disabled, `--dir` with `readonly_text` fails with `web_disabled`; it is not sent to the App, which can write files.
  - There is no automatic failover between App and Web. The one exception: an auto-routed `--dir` task whose App slots are all busy moves to the Web only if the caller passes `--allow-web-fallback` (MCP `allow_web_fallback: true`) and the web overflow setting is on. An explicit `target=app` never overflows. An overflowed task gets the brief text only.
- **Markdown-preserving Web extraction & streaming**
  - Extracts structured Markdown directly from the Gemini Web DOM — preserving GFM tables (`| --- |`), fenced code blocks with language tags, 4-space indentation, headings, nested lists, inline code, bold/italic, and links while stripping copy/export UI buttons.
  - Cleans accessible mode-picker labels (e.g. `appliedModeLabel: "Helium 中"`).
  - Writes incremental Gemini Web output to `result.md` during `running` (the live view switches from waiting to live output and reloads up to the first 64 KB, cutting on UTF-8 character boundaries).
  - Pages large completed files by byte range (36 KB per page, 200 KB sliding window, fenced code blocks balanced across pages) and exports up to `10 MiB`.
- **Model tiers (Gemini Web only)**
  - Canonical tiers: `auto` / `fast` / `thinking` / `pro` (with backwards-compatible aliases `flash` / `helium` / `carbon` / `neon`).
  - `work_type` presets: `extract` (`fast`/`medium`), `implement` (`fast`/`high`), `code` (`pro`/`xhigh`), `review` (`pro`/`xhigh`; on the Web `xhigh` selects the `High` / `高` menu option).
  - Switching is best-effort: if a menu option is not found, the task still runs with the page's current setting. Check `applied_mode_label`.
  - **Gemini.app ignores `model`, `effort`, and `work_type`**: the task record keeps them, but the bridge does not change anything in the App.
  - Optional `modelMenuKeywords` setting (e.g. `fast=Flash,thinking=Thinking,pro=Pro`) for regional or preview UI labels.
- **Multi-slot concurrency & local handoff**
  - Default **5 App slots + 5 Web slots** (each configurable `1–10` in Orca Settings), backed by file locks, slot leases, and dead-lease reaping.
  - App tasks keep their handoff in `.gemini-bridge/<task_id>/{brief.md,result.md}` inside the project and add `.gemini-bridge/` to `.git/info/exclude` (worktree-aware), so these files do not show in `git status` and `.gitignore` is not modified. Web tasks keep theirs in the state directory.
- **Permission levels**
  - `ask` (default: the bridge clicks no confirmation card; you approve each one).
  - `safe_auto` (opt-in): clicks Allow on read/edit tool cards, matched by tool name without path parsing; on folder-access cards whose folder name matches the task directory; and Continue on the "backup can't be completed" card, so the change proceeds without a backup.
  - `full_access` (opt-in, high risk): clicks every tool, folder-access, and backup card, including command, network, and delete tools. The code does not restrict directories, so use it only with trusted ones.
  - Any other card with Allow and Cancel is left to you at every level. The task shows as waiting for approval, with the text of the card.
  - These levels only decide which cards the bridge clicks. They are not a sandbox: the bridge cannot limit what Gemini.app reads or writes, and App tasks have no read-only mode.
  - The per-task `permission_cap` can only lower the level. An agent that can run shell commands can still change the global default with `gemini-bridge config --set-permission`.
  - A follow-up never runs at a higher level than the round before it, even if you have raised the default or pass a higher `permission_cap`. Dispatch a new task to use a higher level.
  - Folder-access matching compares the folder name only, not the full path.
  - Refuses `~/.orca/bots/` as a `target=app` directory (including via symlinks).
  - Cancelling a `needs_approval` task denies the confirmation dialog first and then clicks Stop if generation resumes.
  - If you cancel a task, or it times out, and the bridge cannot confirm that Gemini.app stopped, the slot stays in `error`. Check the conversation, then release the slot in the panel or with `gemini-bridge slots --release <slot_id>`. `prepare-slots` skips the slot until then.
- **Orca right-sidebar status & caller jump**
  - Clicking the status bar item (`Gemini 空闲` / `运行中` / `待审批`) opens the right-sidebar panel directly.
  - Notifications are sent only when a task needs approval. Completion and failure send none.
  - Shows **process RSS memory** (`Gemini.app`, `ego-browser`, MCP server instances, pollers) and **disk usage** (`tasks/`, `task-files/`, `events.jsonl` rotation bar with percentage, project `.gemini-bridge/`), sampled when the panel loads or you press refresh.
  - Captures originating caller metadata and jumps back via `terminal.focus` (terminals), `orca bot chats open --focus` (Orca bot branch chats), or `workspace.open` (other chat sessions, labeled **打开所在工作区**).
  - Supports expandable finished task list (`12/N`), dismissible feedback bar, result preview/full streaming, open in editor/file manager, copy path, chunked streaming `files.saveAs` export, and bilingual UI (`zh` default + one-click `EN` switch).
- **Retention & rotation**
  - While the Orca plugin is running, it prunes every 6 hours: finished tasks older than 14 days or beyond 200 entries are removed together with their result folders (`task-files/`, project `.gemini-bridge/`). Active tasks are kept. Without the plugin, run `gemini-bridge prune [--dry-run]`.
  - `events.jsonl` rotates at `5 MiB`.

## Requirements

- **Node.js** `>= 20.10.0` (builds `dist/` via `npm run build` for Node 20/22 LTS; Node `>= 22.18` can also run `.ts` directly).
- **Platforms**: macOS. Windows is experimental and unverified. Linux is not supported for now (`ego-browser` has no official Linux build).
- **Gemini Web mode**: `ego-browser` (`ego lite`) signed in to `https://gemini.google.com/app`.
- **Gemini.app Task mode** (macOS only, optional): macOS 15+ Apple Silicon, official `Gemini.app`, and **Orca** (`>= 1.4.276`) with Accessibility permission for `orca computer`.
- `gemini-bridge doctor` judges Gemini Web and `Gemini.app` separately and passes (exit 0) if either one is usable; `--target web|app` checks one side. Without `ego-browser` the Web carrier has 0 slots. It cannot check whether the browser is signed in to Gemini, so a pass does not prove that a Web task will run.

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

When installed as an Orca plugin and approved, Orca registers `gemini-bridge` MCP from `orca-plugin.json` (`contributes.mcpServers`). Use `setup-agent` only for standalone CLIs outside Orca.

Preview changes first (writes nothing and shows only the entry it would add):

```bash
gemini-bridge setup-agent --agent all --dry-run
```

Apply when ready (`antigravity`, `codex`, `claude`, or `all`, which skips tools without a config file):

```bash
gemini-bridge setup-agent --agent all
```

It changes only its own entry and checks every file before writing any. If one cannot be edited safely, it writes nothing and prints a snippet to paste. If a write fails, it restores all of them. The first time it changes a file, it keeps a copy next to it as `<file>.gemini-bridge-backup-<time>` (`0600`) and never overwrites that copy. It updates:
- **Antigravity**: `~/.gemini/config/mcp_config.json` + `~/.agents/skills/gemini-bridge`
- **Codex CLI**: `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`) + `~/.agents/skills/gemini-bridge`
- **Claude Code**: `~/.claude.json`, `~/.claude/.claude.json` (if present) + `~/.claude/skills/gemini-bridge`; with `CLAUDE_CONFIG_DIR` set, `.claude.json` and `skills/` in that directory instead
- **Cursor**: nothing is written; `--agent cursor` prints the snippet for `~/.cursor/mcp.json`

`--uninstall` removes the entry. The shared Skill in `~/.agents/skills` stays because several tools read it. Orca's own profiles are never touched. `node scripts/setup-hosts.mjs` still works and does the same.

### 3. Install Orca Plugin (Optional)

> **Prerequisite**: Orca loads `gemini-bridge-mcp` from `PATH`. Before installing the plugin from GitHub, complete step 1 (`npm install && npm run build && node scripts/install.mjs`) and confirm that `gemini-bridge doctor` finds the `gemini-bridge-mcp` entry.

From GitHub:

```bash
orca plugin install https://github.com/BryanYue/orca-gemini-bridge
```

Or locally for development:

```bash
orca plugin validate .
orca plugin dev load .
```

The manifest declares `mcpServers[0].command = "gemini-bridge-mcp"` (resolved via `PATH`, zero hardcoded user paths) and these capabilities: `notifications:show`, `settings:own`, `workspace:read`, `workspace:write`, `agent:read`. The plugin worker runs as `trusted-worker`: it reads and writes files and starts processes with your user's rights, so the capability list is not a sandbox.

## CLI Usage

```bash
# Dispatch a Web review (auto-routes to web_task with pro/xhigh)
gemini-bridge dispatch --brief task.md --target web --work-type review --json

# Dispatch a local macOS App task (directory must be connected in Gemini.app settings)
gemini-bridge dispatch --brief task.md --dir /path/to/repo --target app --json

# Follow up (Web opens a new chat with the task title and up to 4,000 characters of the previous result)
gemini-bridge followup --task-id <id> --text "Compare edge cases" --json

# Inspect status, slots, and history retention
gemini-bridge status --json
gemini-bridge status --all --json
gemini-bridge slots --json
gemini-bridge prune --dry-run --json

# Print the version (-v works too). orca-gemini-bridge and orca-gemini-bridge-mcp are the same commands under the package name
orca-gemini-bridge --version
```

`dispatch --background` skips only the wait after submission. The command still waits for a free slot (up to 60 s by default) and submits the brief before it returns. Without it, the CLI then waits up to 120 s for the result (`--wait-seconds`, max 160).

## Known Limitations & Troubleshooting

- **Live streaming cap while running**: During `running`, the panel's live view refreshes the first `64 KB` from offset 0. Longer outputs remain fully readable via streaming pagination once the task finishes.
- **Chat-only caller jump**: Orca's Host API provides `terminal.focus` for terminal sessions and `orca bot chats open --focus` for Bot branch chats; ordinary chat sessions fall back to opening their workspace (`打开所在工作区`).
- **Gemini Web sign-in**: If a task fails with `needs_login`, sign in once to `https://gemini.google.com/app` inside `ego lite` and retry.
- **`maybe_sent`**: The bridge was cut off while sending, or could not confirm the send, so Gemini may have received the message. Look at the conversation in Gemini before you dispatch again. The slot stays in `error` until you release it in the panel or with `gemini-bridge slots --release <slot_id>`.
- **Gemini.app Accessibility**: If `doctor` reports `orca computer` unavailable on macOS, grant Accessibility permission to Orca in System Settings → Privacy & Security → Accessibility.
- **Permission caution**: `defaultPermission` defaults to `ask` (the bridge clicks no confirmation card). Only opt in to `safe_auto` or `full_access` if you explicitly accept automated confirmation clicking on trusted directories.

## Security & Compliance Disclaimer

- Drives the official **Gemini.app** (via macOS Accessibility through `orca computer`) and **Gemini Web** (via user-authenticated `ego-browser`) on your own machine.
- Performs **no** private API reverse engineering, **no** credential extraction, **no** CAPTCHA/anti-bot bypassing, and **no** automated account switching.
- On macOS, `gemini-bridge doctor` reads `~/Library/Preferences/com.google.GeminiMacOS.plist` and `~/Library/Application Support/com.google.GeminiMacOS/account_config` **read-only** to list your connected folders. It does not modify them or send them over the network. It writes the result, including the account alias and folder paths, to `doctor.json` in the state directory and shows it in `doctor` output and the panel. To share a report, use `gemini-bridge doctor --redact`: it prints only versions, states and counts, and saves nothing.
- Users are responsible for complying with Google's and their organization's terms of service, data handling policies, and rate limits.

## Development & Verification

```bash
npm run build
npm run typecheck:cli
npm run typecheck       # after `orca plugin types` or `orca plugin dev load .`
npm test                # needs Node >= 22.18
orca plugin test .
orca plugin check .
orca plugin validate .
npm run privacy:check
```

## License

[MIT](LICENSE)
