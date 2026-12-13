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
| `questions` | `{ id, text, recommendation?, options?, asked, answered?, answer?, answeredBy? }`; ids `q1`, `q2`, … across the whole ledger. `answeredBy` is the `by` of the resolve event: `user` for `/optchat answer`, `agent` for the tool |
| `log` | Dated lines, one per change (the last 30 in the derived state) |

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
| `resolve` | `question`, `answer` (`by: "user"` when the user answered with `/optchat answer`) |
| `link` | `ref`, `label?` |
| `note` | `text` |
| `run` | `run` (id), `state` (a run state), `title?`, `pid?`, `machine?` |
| `close` | `note?` (sets status `done`) |

The event format is unchanged by `/optchat answer`: it writes an ordinary `resolve` with `by: "user"`. `answeredBy` exists only in the folded state, so older logs fold as before (their resolves read as the agent's).

Writers append under the lock (with fsync; a write cut short is truncated away) and rewrite `state.json` (atomically, via rename) in the same critical section, so `state.json` always matches the log at the moment it was written. Its `events` field is the number of non-empty lines it was folded from, skipped ones included; a reader that sees more non-empty lines in `events.jsonl` than that may fold the log itself. Lines that don't parse (a write cut off mid-line by a crash) or don't fit the model are skipped, never fatal. An event for a thread that doesn't exist is ignored.

Why a log: a second process (the web board below) can watch one file grow and see every change with its date and author, two writers never overwrite each other, and the full history survives even though `state.json` keeps only a short log per thread. The folder is in the profile's Git checkpoint like the rest of its state.

## How the agent uses it

- **`ledger` tool** (main agent only): `list` (open threads in short, done ones by name) and `show` (one thread in full, with its log) read it; `create`, `status`, `ask`, `resolve`, `link`, `note`, `close` change it and return the thread as it now stands.
- **`spawn`** takes an optional `thread` per task. The run is attached to that thread, and from then on OptChat records its state changes there by itself: started or resumed (`running`), `paused`, `completed`, `failed`, `stopped`, `interrupted`. A thread id that doesn't exist, or a done thread, fails the spawn before anything starts. Nested runs (a subagent's own subagents) are not recorded: their spawn has no `thread` field, and one passed anyway is dropped.
- **Dead sessions.** Run history is per branch while the ledger is per profile, so a session that was killed leaves its runs `running` or `paused` on their threads. Two things correct that. Each `run` event carries the PID of the process whose session runs it and that machine's id (`machineId()`, as branches record it), and readers (the status block, the tool, `/optchat ledger`) show a live-looking run whose process is gone as `interrupted (its session is gone)`. Only a run recorded on this machine is checked: on a profile shared across hosts or containers, another machine's PIDs mean nothing here, so its runs are taken at their word; an event from before `machine` existed counts as this machine's. `state.json` keeps the recorded state, so another reader should make the same check. And when the next session starts on the profile, the runs its recovery marks interrupted are recorded on their threads like any other change. Shutdown waits for the ledger's pending writes, so the stops and cut-offs of a normal close are recorded before Pi exits.
- **Status message**: the main agent's requests already end with an uncached `[OptChat status]` message on new input (the agents at work). The ledger block goes there too: the threads that are not done, those with open questions first (whatever their status), then `needs-user`, a few lines each (status, running agents, the last links, open questions with recommendations and up to four options). It is capped at about 4,000 characters; threads that don't fit are named by id, status and open-question count, with a pointer to `ledger list`. It is rebuilt on every request and never stored, so it costs no cache: the view and the turn keep their cache marks. It is only sent with new input, not after a tool result, so a turn reads the current ledger with `list` or `show`, and its own changes return the updated thread.
- **Prompt**: the system prompt tells the agent to create a thread for background work, pass its id to `spawn`, keep status, links and questions current, and end a message that follows background work with the questions still open on the threads it is about, each with its recommendation (and a count of the others rather than all of them), so the last message is complete on its own.
- **`/optchat ledger`** shows the ledger to the user: every open thread in full, with a count of done ones (`/optchat ledger all` lists those too). Each open question there and in the status block ends with the command that answers it, by question id: `/optchat answer q4`.

## How the user answers

`/optchat answer` lets the user answer an open question directly, rather than replying in chat and leaving the agent to work out which question it was.

