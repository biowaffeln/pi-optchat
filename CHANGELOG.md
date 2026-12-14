# Changelog

Pi shows the entries newer than the version you last saw on its next launch after an update.

## [Unreleased]

## [0.11.7] - 2026-12-14

- Thread ledger: the main agent keeps the open work as threads (status, agents, links, open questions) with a new `ledger` tool
  (which can also `list` and `show` it), sees the open threads when new input arrives, and ends messages after background
  work with the questions still open on that work. `spawn` tasks take a `thread`, and those runs are recorded on it as they
  start, pause and end; a run whose session was killed shows as interrupted. `/optchat ledger` shows it. See docs/ledger.md.
- `/optchat answer` answers an open ledger question directly: it sends the answer to the agent, naming the thread and quoting
  the question, and records it as the user's once the agent has it. Open questions show the command that answers them.
- Profile and ledger locks no longer fail now and then when several Pi processes take them at once.
- `/optchat board` serves a local web board of the ledger at `http://127.0.0.1:4590/`: threads by status, live, with their
  questions, agents, links and log. Answering a question there records it as yours and delivers it into a session on the
  profile exactly once, also if no session is open yet. See docs/board.md.
- The board and the memory browser (`/optchat browse`) share one look, light or dark following the system, with a toggle.
  The board: four columns, waiting times on threads that need you, a resizable thread pane with the question, its options
  and a reply box (⌘↵ answers), the activity with status changes and a "since you last looked" line, and a full-width
  thread view (`f`, Esc). The board's Memory tab opens the last memory browser snapshot.

## [0.11.6] - 2026-11-30

- Profiles per folder: after you pick a profile in a new session, OptChat asks whether to always use it in that folder
  (Yes / No / Don't ask again). Answers are saved in `~/.optchat/folders.json` and apply to subfolders; the deepest
  entry wins. `/optchat forget folder` removes the entry for the current folder.
- `OPTCHAT_PROFILE=<name>` picks the profile for new sessions, after a resumed session's binding and `--optchat-profile`.
- With only one profile, new sessions open it without showing the picker.
- Headless and RPC sessions also use `OPTCHAT_PROFILE` and the folder map; they still never ask.

## [0.11.5] - 2026-11-25

- `/optchat merge` merges the current session into the profile's shared memory right away, so another session opened
  afterwards knows its history without waiting for this one to close or go idle.

## [0.11.4] - 2026-11-17

First release on npm, as `@biowaffeln/pi-optchat`. If you installed from git, switch with
`pi remove git:github.com/biowaffeln/pi-optchat@v0.11.3` and `pi install npm:@biowaffeln/pi-optchat`.

Ported from upstream [jonaslsaa/pi-optchat](https://github.com/jonaslsaa/pi-optchat):

- The compactor asks again when the model replies with no text at all, instead of failing the summary (#292).
- The memory prompt says that newer statements replace older ones, and that a tool can show a newer state than the chat (#280).
- The compactor sees the images in a message, so summaries can say what a screenshot shows (#284). Each image costs a little on the compactor's model.
- Subagent tasks can carry a short title. The Agents page, the status line and reports (`[id · title]`) show it, and worktree commits use it (#243).
- OptChat keeps working when a Pi RPC host switches sessions (#258).

Fixes:

- When another session binds over an open one, the old session's branch is closed and merged first instead of being left open.
- Subagents still skip loading a second copy of OptChat under the new package name.
