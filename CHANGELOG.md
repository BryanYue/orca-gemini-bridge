# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.3.2] - Unreleased

### Fixed

- A Web task is sent as soon as the Gemini page can be used, which in Task mode includes the Task button. It used to wait for the whole page to load, and failed after 15 seconds if something on the page never came. If the page does not open at all, the error now says so in plain words.
- A Web task in which Gemini leaves the work to sub-agents is done when the report is written. It used to end minutes earlier, with only the opening words in `result.md`. While only the sub-agents are at work, Gemini shows no Stop button. If you cancel then, or the time runs out, the bridge now says that it could not confirm the stop, and keeps the slot until you release it. The next steps tell you to wait until Gemini has finished, as there is nothing to press.
- If you open another conversation in the tab of a Web task, the bridge leaves it alone. A task is no longer sent into it, its answer is no longer taken for the result, and a cancel or a timeout no longer stops it. The task goes on as soon as the tab shows its own conversation again. Gemini gives a conversation its own address only some seconds after sending. Until then the bridge knows it by the beginning of the question. If you cancel before anything was sent, Stop is not pressed at all.
- If you press Stop in the browser yourself, the Web task is now cancelled, with the reason `stopped_in_browser`, and its slot is free again. It used to count as done, or, if nothing was written yet, to go on until its time was up. What Gemini had written by then stays in `result.md`. The command line, the MCP replies (in `message`) and the panel say that it is incomplete.
- When Gemini gives up before it has finished its answer, a Web task now fails within seconds, with the reason `no_reply`, and its slot is free again. It used to go on until its time was up, or to count as done with what there was. That stays in `result.md`, and the next steps say that it is not the result.
- A cancel or a timeout no longer takes Gemini for stopped because its text stood still for three seconds. If there is no Stop button, the page has to say how the answer ended. Otherwise the slot is kept until you release it.
- A follow-up on the Web no longer passes on half an answer as a confirmed conclusion. If the round that wrote it was stopped, failed, timed out or was cancelled, Gemini is told that it may be incomplete.
- When Gemini does not send a Web task, for example because it opens a dialog first, the bridge now says within seconds what happened, and asks you to check Gemini before you send it again. It used to show the task as running until its time was up, although nothing was in Gemini. This concerned every task whose first line is shorter than about 60 characters, also a short task of one line, and most follow-ups.
- If you are signed in and the bridge finds no input box on the Gemini page, for example because Google has changed it, the task now says that. It used to say that you are not signed in.
- On a Gemini page that the bridge cannot make sense of, a Web task now goes on until its time runs out. It used to count as done once the same text was read three times, even if that was half an answer. What was read is in `result.md` either way.
- After you stop a Gemini.app task, the next one is no longer sent from the chat that the stopped one has left behind. It could end up in the same conversation. If the bridge cannot get to a new chat, it sends nothing and tells you what to do. A draft of your own is not touched: while it is in the input box of the new chat, nothing is sent, and the error asks you to clear the box first.
- The titles in the sidebar of Gemini.app are no longer taken for buttons. With a conversation whose title began with “Send”, or was just “Task”, no new task could be sent. With one that began with “Stop”, a cancel opened that conversation and the task ran on.
- A confirmation card in Gemini.app is judged by its own words only. The reply around it used to count as well. If that had a line that reads like another card, for example because Gemini quoted a file, `safe_auto` and `full_access` could press Allow or Continue on a card that they have to leave to you, and `ask` could show you the wrong question.
- If you open another conversation in Gemini.app just before the bridge presses Send, a follow-up, or a task for a `Bridge Slot N` conversation, is no longer sent into it. The error says that the conversation was switched, and it is safe to send again. If the text is in the input box of your conversation by then, the error asks you to delete it there. New tasks were not sent in that case before either, but the error did not say why.
- What you have typed in Gemini.app and not sent yet stays as it is. A follow-up, or a task for a `Bridge Slot N` conversation, used to write over it, and a cancel could clear it. Now nothing is written or sent while it is in the input box, and the error asks you to send it or clear the box first.

## [0.3.1] - 2027-01-01

### Upgrade notes

- Let running tasks finish before you update, or go back to an earlier version: earlier versions only know the first tab of a Space, and can look at or stop the wrong one. After the update, start new agent sessions.
- If you installed the Orca plugin from GitHub, updating it from 0.3.0 does not ask for approval again. If you load it from a folder on your computer (`orca plugin dev`), Orca asks you to approve it once more after the update. The access it lists is the same as for 0.3.0. We checked both in a running Orca.

### Fixed