- **No arguments.** In the TUI, one open question goes straight to the answer; several show a picker first (question and thread, how long it has waited, the options and the recommendation). A question with options offers them, plus "Another answer…" for free text. Without a TUI (RPC, print) it prints the open questions, each with the exact command to answer it.
- **`/optchat answer <question> <answer>`**, or **`/optchat answer <thread> [question] <answer>`**. Ids are read in any case. A thread's only open question takes the rest as the answer; a thread with several needs the question id (`/optchat answer t2 q3 no`), never a number, so `/optchat answer t2 2 weeks` is not read as question 2. When the question has options, typed text that matches an option's label (any case) records that option; otherwise a number in range records the option with that number. Labels win, so with options `3`, `5`, `10` the answer `3` is the option `3`. An option picked in the TUI is recorded as itself.
- Errors say what is wrong: no such thread or question, no open question on the thread (with the last answer and who gave it), a question already answered, a question id that belongs to another thread, no answer text. A done thread has no open questions in practice (closing requires them resolved); one that has one anyway, from another writer, can still be answered.

The answer is sent into the session as a user message: it starts a turn, or, mid-turn, is steered into the running one like typed input, so the agent takes it at its next step. It is journaled like typed input too, so a crash before the agent takes it still leaves it in memory, and Esc hands it back to the editor as it does typed input.

The ledger decides what an answer message means, not the session that sent it. Whenever a message ending with the "(Recorded in the ledger…)" line reaches the agent, from `/optchat answer` or not (a resend after Esc, one Pi kept queued through an abort, one that arrived late), OptChat reads its question back from the ledger (the header names the question and its thread, and the quoted lines must match the question's text) and:

- records it as the user's if the question is still open;
- passes it on unchanged if the ledger already holds that same answer;
- otherwise rewrites its last line before the agent (and memory) sees it: "(Not recorded: q4 had already been answered by …: …. That answer stands in the ledger; ask the user which one counts.)", or, when the ledger write fails, "(Not recorded: the ledger could not record it (…). Record it with ledger resolve q4.)". The user is told too.

So the agent is never told "Recorded" for an answer the ledger doesn't hold. Recovery does the same for answers still journaled when Pi quits or crashes (on quit, at the next start, at an import, or when another session merges the crashed branch): an open question is resolved, and a beaten answer goes into memory with the "Not recorded" line, with a warning. An answer the user took back with a dequeue before quitting is not recovered.

The command itself:

- Refuses up front, with nothing recorded, while `/undo` runs or an import is open (Pi would swallow the message). It never refuses for an answer already on its way: whichever reaches the agent first is recorded, and a different one after it is marked not recorded.
- Idle: waits until the agent takes it. A turn that hasn't begun within about 2 seconds (Pi stays idle through its preflight, but OptChat sees the turn begin in `before_agent_start`) is reported as not reached: the question is still open, and the user can run the command again. If it arrives after all, it is recorded then. In print and JSON mode the command also waits for the turn to end, since Pi exits when it returns.
- Mid-turn: says it was sent; the "recorded, the agent has it" notice comes when the agent takes it. One that hasn't arrived when the turn ends is reported as still queued (Pi holds it, as after an abort) or as having left the queue (Esc, a dequeue).
- If the thread's live agents run in another session (by PID and machine), the user is warned to pass the answer on there, since this session's agent can't message them.

```
[ledger answer] My answer to q4 on thread t3 "Live rebuild and swap":
> Delete Live-old-v5.caissaref?
Delete it
(Recorded in the ledger as resolved by /optchat answer; no ledger resolve needed. Act on it.)
```

The prompt tells the agent such a message is already resolved, and that an answer typed in plain chat still needs `ledger resolve` from it. A `resolve` from the tool on a question the user already answered this way is harmless: it changes nothing and says so. One the agent itself answered before still fails, as it did.

## What attaches later

Not in this step, but the format is meant for them:

- **Quiet subagent reports.** Today every report starts a turn. With threads in place, a report on a thread could update the ledger and stay out of the chat unless it finishes the thread or raises a question; the user-facing message would be generated from the thread instead. The `run` events already carry what that needs.
- **Thread tags on memory messages.** Messages could carry the thread id they belong to (in the log entry, not the text), so the view or the browser can filter by thread and a thread can link to the messages that moved it.
- **A local web board.** A separate process reads `state.json` and watches `events.jsonl` (append-only, one event per line, so a tail is enough) and shows the threads by status: running, needs you, in review, done. Answering a question there either appends a `resolve` event with `by: "user"` (taking `ledger.sock` the way OptChat does: listen on that socket path while appending, and treat "address in use" with a live holder as busy; a socket file nobody answers on is only taken for a dead holder's after a few tries, since a live one binds a moment before it listens) or, to also start a turn, sends the answer through Pi's RPC mode as a user message and lets the agent resolve the question itself. `by: "user"` marks what the user did on the board.
