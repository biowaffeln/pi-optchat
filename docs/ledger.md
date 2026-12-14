# The thread ledger

## Why

The memory view is history: one-line summaries, oldest first. It is good at "what happened" and bad at "what is open right now". Open state (which PR waits for review, which question waits for the user, which agent is still running) ends up spread over a dozen subagent reports and replies, and only the newest line about each thing is true. A user who comes back after half an hour and reads only the last message has no single place that says what is going on.

The ledger is that place. It holds the open work as a small set of **threads**, each with a status, its agents, its links and its open questions. The main agent keeps it current with a tool, sees it when new input arrives, and ends a message that follows background work with the questions still open on the threads it is about.

## Model

A thread is one piece of work the user cares about that outlives a turn: a PR, a migration, a decision that waits on the user.

| Field | |
| --- | --- |
| `id` | `t1`, `t2`, … in order of creation, per profile |
| `title` | One line |
| `status` | `running`, `needs-user`, `in-review`, `done` or `parked` |
| `cwd` | Optional: the project it is about |
| `runs` | Subagent runs attached to it: id, title, last state, started, ended, the PID of the process whose session runs it, and the machine that process runs on |
| `links` | PRs, branches, files: `{ ref, label? }`, one per `ref` |
| `questions` | `{ id, text, recommendation?, options?, asked, answered?, answer?, answeredBy? }`; ids `q1`, `q2`, … across the whole ledger. `answeredBy` is the `by` of the resolve event: `user` for an answer from the [board](board.md), `agent` for the tool |
| `log` | Dated lines, one per change (the last 30 in the derived state) |
| `answeredSinceStatus` | Derived: `true` when a question was answered after the status was last set, so a reader (the board) can tell an answered needs-user thread without the capped log |

The status is set only by the agent (or the user, later): nothing changes it on its own. A run finishing is logged on its thread but does not move it to `in-review` or `needs-user`, since only the agent knows which it is.

A `done` thread is closed for new work: `ask` on it and a `spawn` naming it are refused until the agent sets another status, which reopens it. Notes, links and run events still land on it (a run may end after its thread closed). A thread with open questions can't be closed (by `close` or status `done`) until they are resolved, with the answer or why they no longer apply.

## Files

Per profile, beside `main/` and `config.json`:

```
ledger/events.jsonl   the log: one JSON event per line, append-only (source of truth)
ledger/state.json     the current state, folded from the log (a convenience copy)
ledger.sock           the write lock (a named pipe on Windows)
```

Each event is `{ "v": 1, "at": ISO date, "by": "agent" | "optchat" | "user" | …, "type": …, "thread": id, … }`:

| `type` | Fields |
| --- | --- |
| `create` | `title`, `status`, `cwd?` |
| `status` | `status`, `note?` |
| `ask` | `question` (id), `text`, `recommendation?`, `options?` |
| `resolve` | `question`, `answer` (`by: "user"` when the user answered on the board) |
| `link` | `ref`, `label?` |
| `note` | `text` |
| `run` | `run` (id), `state` (a run state), `title?`, `pid?`, `machine?` |
| `close` | `note?` (sets status `done`) |

The event format is unchanged by the board: it writes an ordinary `resolve` with `by: "user"`. `answeredBy` exists only in the folded state, so older logs fold as before (their resolves read as the agent's).

Writers append under the lock (with fsync; a write cut short is truncated away) and rewrite `state.json` (atomically, via rename) in the same critical section, so `state.json` always matches the log at the moment it was written. Its `events` field is the number of non-empty lines it was folded from, skipped ones included; a reader that sees more non-empty lines in `events.jsonl` than that may fold the log itself. Lines that don't parse (a write cut off mid-line by a crash) or don't fit the model are skipped, never fatal. An event for a thread that doesn't exist is ignored.

Why a log: a second reader (the [board](board.md)) can watch one file grow and see every change with its date and author, two writers never overwrite each other, and the full history survives even though `state.json` keeps only a short log per thread. The folder is in the profile's Git checkpoint like the rest of its state.

## How the agent uses it

- **`ledger` tool** (main agent only): `list` (open threads in short, done ones by name) and `show` (one thread in full, with its log) read it; `create`, `status`, `ask`, `resolve`, `link`, `note`, `close` change it and return the thread as it now stands.
- **`spawn`** takes an optional `thread` per task. The run is attached to that thread, and from then on OptChat records its state changes there by itself: started or resumed (`running`), `paused`, `completed`, `failed`, `stopped`, `interrupted`. A thread id that doesn't exist, or a done thread, fails the spawn before anything starts. Nested runs (a subagent's own subagents) are not recorded: their spawn has no `thread` field, and one passed anyway is dropped.
- **Dead sessions.** Run history is per branch while the ledger is per profile, so a session that was killed leaves its runs `running` or `paused` on their threads. Two things correct that. Each `run` event carries the PID of the process whose session runs it and that machine's id (`machineId()`, as branches record it), and readers (the status block, the tool, `/optchat ledger`) show a live-looking run whose process is gone as `interrupted (its session is gone)`. Only a run recorded on this machine is checked: on a profile shared across hosts or containers, another machine's PIDs mean nothing here, so its runs are taken at their word; an event from before `machine` existed counts as this machine's. `state.json` keeps the recorded state, so another reader should make the same check. And when the next session starts on the profile, the runs its recovery marks interrupted are recorded on their threads like any other change. Shutdown waits for the ledger's pending writes, so the stops and cut-offs of a normal close are recorded before Pi exits.
- **Status message**: the main agent's requests already end with an uncached `[OptChat status]` message on new input (the agents at work). The ledger block goes there too: the threads that are not done, those with open questions first (whatever their status), then `needs-user`, a few lines each (status, running agents, the last links, open questions with recommendations and up to four options). It is capped at about 4,000 characters; threads that don't fit are named by id, status and open-question count, with a pointer to `ledger list`. It is rebuilt on every request and never stored, so it costs no cache: the view and the turn keep their cache marks. It is only sent with new input, not after a tool result, so a turn reads the current ledger with `list` or `show`, and its own changes return the updated thread.
- **Prompt**: the system prompt tells the agent to create a thread for background work, pass its id to `spawn`, keep status, links and questions current, and end a message that follows background work with the questions still open on the threads it is about, each with its recommendation (and a count of the others rather than all of them), so the last message is complete on its own.
- **`/optchat ledger`** shows the ledger to the user: every open thread in full, with a count of done ones (`/optchat ledger all` lists those too).

## How the user answers

Two ways: typed in plain chat, where the agent records it with `ledger resolve`, or on the [board](board.md), which records the answer as the user's `resolve` (`by: "user"`) right away and then delivers it into a session as a `[board answer]` user message, exactly once, through its outbox. An option's label wins over its number, so with options `3`, `5`, `10` the answer `3` is the option `3`. The first answer to a question wins: a second resolve is refused, except that a `resolve` from the tool on a question the user already answered on the board is harmless (it changes nothing and says so).

## What attaches later

Not in this step, but the format is meant for them:

- **Quiet subagent reports.** Today every report starts a turn. With threads in place, a report on a thread could update the ledger and stay out of the chat unless it finishes the thread or raises a question; the user-facing message would be generated from the thread instead. The `run` events already carry what that needs.
- **Thread tags on memory messages.** Messages could carry the thread id they belong to (in the log entry, not the text), so the view or the browser can filter by thread and a thread can link to the messages that moved it.
- **The board starting sessions.** The [board](board.md) runs inside a session today and only talks to sessions that are open; starting one for an answer would make it its own process.