- When a task ran out of time and Gemini was seen to stop, the next steps no longer ask you to check whether it has stopped, to stop it, or to release the slot. They only say where the answer so far is and how to go on. If the stop could not be confirmed, they are the same as before. (#41)
- The notification for a task that ran out of time now waits until it is known whether Gemini has stopped, and says so. If the stop could not be confirmed, it says that the slot waits for you to release it. If you ask for the status before that, it says that the bridge is still checking. (#41)
- A Web slot works again after you close the bridge's tab in ego lite. If other tabs kept the Space open, every later task in that slot used to fail. Now the next task or follow-up opens a new tab there. Your own tabs are left alone. (#41)
- A task that you cancel before Send was pressed is not sent any more, on the Web and in Gemini.app. It used to go out, and was stopped after that. Its text is removed from the input box, its slot is free, and the cancel says that nothing reached Gemini, in `message` with `--json` and over MCP. If the text could not be removed, it says so. (#41, #42)

## [0.3.0] - 2027-01-01

### Upgrade notes

- Update the command line and the Orca plugin together, then start new agent sessions: a session that was already open keeps the old MCP server running. Do not run 0.2.0 next to this version. Both use one state directory, and 0.2.0 does not recognize a slot that this version left in `error` with an English reason, so its `prepare-slots` would free the slot while Gemini may still be working.
- If you used `setup-agent`, run it again after the update. It gave your agent a copy of the Skill, and that copy stays the one of 0.2.0 until you do. See what would change with `orca-gemini-bridge setup-agent --agent all --dry-run`, then run it without `--dry-run`.
- You should not have to approve the Orca plugin again, unless you load it from a folder on your computer (`orca plugin dev`): then Orca asks you to. This version asks for no access that 0.2.0 did not have, and Orca keeps your approval in that case. We checked this in a running Orca 1.4.329: updating the plugin from 0.2.0 to 0.3.0 did not ask for approval. If yours asks, approve it as you did before.

### Added

- Notifications when a task finishes or fails, from the Orca plugin: one per round, under the same setting as the notification for approvals. Tasks you cancel, and tasks that had already ended when the plugin started, are not announced. (#29)
- `orca-gemini-bridge wait --task-id <id>` waits until a task ends or needs your approval, and its exit code tells you which. Over MCP, `status` does the same with the new optional `wait_seconds`, up to 160 seconds. (#30)
- What to do next, when a task fails, needs your approval, or was cancelled but may not have stopped. The command line, the MCP replies and the panel list the steps. JSON replies have them in a new optional `attention` field, whose `retry_safe` is `true` only if sending again cannot put the message into Gemini twice. If a Web task may still be going, they name the ego lite Space to look in: a chat that Gemini is still writing opens empty in any other tab. (#31)
- Whether files changed while a Gemini.app task ran. `status`, `wait` and the plugin card say so for the Git working tree of its directory, and `--json` and MCP replies have `workspace_changed`: `true`, `false`, or `null` for not known. Anyone's changes during the task count, not only Gemini's. Files that Git ignores are not looked at, and nothing is prevented or undone. (#32)

### Changed

- With the language set to `en`, more is in English: the command line and its `--help`, the MCP tool descriptions and errors, the plugin's messages, and the reasons why a task failed or was refused. The plugin's settings and command names show both languages. A reason is stored in the language that was set at that moment and is not translated later. Start a new agent session to see the English tool descriptions. (#33, #35)
- The reason why a task failed now only says what happened, and the next steps say what to do about it. Some reasons used to give advice that did not fit. Error codes and `reason` values are the same as before. (#35)

### Fixed

- A task that ran out of time, or whose approval did, no longer says that it was stopped when that could not be confirmed. It says that its slot waits for you to release it, and the next steps give the command for that before they suggest a follow-up. The same goes for a task whose background process died and left its slot in `error`, and for a follow-up refused because of such a slot: that one used to tell you to wait for a task that was not running. (#35, #36)
- A Gemini Web task that may have reached Gemini is no longer recorded as not sent. If a dialog opens after Send was pressed, or the press itself fails, it is `maybe_sent`, and its slot stays in `error` until you release it. Most failures recorded by earlier versions do not say whether Send was pressed, so their `retry_safe` is `false`. (#34)
- If you release a slot and follow up while the bridge is still stopping the round before, the new round keeps the slot and its answer is saved. The slot used to be freed under it, and the answer was lost. (#36)
- Cancelling a Web task that uses Gemini's own Task mode now stops it, and so does its time limit. `code` and `review` tasks use that mode unless you choose another. When Stop is pressed there, Gemini asks whether you really want to cancel. The bridge did not answer, so Gemini wrote on, while the bridge said that the task was stopped and gave its slot to the next one. (#37)
- After a cancel or a timeout, a Web slot is free again only if Gemini was seen to stop. Leaving the page, closing its tab, or a page that could not be read used to count as stopped, but Gemini can go on in all three cases. Now the tab stays on the conversation, so that you can stop it there, and the slot stays in `error` until you release it. A cancel can take up to 20 seconds. (#36, #37)
- If you cancel a Web task while it is being sent and it goes out all the same, the bridge now stops it then. Once Gemini was seen to stop, the slot is free, also if the cancel had said before that it could not tell. Otherwise the slot stays in `error` until you release it. It used to be free while Gemini wrote on. (#37)
- A Web follow-up takes along the last answer there is. After a round that failed without one, for example because you were signed out, it took nothing, and Gemini could not know what you were referring to. (#36)
- `status` and `wait` no longer say that a task is waiting for approval after its approval has timed out. `cancel` on a task that had already ended says so, with its status, instead of saying that it was cancelled now. (#36)
- After you switch the language, the panel no longer shows the last check in the old one. It asks you to run the check again, and does so once after this update. (#36)

## [0.2.0] - 2026-12-31

This is the first release published to npm. It contains everything since 0.1.3. There was no separate 0.1.4 release.

### Upgrade notes

- **Install the npm package before you update the Orca plugin** (`npm install -g orca-gemini-bridge`), or run the source install again (`git pull && npm ci && node scripts/install.mjs`). The plugin now starts `orca-gemini-bridge-mcp`, looked up on `PATH`, which a 0.1.x install did not create. If you installed only the old names, you have to install again, or sessions that were not configured separately lose the bridge tools.
- **If you installed 0.1.x from source**, you have `gemini-bridge` and `gemini-bridge-mcp` links in `~/.local/bin`. That directory is often ahead of npm's on `PATH`, so after `npm install -g` the short name can still start the old copy. The old copy has no `setup-agent` and ignores `--redact`, so `doctor --redact` prints the full report. Type `orca-gemini-bridge`; `orca-gemini-bridge doctor` shows where each name points. Then either update the old folder and run the source install again (command above), or move to npm:
  1. If Claude Code, Codex or Antigravity was set up with the old install, run `orca-gemini-bridge setup-agent --agent all` again. The old entries start the link in `~/.local/bin` and stop connecting once it is gone. 0.1.0 also added that entry to Orca's own Claude and Codex profiles; `setup-agent` does not change those, so remove it there by hand.
  2. Check where the two links point: `ls -l ~/.local/bin/gemini-bridge ~/.local/bin/gemini-bridge-mcp`
  3. Only if both lead into your old `orca-gemini-bridge` folder, delete them: `rm ~/.local/bin/gemini-bridge ~/.local/bin/gemini-bridge-mcp`. If one points somewhere else, leave that one.
- A copy in `~/.local/bin` counts only if that directory is on `PATH`. `doctor` now reports the command as missing otherwise.
- Orca asks you to approve the updated plugin again.
- Installing the plugin does not give Antigravity the tools. Run `orca-gemini-bridge setup-agent --agent antigravity` for it.
- Some results change. See **Changed** below.

### Added

- Command names that match the package: `orca-gemini-bridge` and `orca-gemini-bridge-mcp`. The old names still work. (#14)
- `--version` and `-v`. (#14)
- `orca-gemini-bridge setup-agent` registers the MCP server and the Skill with Claude Code, Codex and Antigravity, and prints a snippet for Cursor. It has `--dry-run` and `--uninstall`, keeps a backup, and restores every file if a write fails. `scripts/setup-hosts.mjs` now forwards to it. (#17)
- `doctor` reports Gemini Web and Gemini.app separately. New: `--target web|app`, `--redact`, and a check of where each command name on `PATH` points. (#16)
- When the plugin's command is missing, `doctor` and the panel show how to install it, and the panel has a **Copy Install Command** button. (#19)
- A bug report form, this changelog and a rewritten README. (#20)

### Changed

- The Orca plugin starts its MCP server as `orca-gemini-bridge-mcp`, with no fallback to the old name. (#19)
- `doctor` checks that name on `PATH` only, and no longer accepts a copy in `~/.local/bin` that is not on `PATH`. (#19)
- `allow_web_fallback` accepts only `true`, `false`, `null` or no value. Anything else returns `invalid_params`. (#7)
- `target=app` with `mode=web_task` or `mode=readonly_text` returns `invalid_params`. An explicit `target=app` never moves to the Web. (#7)
- With the Web carrier disabled, a `readonly_text` task with a directory returns `web_disabled`. It used to go to Gemini.app. (#10)
- A follow-up runs at the lowest of the current setting, the previous round and the request. To give a task more permission, dispatch a new one. (#10)
- `prepare-slots` skips slots that are in use, and slots that wait for you to release them because Gemini may still be working. `ok: true` no longer means that every slot was prepared. (#10, #18)
- An approval timeout frees the App slot only when the stop is confirmed. Otherwise the slot stays in `error`. (#9)
- If the background process of a task exits before the task has finished, a `Bridge Slot N` or Web slot stays in `error` until you release it. Other App slots are free again. (#23)
- Gemini.app conversations are identified by task id, not by title. A new `Bridge Slot N` conversation needs a unique title, or the dispatch fails and sends nothing. (#11)
- The first message into a `Bridge Slot N` reads the whole sidebar first. The longer the sidebar, the longer this takes: several seconds with many conversations. If it is too long to read to its end (about 900 conversations), the task is refused. (#23)
- Any Gemini.app card with one Allow and one Cancel button that the bridge does not recognize is reported as waiting for approval. No permission level clicks Allow on it. (#12)
- A cancel reports a stop only after the conversation shows neither a card nor the Stop button. (#12)
- Off macOS, anything that would use Gemini.app fails with `app_unsupported`, also with `allow_web_fallback`. (#15)
- `doctor` passes if either carrier is usable. Linux now fails. A Mac with Gemini.app but no connected folder fails if the Web carrier is not usable either. Slots in `error` no longer count as ready. (#16)
- `setup-agent --agent all` skips the Skill for a tool that has no config file, keeps keys you added to the entry, and treats a misspelled option as an error. It refuses to run from an `npx` directory. (#17)
- `--help`, unknown commands, `prune --dry-run` and `doctor --redact` no longer create the state directory. (#16)
- The READMEs, plugin descriptions and Skill text now match what the code does. (#8)

### Fixed

- The Web driver no longer presses Enter after a successful click on Send, which could send a prompt twice. (#9)
- A send cut off after it started is reported as `maybe_sent`, and the error text says to check Gemini before you send again. (#9, #11)
- Saving settings keeps the keys this version does not know. (#10)
- The Orca plugin no longer overwrites `config.json` with its own settings each time it starts. What you set with `orca-gemini-bridge config`, such as the language or a lower permission level, now stays, and the plugin's settings page follows it. (#25)
- Gemini.app: the sidebar returns to the top after a search, every waiting task reports its approval, and an approval stays reported until it is seen to be given. (#12, #18)
- Windows directory paths such as `C:\…` and `\\server\share` are accepted. Windows remains experimental and unverified. (#15)
- A build starts from an empty `dist/`, so output of deleted sources is not packaged. (#14)
- Gemini.app: after the background process exits unexpectedly, the next task is no longer sent into an old conversation. (#23)
- Gemini.app: a `Bridge Slot N` title is checked for duplicates across the whole sidebar, not only the part on screen. With a duplicate, the task is refused and nothing is sent. (#23)
- Lowering the number of slots keeps a slot that may not have stopped until you release it. (#23)
- Without ego-browser, a Gemini Web task now says to install ego lite and sign in, instead of `spawn ego-browser ENOENT`. (#22)

### Internal

- Plugin tests no longer touch the developer's real state directory. (#5)
- CI installs the packed tarball offline and tests Node.js 20.10.0 and 22. (#6)

## [0.1.3] - 2026-12-29

### Fixed

- Web driver: handles another Gemini web layout, keeps side navigation and toolbar buttons out of answers, works under the page's content security policy, and keeps polling state across processes.
- A send that may have gone out, or a stop that could not be confirmed, leaves the slot in `error` instead of freeing it.
- A failed follow-up no longer rolls back a task that was cancelled in the meantime.

## [0.1.2] - 2026-12-29

### Fixed

- Web driver: finds the composer and the answer by page structure after a Gemini web redesign, and no longer mistakes a banner for being signed out.

## [0.1.1] - 2026-12-29

### Added

- An English interface and a `language` setting. Chinese stays the default.

### Changed

- The default permission level is now `ask`. It was `safe_auto`.
- The minimum Node.js version is 20.10.0.
- MCP calls wait 45 seconds by default instead of 120.
- The project is labelled as unofficial.
- The setup and `doctor` scripts no longer touch Orca's own Claude and Codex profiles.

### Fixed

- The source installer refuses to overwrite a file that is not a symlink.
- Releasing a slot is refused while its task is active.
- Symlinks in the App handoff folder are refused.

[Unreleased]: https://github.com/BryanYue/orca-gemini-bridge/compare/v0.3.2...HEAD
[0.3.2]: https://github.com/BryanYue/orca-gemini-bridge/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/BryanYue/orca-gemini-bridge/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/BryanYue/orca-gemini-bridge/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/BryanYue/orca-gemini-bridge/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/BryanYue/orca-gemini-bridge/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/BryanYue/orca-gemini-bridge/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/BryanYue/orca-gemini-bridge/compare/v0.1.0...v0.1.1
