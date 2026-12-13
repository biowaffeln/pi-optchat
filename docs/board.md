# The board

The board is a browser window onto a profile's [ledger](ledger.md): its threads in columns (Running, Needs you, In review, Done), each thread's questions, agents, links and log, updated live, and a way to answer a question or send a thread a message from the page. It does not start or own sessions and does not show the chat itself (no streaming, no tool output): Pi still runs in a terminal or in the background, and the board talks to whichever sessions are open on the profile.

## Starting and stopping

- **`/optchat board`** turns the board on for the current profile and prints its URL (and opens it when Pi has a UI). If the board is already up, from this session or another one, it prints the same URL and starts nothing: the command is safe to run twice.
- **`/optchat board stop`** turns it off. **`/optchat board port <n>`** sets its port for this profile (saved; it restarts there).
- The default port is **4590**, or `OPTCHAT_BOARD_PORT`. Two profiles can't share a port: the second one is told to pick another with `/optchat board port`.
- The choice is kept in `<profile>/board/board.json` (`enabled`, `port`, and the current start's `token`, mode 0600).

### Where the server runs

The server runs **inside a Pi session** on the profile, not as a process of its own. Every OptChat session on a profile whose board is on keeps an eye on the port (every few seconds): if nobody serves it, that session starts serving. So once turned on, the board is up whenever any session on the profile is open, with the same URL, and it moves to another session when the one serving it closes. With no session open, the board is down.

Why not a separate process that outlives sessions: Pi loads OptChat through its own module loader, which in the bundled Pi carries the Pi packages OptChat imports (`@earendil-works/pi-ai`, `typebox`) inside its bundle. A plain `node` child can't load OptChat's TypeScript or those packages, so a separate server would need its own build or a copy of Pi's loader setup, plus its own install and lifetime story (who kills it, which version runs after an update). Inside Pi it reuses the ledger code as it is, and dies with its session, so a stale server never outlives an update. What is lost: no board while no session is open. Since an answer only means something once a session can act on it, that costs little for now; when the board starts sessions itself (a later step), it needs to be its own process, and this is the part to revisit.

## What it reads

Per profile, all read-only except where noted:

| Source | For |
| --- | --- |
| `ledger/events.jsonl` | Threads, folded with the ledger's own `fold` (via `Ledger.state()`). The log is append-only and a reader skips a line that doesn't parse, so a read while a session writes never fails: a half-written last line is skipped and read on the next change. |
| `board/outbox.jsonl` | Answers and messages sent from the board and where they are (below). |
| `branches/*` | The live sessions: each branch's live lock answers with its PID, working directory and whether it is working. |
| PIDs in `run` events | A run recorded running by a process that is gone shows as interrupted, as in `/optchat ledger` (`seenRun`). |

Live updates: while a page is connected, the server rebuilds the state every half second (the ledger fold is cached while its log's size and date stay the same), asks the sessions every three seconds, and pushes the whole state over Server-Sent Events when it changed. The state is small (it is the ledger), so there are no diffs.

## How an answer gets to a session

The ledger has no session ids: threads belong to the profile. The board's job is to record the answer exactly once, the way `/optchat answer` does, and get the same `[ledger answer]` message into one live session exactly once. It does that through a per-profile outbox, `board/outbox.jsonl`, written under the lock `board.sock` (append with fsync, like the ledger's log). Its lines:

| `type` | Fields | Written by |
| --- | --- | --- |
| `answer` | `id`, `request`, `thread`, `question`, `answer`, `to?`, `toPid?` | the server, before anything else |
| `message` | `id`, `request`, `thread`, `text`, `to?`, `toPid?` | the server |
| `recorded` | `id` | the server, after the ledger has it |
| `void` | `id`, `reason` | whoever finds the ledger refused it (question answered by then) |
| `claim` | `id`, `branch`, `pid`, `found?` | the session that delivers it |

1. **Intent.** The server appends `answer` (or `message`) with the browser's request id, and `to`: the session that should get it. That is the live session whose process recorded the thread's latest run; else a live session in the thread's `cwd`; else the oldest live session; else none.
2. **Record.** Still under the outbox lock, it writes the answer into the ledger through `Ledger.apply({ type: 'resolve', … }, 'user')`, the same call `/optchat answer` makes, then appends `recorded`. If the ledger refuses (someone answered first), it appends `void` and the browser gets a 409 with who answered and what. A message is recorded as a ledger `note` by `user` (`board message: …`) so it shows in the thread's log.
3. **Deliver.** Every OptChat session on the profile reads the outbox every half second (a small file; nothing to do most of the time). A session takes a recorded, unclaimed item when it is the one named in `to`, or `to` is gone (its PID is dead), or nobody took it within 15 seconds (`to` might run an older OptChat without the outbox). It re-reads the outbox under the lock, appends `claim` with its branch and PID, and only then sends the message with `pi.sendUserMessage(…, { deliverAs: 'steer' })`, exactly as `/optchat answer` does: it starts a turn when idle and is steered into the running turn when busy. A session never claims while it is closing, mid-import or mid-undo, since its input hook would drop the message then.

The cases:

- **No session open.** The answer is recorded (the ledger has it) and waits in the outbox; the next session that opens on the profile delivers it on its first check. With the server inside a session this happens when the serving session closes between record and delivery.
- **Two sessions.** One claim under the lock: the second to look finds the first one's claim and skips. `to` makes the right one go first; the 15-second fallback stops an answer from waiting on a session that can't take it.
- **The same answer twice.** The browser sends a request id with each answer. A repeated id gets the first request's result, recorded once. A second answer to the same question (another tab, or `/optchat answer` meanwhile) is refused by the ledger, so it is voided and never delivered.
- **The server crashes between intent and record.** The intent has neither `recorded` nor `void`. The next server start, a retry with the same request id, or any session that finds it older than 15 seconds finishes it under the lock: if the question is still open it is resolved now; if the ledger already has an answer by `user` with the same text given after the intent, that was this one (the crash came after the ledger write) and it is marked `recorded`; anything else is voided.
- **The session crashes between claim and delivery.** A claim whose PID is gone doesn't count. The next session to look takes it over, but first checks its memory: if a user message with exactly that text is already there (a session that logged it and then died is merged into the trunk when the next one opens), it only claims (`found: true`) and doesn't send it again. Otherwise it sends it.

So an answer is in the ledger once, and in the chat once, as long as some OptChat session eventually opens on the profile. Gaps shared with `/optchat answer` and typed input: a steered message reaches a busy turn at its next step, and a turn that makes no more tool calls gets it as a turn of its own right after; one the user takes back with Esc goes back to the editor, and the outbox counts it as delivered. The outbox is never trimmed for now; it grows by a few lines per answer.

## HTTP API

All under `http://127.0.0.1:<port>`. Every `/api/*` request needs the start's token: header `X-Board-Token`, or `?token=` for the event stream (EventSource can't set headers). Bodies are JSON.

