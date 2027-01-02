# orca-gemini-bridge

[English](README.md) | [简体中文](README.zh-CN.md)

> **Unofficial community project.** It is not affiliated with, endorsed by, or sponsored by Google. "Gemini" and "Gemini.app" are trademarks of Google LLC.

Hand a task from Claude Code, Codex, Antigravity or your terminal to the Gemini you already subscribe to. The bridge drives Gemini on the web, or Task mode in Gemini.app on macOS, in the background and saves the answer as Markdown. It comes as a CLI, a stdio MCP server and an optional Orca plugin.

**The problem it solves:** your coding agent does the work while your Gemini subscription sits idle, and copying text between the two breaks your flow. Send reviews, research and small, well-scoped tasks across instead.

Read [when not to use it](#when-to-use-it-and-when-not-to) and [whether it can change your files](#will-it-change-my-files).

## Install

You need:

- Node.js 20.10 or later.
- [ego lite](https://github.com/citrolabs/ego-lite), which provides `ego-browser`. Install it, open it and sign in to <https://gemini.google.com/app> in it. Gemini.app tasks [need more](#platforms).

The command is `orca-gemini-bridge`. `gemini-bridge` is a short name for it, but if you installed an older version, or someone else's package with that name, the short name can start a different copy. These docs use the long name.

```bash
npm install -g orca-gemini-bridge
orca-gemini-bridge config --set-language en   # output is Chinese by default
orca-gemini-bridge setup-agent --agent all --dry-run
```

The dry run writes nothing and shows what would be added for Claude Code, Codex and Antigravity. If it looks right, run it again without `--dry-run` and check your setup:

```bash
orca-gemini-bridge setup-agent --agent all
orca-gemini-bridge doctor
```

- Install globally first. `setup-agent` refuses to run through `npx`, whose temporary directory can disappear.
- `all` skips a tool that has no config file yet. Name the tool, for example `--agent codex`, to create one.
- Start a new session in your agent so that it loads the server.
- The language setting covers the command line, the MCP server and the plugin. The reason why a task failed is stored in the language that was set at that moment, and stays in it.
- After you switch the language, start a new agent session: most clients read the MCP tool descriptions only when they connect.

## Run your first task

With ego lite running and signed in:

```bash
orca-gemini-bridge dispatch --brief-text "Explain the difference between TCP and UDP in three sentences." --target web --mode readonly_text --json
```

This opens a plain chat on Gemini Web. It sends your sentence, with a short instruction the bridge appends, and reads or writes none of your files. It usually takes less than a minute, and a few minutes when it is slow.

The command waits up to 120 seconds. With `"status": "done"`, the answer is in `result`. With `"status": "running"`, do not send it again. Fetch it with the `task_id` from the output:

```bash
orca-gemini-bridge status --task-id <task_id> --json
```

The answer is also saved as a Markdown file, at the `result_path` shown in the output.

## When to use it, and when not to

| Your situation | What to use |
|---|---|
| You want a review, research or a second opinion from your Gemini subscription without leaving your agent or terminal | This bridge (Gemini Web) |
| A small, clearly scoped task in a local folder on a Mac that meets the [requirements](#platforms), and you can approve its cards | This bridge (Gemini.app) |
| A coding agent in your terminal that runs on your Google AI plan | Google's [Antigravity CLI](https://antigravity.google/product/antigravity-cli), which also has a [headless mode](https://antigravity.google/docs/cli/headless/) |
| A server, CI, production code, Linux, or a documented programmatic interface | The [Gemini API](https://aistudio.google.com/docs) |
| Work that needs shell commands, secrets or a large multi-file refactor, or a change that takes seconds | Your main coding agent |
| Your data or your organization's rules do not allow automating these apps | Do not use this bridge |

## Will it change my files?

| Route | Reads your project | Writes your project |
|---|---|---|
| Gemini Web | No | No. The answer is saved in the bridge's state directory. |
| Gemini.app (`--dir`) | Yes | **Yes.** Gemini.app works inside that folder. |

- A `dispatch` with `--dir` and no `--mode` goes to Gemini.app. With `--mode readonly_text` it goes to the Web, which gets only your brief, so paste in what it needs.
- App tasks keep `brief.md` and `result.md` in `.gemini-bridge/<task_id>/` inside the project. The bridge adds that folder to `.git/info/exclude`, not to `.gitignore`.
- Review `git diff` after an App task.
- When an App task ends, `status`, `wait` and the plugin card say whether the Git working tree of its directory changed while it ran (`workspace_changed` in `--json` and MCP replies). The bridge only looks; it does not stop or undo anything.
  - It means changed **while the task ran**, not changed by Gemini: your own edits and other agents' count too. Give a task its own worktree to keep them apart.
  - Files Git ignores are not looked at, and neither is `.gemini-bridge/`. The start and end of a round are compared, so a change that was undone in between may not show.
  - `null`, shown as no sentence at all, means not known: for example outside a Git repository, when Git fails or takes over 10 seconds, or when the bridge did not see Gemini stop. It does not mean unchanged.
  - After a cancel the answer is recorded once Gemini has been seen to stop, a moment after the status changes, so `wait` may return without it. Ask `status` again.

The permission level decides which Gemini.app confirmation cards the bridge clicks for you:

| Level | What the bridge clicks |
|---|---|
| `ask` (default) | Nothing. You answer each card in Gemini.app; until then the task shows `needs_approval`. |
| `safe_auto` (opt-in) | Allow on read and edit tool cards, matched by tool name only; folder-access cards whose folder name equals the task folder's name; Continue when a backup cannot be made, so the change goes ahead without one. |
| `full_access` (opt-in, high risk) | Every tool, folder-access and backup card, including commands, network and delete. Directories are not restricted by the code. |

**These levels are not a sandbox.** The bridge cannot limit what Gemini.app reads or writes, and `ask` does not make the app ask before every change. A card the bridge does not recognize is left to you at every level.

- `--permission-cap <level>` can only lower the level for one task, and a follow-up never runs higher than the round before it.
- An agent that can run shell commands can still change the default with `orca-gemini-bridge config --set-permission <level>`.
- The bridge refuses `~/.orca/bots/` as an App directory, including through symlinks.

## Platforms

| | Gemini Web | Gemini.app |
|---|---|---|
| macOS | Supported | Supported on macOS 15+ with Apple silicon |
| Windows | Experimental, unverified | Not available |
| Linux | Not supported for now | Not available |
| Needs | Node.js 20.10+; ego lite signed in to Gemini | [Gemini.app](https://support.google.com/gemini/answer/17011627) (macOS 15+, Apple silicon); [Orca](https://github.com/stablyai/orca) 1.4.276+ with Accessibility permission; the project folder connected in Gemini.app |

To connect a folder, open Gemini.app settings (⌘,) and go to Tasks → Connected Folders.

`ego-browser` has no official Linux build: ego lite lists Linux on its roadmap. It does publish a Windows build, but this bridge has not been run on a real Windows machine. Off macOS, anything that needs the App fails with `app_unsupported`.

`orca-gemini-bridge doctor` judges the two carriers separately and passes (exit 0) if either one is usable; `--target web|app` checks one. It cannot tell whether the browser is signed in, so a pass does not prove that a Web task will run.

## Use it from your agent

After `setup-agent`, ask in plain words, for example: "Send this plan to Gemini with gemini-bridge and summarize the review."

The MCP server has four tools: `dispatch`, `followup`, `status` and `cancel`. `setup-agent` registers the server and a Skill:

| `--agent` | Files it changes |
|---|---|
| `claude` | `~/.claude.json`, `~/.claude/.claude.json` if present, `~/.claude/skills/gemini-bridge`. With `CLAUDE_CONFIG_DIR` set, the files in that directory instead. |
| `codex` | `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`), `~/.agents/skills/gemini-bridge` |
| `antigravity` | `~/.gemini/config/mcp_config.json`, `~/.agents/skills/gemini-bridge` |
| `cursor` | Nothing. It prints a snippet for `~/.cursor/mcp.json`. |

It edits only its own entry and checks every file before writing any. If one cannot be edited safely, it writes nothing and prints a snippet to paste. A failed write restores all of them. Before changing an existing file for the first time, it keeps a private copy next to it. `--uninstall` removes the entry; the shared Skill in `~/.agents/skills` stays. Orca's own profiles are never touched.

Over MCP, `dispatch` and `followup` wait 45 seconds by default, then return `running` with a `task_id`. A task that needs approval returns at once as `needs_approval`. To wait for the result, call `status` with `task_id` and `wait_seconds` (at most 160) instead of asking over and over.

## Orca plugin (optional)

The plugin adds a right-sidebar panel with slots, progress, results and an approval button. It also shows the bridge's resource use, sampled when you open or refresh it.

**Installing the plugin alone is not enough.** Orca starts the plugin's MCP server as `orca-gemini-bridge-mcp`, looked up on `PATH` with no fallback to the old name, so install the npm package too. If the command is missing, `doctor` and the panel show how to install it, and the panel has a **Copy Install Command** button. If you already ran `setup-agent` for a tool, that tool keeps using its own entry. You will not get two servers.

```bash
orca plugin install https://github.com/BryanYue/orca-gemini-bridge
```

The command stops with `approval_required`, lists the access the plugin asks for, and prints the command to re-run with `--approve`. An update needs approval again if it asks for more than the version you approved. The plugin worker runs as `trusted-worker`, with your user's rights; its capability list is not a sandbox.

Change settings with `orca-gemini-bridge config` or in Orca Settings → Plugins → Gemini Bridge (Unofficial): both change the same settings. The settings page shows a command-line change only after the plugin starts again, for example when you restart Orca. Use the settings page only while the plugin is enabled: what you change there while it is disabled is overwritten by the current settings when you enable it again.

The settings page keeps its explanations short. The rest:

- **Default permission.** What each level clicks is under [Will it change my files?](#will-it-change-my-files). The default is `ask`; `safe_auto` and `full_access` are opt-in. `safe_auto` matches read and edit cards by tool name only, and folder-access cards by folder name only. A dispatch can only lower the level.
- **Default model** (Web only). `fast` suits everyday work, extraction and unit tests, `thinking` reasoning and synthesis, `pro` deep analysis and code. `helium`, `carbon` and `neon` are accepted as old aliases. The `--work-type` presets are under [How it behaves](#how-it-behaves).
- **Model menu keywords.** They are tried before the built-in names, with the keys `fast`, `thinking` and `pro`.
- **Slots.** App and Web are counted separately, so the defaults make 10 slots in all.
- **Approval timeout.** Time spent waiting for your approval does not count toward the task timeout.
- **Overflow to the Web.** Only for `--target auto`: `--target app` never overflows. Neither side takes over when the other fails.

Claude Code and Codex get the bridge tools from the plugin, but Antigravity does not: run `orca-gemini-bridge setup-agent --agent antigravity` for it.

## What you can rely on

**Depend on these:**

- The command names `orca-gemini-bridge`, `orca-gemini-bridge-mcp`, `gemini-bridge` and `gemini-bridge-mcp`.
- The four MCP tools `dispatch`, `followup`, `status` and `cancel`.
- Six task statuses: `queued`, `running`, `needs_approval`, `done`, `failed`, `cancelled`.
- Keys in `config.json` that this version does not know are kept.

**Best effort:**

- Switching model and thinking level on the Web. If a menu option is missing, the task runs with the page's current setting; check `applied_mode_label`.
- Recognizing dialogs and confirmation cards.
- Keeping up when Google changes the web page or the app.

**Not promised:**

- A sandbox or a read-only mode for App tasks.
- That a cancel or timeout stopped Gemini. When the bridge cannot confirm it, the slot stays in `error`.
- That a failed send never reached Gemini, unless `retry_safe` is `true`. See `maybe_sent` under [Troubleshooting](#troubleshooting).
- Switching between App and Web when one of them fails.
- That Gemini gets everything in your language. The few sentences the bridge adds to your message are always in Chinese. On the Web they ask Gemini to answer in the language of your brief. For Gemini.app they do not, so name the language in the brief if it matters.

## Commands

```bash
# Web review of the request written in task.md. With no --mode, code and review
# tasks use the Gemini web page's own Task mode (web_task)
orca-gemini-bridge dispatch --brief task.md --target web --work-type review --json

# Gemini.app task; the folder must be connected in Gemini.app
orca-gemini-bridge dispatch --brief task.md --dir /path/to/repo --target app --json

# Follow up on a finished task
orca-gemini-bridge followup --task-id <task_id> --text "Compare edge cases" --json

# Wait until a task is done or needs you
orca-gemini-bridge wait --task-id <task_id> --json

# Look and clean up
orca-gemini-bridge status --json
orca-gemini-bridge status --all --json
orca-gemini-bridge cancel --task-id <task_id> --json
orca-gemini-bridge slots --json
orca-gemini-bridge slots --release <slot_id>
orca-gemini-bridge prune --dry-run --json

orca-gemini-bridge --version
```

`dispatch --background` skips only the wait after submission: the command still waits for a free slot (up to 60 seconds by default) and sends the brief before it returns. For `dispatch` and `followup`, `--wait-seconds` defaults to 120, at most 160. `orca-gemini-bridge --help` lists every option.

`wait` prints what `status --task-id` prints and returns when the task ends or needs approval. It has no limit unless you pass `--wait-seconds`, and it never cancels the task: running out of time or pressing Ctrl-C leaves it running. It follows the round that was current when it started; if a follow-up starts another one, it exits 1.

| Exit code | Meaning |
|---|---|
| 0 | Done |
| 1 | Failed, or the command itself could not do its job (unknown task, a new round started) |
| 2 | Invalid parameters |
| 3 | Waiting for your approval |
| 4 | Cancelled, or stopped in the browser |
| 124 | `--wait-seconds` ran out; the task is still going |

When a task fails, waits for your approval, or is cancelled without Gemini confirming that it stopped, the output says what to do next. In `--json` and over MCP the task then has an `attention` field:

| Field | Meaning |
|---|---|
| `code` | What happened, for example `needs_login` or `maybe_sent` |
| `phase` | `before_send`: Gemini did not get the message. `sending`: it is not known. `after_send`: Gemini has it. |
| `retry_safe` | `true`: sending again will not put the message into Gemini twice. It does not mean that sending again will work. |
| `next_steps` | What to do, in the language you set. The wording can change, so do not parse it. |

An error of `dispatch` or `followup` that comes without a task has the same field in `--json`. Over MCP, its text lists the next steps.

## How it behaves

- **Modes.** `--mode workspace` works in a folder through Gemini.app, `readonly_text` is a plain Web chat, and `web_task` is the Web page's own Task mode.
- **Routing.** Without `--dir`, a task goes to the Web. With `--dir`, it goes to Gemini.app unless `--mode` is `readonly_text` or `web_task`. `--target app` cannot be combined with those two modes. The App and the Web do not back each other up. The one exception: an auto-routed `--dir` task may use the Web when no App slot is available (each one is in use, or the free ones are bound to another directory), if you passed `--allow-web-fallback` and the overflow setting (on by default) is on. It then gets the brief text only.
- **Follow-ups.** On the Web, a new chat gets the task title and up to 4,000 characters of the last answer there is, also when the round after it failed. If that answer was not written to its end, Gemini is told that it may be incomplete. In Gemini.app, the task continues in its own conversation.
- **Model settings (Web only).** `--model auto|fast|thinking|pro` and `--effort low|medium|high|xhigh`, or a `--work-type` preset: `extract` (fast, medium), `implement` (fast, high), `code` and `review` (pro, xhigh). `xhigh` selects the page's High option. Gemini.app ignores all three. If your account's model menu uses other names, map them with `orca-gemini-bridge config --set-model-keywords "fast=2.5 Flash,pro=2.5 Pro"`, putting in your menu's names (keys: `fast`, `thinking`, `pro`).
- **Slots.** 5 App and 5 Web by default, 1–10 each.
- **The tab of a Web task.** You can look at it while the task runs. If you open another conversation in it, the bridge does not write to that one, read its answer or stop it. Go back to the conversation of the task, and the bridge reads on. For the first 20 seconds or so after a task was sent, Gemini has not given the conversation its own address yet, and the bridge knows it by the beginning of the question. It cannot tell it from another one then if that question begins with the same words.
- **Stopping a Web task.** If you cancel a task before it is sent, it is not sent at all. Otherwise, after a cancel or a timeout, the bridge presses Stop, confirms when Gemini asks, and watches until Gemini has stopped, which can take up to 20 seconds. If it does not see that, it leaves the tab on the conversation, and the slot stays in `error`. If there is a Stop button, press it. If not, wait until Gemini has finished. Then release the slot. Once Task mode has handed the work to sub-agents, the page has no Stop button, and all you can do is wait. That tab is in ego lite, in the Space named after the slot, such as `gemini-bridge-web-1`. A chat that Gemini is still writing opens empty in any other tab. Closing the tab does not stop Gemini.
- **Stopping it in the browser yourself.** If you press Stop in that tab while the task runs, the task is cancelled, with the reason `stopped_in_browser`, and its slot is free. What Gemini had written by then stays in `result.md`, and the bridge says that it is incomplete.
- **Results.** Web answers are written to `result.md` as they arrive, keeping tables and code blocks.
- **Focus.** The bridge brings Gemini.app to the front only when you ask, with **Open Gemini to Approve** in the plugin.
- **Orca notifications.** The plugin notifies you when a task needs approval, finishes or fails, but not when you cancel it or stop it in the browser, nor about tasks that had already ended when it started.
- **Retention.** While the Orca plugin runs, it removes finished tasks older than 14 days or beyond 200, with their result folders, every 6 hours. Without the plugin, run `orca-gemini-bridge prune`.

```text
Claude Code / Codex / Antigravity / terminal
              │
  orca-gemini-bridge (CLI)  ·  orca-gemini-bridge-mcp (stdio MCP)
              │
  routing · slot locks · permission level ── ~/.local/state/gemini-bridge/
              │
      ┌───────┴────────┐
  ego-browser      orca computer
  Gemini Web       Gemini.app Task mode (macOS)
```

## Troubleshooting

- **`needs_login`:** sign in to <https://gemini.google.com/app> in ego lite. Send the task again only if the error says that nothing reached Gemini. Otherwise look for it in Gemini first: the login can also be lost after the message was sent.
- **`maybe_sent`:** the send was cut off or could not be confirmed. Look for the conversation before you dispatch again, for a Web task in the bridge's own tab first (see **Stopping a Web task** above), then release the slot.
- **A slot stuck in `error`:** check that its conversation has stopped, for a Web task in that same tab, then `orca-gemini-bridge slots --release <slot_id>` or use the panel.
- **`orca computer` unavailable:** give Orca Accessibility permission in System Settings → Privacy & Security → Accessibility.
- **`npm install` stops with `EEXIST`:** another package already owns a command named `gemini-bridge` or `gemini-bridge-mcp`. Find it with `npm ls -g` and remove it if you do not need it.
- **The wrong copy runs:** `orca-gemini-bridge doctor` shows where each command name on `PATH` points.
- **Reporting a bug:** attach `orca-gemini-bridge doctor --redact`, never the full `doctor` output. The CLI ignores a misspelled option, so check that the output says it is redacted.

## Install from source

Use this instead of the npm package if you want to change the code.

```bash
git clone https://github.com/BryanYue/orca-gemini-bridge.git
cd orca-gemini-bridge
npm ci
node scripts/install.mjs
```

This links the four commands into `~/.local/bin`, which must be in your `PATH`. Then run `setup-agent` and `doctor` as above.

## Uninstall

```bash
orca-gemini-bridge setup-agent --agent all --uninstall
npm uninstall -g orca-gemini-bridge
```

For a source install, delete the four links in `~/.local/bin` instead of running `npm uninstall`. Task history stays in `~/.local/state/gemini-bridge/`.

## Data and compliance

- The bridge drives the official Gemini Web page and Gemini.app on your computer, with the account you are signed in to. It never switches accounts.
- It uses no private API, extracts no credentials and bypasses no CAPTCHA.
- A brief you send goes to Google under your account. A Gemini.app task also lets the app read the folder.
- On macOS, `doctor` reads two Gemini.app preference files, read-only, to list connected folders. It saves the result, with the account alias and folder paths, to `doctor.json` in the state directory and shows it in `doctor` output and the panel. `doctor --redact` prints versions, states and counts only, and saves nothing.
- You are responsible for following Google's terms, your organization's rules and your data handling policies.

## Development

```bash
npm run build
npm run typecheck:cli
npm run typecheck       # after `orca plugin types .`
npm test                # needs Node >= 22.18
orca plugin test .
orca plugin check .
orca plugin validate .
npm run privacy:check
```

See [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
