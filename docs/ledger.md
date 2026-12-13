# The thread ledger

## Why

The memory view is history: one-line summaries, oldest first. It is good at "what happened" and bad at "what is open right now". Open state (which PR waits for review, which question waits for the user, which agent is still running) ends up spread over a dozen subagent reports and replies, and only the newest line about each thing is true. A user who comes back after half an hour and reads only the last message has no single place that says what is going on.

The ledger is that place. It holds the open work as a small set of **threads**, each with a status, its agents, its links and its open questions. The main agent keeps it current with a tool, sees it at the start of every turn, and ends its messages with the open questions it holds.

## Model

A thread is one piece of work the user cares about that outlives a turn: a PR, a migration, a decision that waits on the user.

| Field | |
| --- | --- |
| `id` | `t1`, `t2`, … in order of creation, per profile |
| `title` | One line |
| `status` | `running`, `needs-user`, `in-review`, `done` or `parked` |
| `cwd` | Optional: the project it is about |
| `runs` | Subagent runs attached to it: id, title, last state, started, ended |
| `links` | PRs, branches, files: `{ ref, label? }`, one per `ref` |
| `questions` | `{ id, text, recommendation?, options?, asked, answered?, answer? }`; ids `q1`, `q2`, … across the whole ledger |
| `log` | Dated lines, one per change (the last 30 in the derived state) |

The status is set only by the agent (or the user, later): nothing changes it on its own. A run finishing is logged on its thread but does not move it to `in-review` or `needs-user`, since only the agent knows which it is.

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
| `resolve` | `question`, `answer` |
| `link` | `ref`, `label?` |
| `note` | `text` |
| `run` | `run` (id), `state` (a run state), `title?` |
| `close` | `note?` (sets status `done`) |

Writers append under the lock and rewrite `state.json` (atomically, via rename) in the same critical section, so `state.json` always matches the log at the moment it was written. Its `events` field is the number of events it folds; a reader that sees more lines in `events.jsonl` than that may fold the log itself. Lines that don't parse (a write cut off mid-line by a crash) or don't fit the model are skipped, never fatal. An event for a thread that doesn't exist is ignored.

Why a log: a second process (the web board below) can watch one file grow and see every change with its date and author, two writers never overwrite each other, and the full history survives even though `state.json` keeps only a short log per thread. The folder is in the profile's Git checkpoint like the rest of its state.

## How the agent uses it

- **`ledger` tool** (main agent only): `create`, `status`, `ask`, `resolve`, `link`, `note`, `close`. Each call returns the thread as it now stands.
- **`spawn`** takes an optional `thread` per task. The run is attached to that thread, and from then on OptChat records its state changes there by itself: started or resumed (`running`), `paused`, `completed`, `failed`, `stopped`, `interrupted`. A thread id that doesn't exist fails the spawn before anything starts. Nested runs (a subagent's own subagents) are not recorded.
- **Status message**: the main agent's requests already end with an uncached `[OptChat status]` message on new input (the agents at work). The ledger block goes there too: every thread that is not done, a few lines each (status, running agents, links, open questions with recommendations). It is rebuilt on every request and never stored, so it costs no cache: the view and the turn keep their cache marks. A turn sees the ledger as it was when its input arrived, and its own `ledger` calls return the updated thread.
- **Prompt**: the system prompt tells the agent to create a thread for background work, pass its id to `spawn`, keep status, links and questions current, and end any message that follows background work with the open questions from the ledger, each with its recommendation, so the last message is complete on its own.
- **`/optchat ledger`** shows the ledger to the user: every open thread in full, with a count of done ones (`/optchat ledger all` lists those too).

## What attaches later

Not in this step, but the format is meant for them:

- **Quiet subagent reports.** Today every report starts a turn. With threads in place, a report on a thread could update the ledger and stay out of the chat unless it finishes the thread or raises a question; the user-facing message would be generated from the thread instead. The `run` events already carry what that needs.
- **Thread tags on memory messages.** Messages could carry the thread id they belong to (in the log entry, not the text), so the view or the browser can filter by thread and a thread can link to the messages that moved it.
- **A local web board.** A separate process reads `state.json` and watches `events.jsonl` (append-only, one event per line, so a tail is enough) and shows the threads by status: running, needs you, in review, done. Answering a question there either appends a `resolve` event (taking `ledger.sock` the way OptChat does: listen on that socket path while appending, and treat "address in use" with a live holder as busy) or, to also start a turn, sends the answer through Pi's RPC mode as a user message and lets the agent resolve the question itself. `by: "user"` marks what the user did on the board.
