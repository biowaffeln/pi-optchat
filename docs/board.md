# The board

The board is a browser window onto a profile's [ledger](ledger.md): its threads in columns (Running, Needs you, In review, Done), each thread's questions, agents, links and log, updated live, and a way to answer a question or send a thread a message from the page. It does not start or own sessions and does not show the chat itself (no streaming, no tool output): Pi still runs in a terminal or in the background, and the board talks to whichever sessions are open on the profile.

## Starting and stopping

- **`/optchat board`** turns the board on for the current profile and prints its URL (and opens it when Pi has a UI). If the board is already up, from this session or another one, it prints the same URL and starts nothing: the command is safe to run twice.
- **`/optchat board stop`** turns it off. **`/optchat board port <n>`** sets its port for this profile (saved; it restarts there).
- The default port is **4590**, or `OPTCHAT_BOARD_PORT`. `/optchat board` turns the board on only if that port is free or already serves this profile's board; a port taken by another program or another profile's board is reported and the board stays off (pick another with `/optchat board port`). If the port is taken later, while the board is on, each session says so once instead of waiting silently to grab it.
- Only interactive (TUI) and RPC sessions serve the board or deliver answers. A one-shot print or JSON run does neither: it would take an answer meant for a session that stays and run it beside its own prompt, then exit.
- The choice is kept in `<profile>/board/board.json` (`enabled`, `port`, and the current start's `token`, mode 0600). The profile's Git checkpoint leaves this file out (`.git/info/exclude`), so the token never lands in its history.

### Where the server runs

The server runs **inside a Pi session** on the profile, not as a process of its own. Every interactive or RPC OptChat session on a profile whose board is on keeps an eye on the port (every few seconds): if nobody serves it, that session starts serving. So once turned on, the board is up whenever any session on the profile is open, with the same URL, and it moves to another session when the one serving it closes. With no session open, the board is down.

Why not a separate process that outlives sessions: Pi loads OptChat through its own module loader, which in the bundled Pi carries the Pi packages OptChat imports (`@earendil-works/pi-ai`, `typebox`) inside its bundle. A plain `node` child can't load OptChat's TypeScript or those packages, so a separate server would need its own build or a copy of Pi's loader setup, plus its own install and lifetime story (who kills it, which version runs after an update). Inside Pi it reuses the ledger code as it is, and dies with its session, so a stale server never outlives an update. What is lost: no board while no session is open. Since an answer only means something once a session can act on it, that costs little for now; when the board starts sessions itself (a later step), it needs to be its own process, and this is the part to revisit.

## What it reads

Per profile, all read-only except where noted:

| Source | For |
| --- | --- |
| `ledger/events.jsonl` | Threads, folded with the ledger's own `fold` (via `Ledger.state()`). The log is append-only and a reader skips a line that doesn't parse, so a read while a session writes never fails: a half-written last line is skipped and read on the next change. |
| `board/outbox.jsonl` | Answers and messages sent from the board and where they are (below). |
| `branches/*` | The live sessions: each branch's live lock answers with its PID, working directory and whether it is working. |
| PIDs in `run` events | A run recorded running by a process that is gone shows as interrupted, as in `/optchat ledger` (`seenRun`). |

Live updates: while a page is connected, the server rebuilds the state every half second (the server keeps one `Ledger`, whose fold is cached while its log's size and date stay the same), asks the sessions every three seconds, and pushes the whole state over Server-Sent Events when it changed. The state is small (it is the ledger), so there are no diffs.

## How an answer gets to a session

The ledger has no session ids: threads belong to the profile. The board's job is to record the answer exactly once and get one `[board answer]` message into one live session exactly once. It does that through a per-profile outbox, `board/outbox.jsonl`, written under the lock `board.sock` (append with fsync, like the ledger's log). Its lines:

| `type` | Fields | Written by |
| --- | --- | --- |
| `answer` | `id`, `request`, `thread`, `question`, `answer`, `to?`, `toPid?` | the server, before anything else |
| `message` | `id`, `request`, `thread`, `text`, `to?`, `toPid?` | the server |
| `recorded` | `id`, `message` (the exact text a session gets) | the server, after the ledger has it |
| `void` | `id`, `reason` | whoever finds the ledger refused it (question answered by then), or the server when its ledger write failed |
| `claim` | `id`, `branch`, `pid`, `machine` | the session about to deliver it |
| `delivered` | `id`, `branch`, `pid` | that session, once the message is in its chat; final |
| `release` | `id`, `branch`, `pid`, `reason` (`closed`, `dropped`, `failed`) | that session, when it gives the claim up before the message reached its chat |
| `undeliverable` | `id`, `reason` | the session that lost its third try |
| `retry` | `id` | a session as it starts, or the server on `POST /api/retry`: an undeliverable item gets three more tries |

1. **Intent.** The server appends `answer` (or `message`) with the browser's request id, and `to`: the session that should get it. That is the live session whose process recorded the thread's latest run; else a live session in the thread's `cwd`; else the oldest live session; else none.
2. **Record.** Still under the outbox lock, it writes the answer into the ledger through `Ledger.apply({ type: 'resolve', … }, 'user')`, the same call the agent's `ledger resolve` makes, but by `user`, then appends `recorded` with the exact text to deliver. If the ledger refuses (someone answered first), it appends `void` and the browser gets a 409 with who answered and what. If the ledger write fails (a full disk, a lock timeout), it checks whether the event landed anyway and marks it `recorded` if so. If the ledger has it but the outbox can't say so, the intent is left for repair (which marks it recorded, and a session delivers it), never voided. Only when the ledger has no such event does it append `void`, and the browser gets a 500 saying nothing was recorded, with the question still open. A message is recorded as a ledger `note` by `user` (`board message: …`) so it shows in the thread's log.
3. **Deliver.** Every OptChat session on the profile reads the outbox every half second (a small file; nothing to do most of the time). A session takes a recorded, unclaimed item when it is the one named in `to`, or `to` is gone (its PID is dead), or nobody took it within 15 seconds (`to` might run an older OptChat without the outbox). That fallback does not apply while `to` is alive and holds a claim on another item: it is busy delivering, and takes this one next. Under the lock it re-reads the outbox and appends `claim` with its branch and PID for one item; outside the lock it sends the message with `pi.sendUserMessage(…, { deliverAs: 'steer' })` and waits until the message shows up in its chat (Pi's `message_end` for a user message with exactly that text), then appends `delivered`. Only then does it take the next item, so two items never race into Pi at once. The outbox's lines are the only delivery state: the message itself is plain text and nothing parses it on its way in. If the session closes first, it appends `release` (`closed`) and the next session sends the item. If sending throws, `release` (`failed`); if Pi sits idle for 10 seconds without the message arriving (a failed prompt, another extension taking the input; time spent in OptChat's own end-of-run checkpoint, while Pi holds new prompts, does not count), `release` (`dropped`). Either is a lost try: this session tries again after a backoff (5 s, doubling), and after three lost tries the item is marked `undeliverable` and the user is warned; the answer stays recorded in the ledger. An undeliverable item gets three more tries when a session starts on the profile, or from the board's "Try again" (`POST /api/retry`). A copy that lands after its try was counted lost is still logged `delivered`, which stops the retries. A second copy of a message this session already got (Pi kept a steer after an abort and sent it again) is dropped from the turn, as a duplicate subagent report is. Deduplication is by item (one per request id), never by message text: the same words sent twice are two messages. The message: it starts a turn when idle and is steered into the running turn when busy. A session never claims while it is closing, mid-import or mid-undo, since its input hook would drop the message then.

The cases:

- **No session open.** The answer is recorded (the ledger has it) and waits in the outbox; the next session that opens on the profile delivers it on its first check. With the server inside a session this happens when the serving session closes between record and delivery.
- **Two sessions.** One claim under the lock: the second to look finds the first one's claim or delivery and skips. A logged delivery stays final when its session exits or crashes later; no other session sends it again. `to` makes the right one go first; the 15-second fallback stops an answer from waiting on a session that can't take it.
- **The same answer twice.** The browser sends a request id with each answer. A repeated id gets the first request's result, recorded once. A second answer to the same question (another tab, or the agent resolving it meanwhile) is refused by the ledger, so it is voided and never delivered.
- **The server crashes between intent and record.** The intent has neither `recorded` nor `void`. The next server start, a retry with the same request id, or any session that finds it older than 15 seconds finishes it under the lock: if the question is still open it is resolved now; if the ledger already has an answer by `user` with the same text given after the intent, that was this one (the crash came after the ledger write) and it is marked `recorded`; anything else is voided.
- **The session quits before the message reached its chat** (a steered message still in Pi's queue when the user quits). The session releases its claim on the way out, after its memory is flushed, and the next session sends it.
- **The session crashes between claim and delivery.** A claim without `delivered` whose PID is gone (on this computer) is taken over and sent by the next session. A claim from another computer stands, since its PID can't be checked here.
- **The server crashes between intent and record, and the user answers again meanwhile.** Repair does not take the second answer's resolve for the first intent's: an intent for a question another item already recorded is voided.

So an answer is in the ledger once, and in the chat once, as long as some OptChat session eventually opens on the profile. A steered message reaches a busy turn at its next step, and a turn that makes no more tool calls gets it as a turn of its own right after. What is still lost: nothing on a plain quit. A hard kill (SIGKILL, power loss) after the message reached the chat but before memory was flushed can lose it from memory, and one between the message reaching the chat and `delivered` being logged sends it again from the next session (a duplicate, not a loss). A try counted lost whose copy was then taken over by another session can also arrive in both. In both cases the answer itself is in the ledger. Sessions only stat the outbox each tick and read it when it changed; past 400 finished (delivered, voided or undeliverable) items the server rewrites it keeping the newest 200 and everything still on its way.

**The answer is recorded when the user answers, not when the agent reads it.** The session that will take it may not be open yet, and the outbox then guarantees delivery; if a delivery fails the answer stays recorded and the outbox tries again, so the ledger never shows a question open for an answer the board reported as recorded, or the reverse. If the delivered message is later dropped or taken back in Pi (Esc, `/undo`, a turn that fails), the ledger still says resolved; that is accepted, and the user can say so in chat.

The page sends question ids and the option's label, never positions, and the server matches it with `answerChoice` (an option's label first, then its number).

The message a session gets is one plain user message, fixed when the answer is recorded:

```
[board answer] My answer to q4 on thread t3 "Live rebuild and swap":
> Delete Live-old-v5.caissaref?
Delete it
(Sent from the OptChat board and already recorded in the ledger as resolved; no ledger resolve needed. Act on it.)
```

The prompt tells the agent such a message is resolved already, and that an answer typed in plain chat still needs `ledger resolve` from it.

## HTTP API

All under `http://127.0.0.1:<port>`. Every `/api/*` request needs the start's token: header `X-Board-Token`, or `?token=` for the event stream only (EventSource can't set headers; writes refuse a token in the URL). Bodies are JSON.

| Method, path | |
| --- | --- |
| `GET /` | The page, with the token in a `<meta>` tag. `GET /board/*` serves its scripts and stylesheets. `GET /memory` serves the memory browser snapshot (below). `GET /` also sets the token as a cookie (`optchat_board_<port>`, HttpOnly, SameSite=Strict) for `/memory`. |
| `GET /api/hello` | `{ profile, port, pid }`: how a second start finds the first. Needs no token (it says nothing private). |
| `GET /api/state` | The whole state: `{ profile, now, sessions, threads }`. A thread: `id`, `title`, `status`, `column` (`running`, `needs-you`, `in-review`, `done`; a thread with an open question is in `needs-you` whatever its status, `parked` goes with `done`), `cwd`, `created`, `updated`, `questions` (`id`, `text`, `options`, `recommendation`, `asked`, `waiting` as "14h", `answered`, `answer`, `answeredBy`), `runs` (`id`, `title`, `state`, `started`, `ended`, `gone`), `links`, `log` (`at`, `text`, `type`, `by`, and `status` for create, status and close lines), `outbox` (this thread's board answers and messages with `state`: `recording`, `waiting`, `delivering`, `delivered`, `undeliverable`, `void`, and `to`/`by`). |
| `GET /api/events?token=` | Server-Sent Events: `state` with the same JSON, now and on every change. |
| `POST /api/answer` | `{ request, question, answer }`. `200 { id, thread, to }`; `409` already answered, or a request id reused with a different body (the same body is a retry and gets the first result); `404` no such question; `400` bad input. An option's label (any case) becomes the option, else its number does: with options `3`, `5`, `10`, the answer `3` is the option `3`. |
| `POST /api/retry` | `{ request, id }`: gives an undeliverable item three more tries. `200`, or `404` when there is no such item or it isn't stuck. |
| `POST /api/message` | `{ request, thread, text }`: a plain message to the thread's session, `[board message] On thread t3 "title": …`, recorded as a note on the thread. |

## Security

Any web page the user opens can send requests to `127.0.0.1`, so:

- The server listens on `127.0.0.1` only.
- Every request's `Host` must be `127.0.0.1:<port>` or `localhost:<port>`; anything else is refused. That stops DNS rebinding (a hostile name pointed at 127.0.0.1 is same-origin for its page, but sends its own name as the Host).
- `POST` requests need an `Origin` of `http://127.0.0.1:<port>` or `http://localhost:<port>` when they carry one (browsers always do), `Content-Type: application/json` (no form posts), and the token.
- The token is random per start, compared in constant time, and reaches the page only inside `GET /`, which another origin can't read. It is also written to `board.json` (0600).
- **What the token does not do.** It stops web pages, not local processes: any program running as the user (or any local user who can reach 127.0.0.1, since `GET /` is open to every local client) can fetch the page, read the token and answer questions. That is no more than such a program can do already by writing the ledger and outbox files directly. Keeping other local users out would need a token handed over another way (a file only the user can read, opened as part of the URL), which this step doesn't do.
- No CORS headers are sent, so other origins can't read any response.

## The page

`src/board/page.html` is the markup shell; `src/board/client.js` holds the data side (fetch, the event stream, answer and message calls, with request ids and retries) behind a small store; `src/board/render.js` turns the state into DOM; `src/board/skin.css` is the board's styling. `src/board/shell.css` (spacing tokens, radii, type, the neutral palette and accent, the top bar) and `src/board/theme.js` (light, dark, or follow the system) are shared with the memory browser, which inlines both, so the two pages are one look. A new look replaces `skin.css`, `render.js` and, where both pages change, `shell.css`, without touching the data side or the server.

What the page keeps itself, never sent to the server: the open thread and full-width mode (URL hash), the pane width, the theme choice, and when you last looked at each thread (`localStorage`, per profile). The last one places the "Since you last looked" line in a thread's activity; it moves when you leave the thread or the tab.

Keys: `f` opens the thread full width and `Esc` goes back (or closes the pane); `n` jumps to the next thread that needs you; `1`–`9` pick an option of the first open question; `⌘↵` (Ctrl+Enter) answers the question you are typing in, or the first one with its picked option, and sends the message in the composer.

`GET /memory` serves the memory browser snapshot `/optchat browse` last wrote to the profile (`memory.html`), so the board's Memory tab has somewhere to go. It is as stale as that snapshot and needs the token like the API: the `X-Board-Token` header or the cookie `GET /` set (a plain link can't send a header; SameSite=Strict keeps another site's link from carrying the cookie). The snapshot itself carries no token, and is served with a CSP that allows only its own inline script and style (by hash) and no requests. Opened as a file, the snapshot's Board tab points at the board's address if the board was on when it was written.