| Method, path | |
| --- | --- |
| `GET /` | The page, with the token in a `<meta>` tag. `GET /board/*` serves its scripts and stylesheet. |
| `GET /api/hello` | `{ profile, port, pid }`: how a second start finds the first. Needs no token (it says nothing private). |
| `GET /api/state` | The whole state: `{ profile, now, sessions, threads }`. A thread: `id`, `title`, `status`, `column` (`running`, `needs-you`, `in-review`, `done`; a thread with an open question is in `needs-you` whatever its status, `parked` goes with `done`), `cwd`, `created`, `updated`, `questions` (`id`, `text`, `options`, `recommendation`, `asked`, `waiting` as "14h", `answered`, `answer`, `answeredBy`), `runs` (`id`, `title`, `state`, `started`, `ended`, `gone`), `links`, `log`, `outbox` (this thread's board answers and messages with `state`: `recording`, `waiting`, `delivered`, `void`, and `to`/`by`). |
| `GET /api/events?token=` | Server-Sent Events: `state` with the same JSON, now and on every change. |
| `POST /api/answer` | `{ request, question, answer }`. `200 { id, thread, to }`; `409` already answered; `404` no such question; `400` bad input. An option's number or label becomes the option, as in `/optchat answer`. |
| `POST /api/message` | `{ request, thread, text }`: a plain message to the thread's session, `[board message] On thread t3 "title": …`, recorded as a note on the thread. |

## Security

Any web page the user opens can send requests to `127.0.0.1`, so:

- The server listens on `127.0.0.1` only.
- Every request's `Host` must be `127.0.0.1:<port>` or `localhost:<port>`; anything else is refused. That stops DNS rebinding (a hostile name pointed at 127.0.0.1 is same-origin for its page, but sends its own name as the Host).
- `POST` requests need an `Origin` of `http://127.0.0.1:<port>` or `http://localhost:<port>` when they carry one (browsers always do), `Content-Type: application/json` (no form posts), and the token.
- The token is random per start and reaches the page only inside `GET /`, which another origin can't read. It is also written to `board.json` (0600) for local tools; any process that can read that can read the ledger anyway.
- No CORS headers are sent, so other origins can't read any response.

## The page

`src/board/page.html` is plain markup; `src/board/client.js` holds the data side (fetch, the event stream, answer and message calls, with request ids and retries) behind a small store; `src/board/render.js` turns the state into DOM; `src/board/skin.css` is the only styling. A new look replaces `skin.css` and, if it needs other markup, `render.js`, without touching the data side or the server. The current page is deliberately plain: it proves the loop, not the design.
