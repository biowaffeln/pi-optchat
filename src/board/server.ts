import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { record } from '../cache.ts';
import { listBranches, liveStatus } from '../branch.ts';
import { Ledger, type Thread } from '../ledger.ts';
import { atomicWrite } from '../store.ts';
import { machineId } from '../machine.ts';
import { BoardError, Mailbox, readOutbox, repair, retryItem, submit, type MailboxOptions, type Request, type Target } from './outbox.ts';
import { boardView, type Session } from './view.ts';

// The board's HTTP server (docs/board.md). It runs inside a Pi session on the profile; every session on a profile whose board
// is on starts serving when nobody does, so the board stays up while any session is open.

export const DEFAULT_PORT = 4590;
const HOST = '127.0.0.1';
const BODY_BYTES = 64 * 1024;
const ASSETS: Record<string, string> = { 'client.js': 'text/javascript', 'render.js': 'text/javascript', 'theme.js': 'text/javascript', 'shell.css': 'text/css', 'skin.css': 'text/css' };

export interface BoardConfig { enabled: boolean; port?: number; token?: string; pid?: number }
export const boardConfigFile = (profile: string) => join(profile, 'board', 'board.json');
export function readBoardConfig(profile: string): BoardConfig {
  try {
    const value: unknown = JSON.parse(readFileSync(boardConfigFile(profile), 'utf8'));
    if (record(value) && typeof value.enabled === 'boolean') return {
      enabled: value.enabled, ...Number.isInteger(value.port) && { port: value.port as number },
      ...typeof value.token === 'string' && { token: value.token }, ...Number.isInteger(value.pid) && { pid: value.pid as number },
    };
  } catch { /* none yet, or unreadable: off */ }
  return { enabled: false };
}
const saveBoardConfig = (profile: string, config: BoardConfig) => atomicWrite(boardConfigFile(profile), JSON.stringify(config, null, 2) + '\n');
/** The port a profile's board uses: its saved one, else OPTCHAT_BOARD_PORT, else 4590. */
export function boardPort(profile: string) {
  const saved = readBoardConfig(profile).port, env = Number(process.env.OPTCHAT_BOARD_PORT);
  return saved ?? (Number.isInteger(env) && env > 0 && env < 65536 ? env : DEFAULT_PORT);
}
const identity = (profile: string) => { try { return realpathSync.native(profile); } catch { return profile; } };

/** Who answers on a port: a board (for which profile), something else, or nobody. */
export function probe(port: number, timeout = 1000) {
  return new Promise<{ kind: 'free' } | { kind: 'board'; profile: string; pid: number } | { kind: 'other' }>(done => {
    const req = httpRequest({ host: HOST, port, path: '/api/hello', headers: { host: `${HOST}:${port}` }, timeout, agent: false }, res => {
      let body = ''; res.setEncoding('utf8');
      res.on('data', chunk => { if (body.length < 4096) body += chunk; });
      res.on('end', () => {
        try { const v: unknown = JSON.parse(body); if (record(v) && v.board === 'optchat' && typeof v.profile === 'string') return done({ kind: 'board', profile: v.profile, pid: Number(v.pid) }); } catch { /* not a board */ }
        done({ kind: 'other' });
      });
    });
    req.on('timeout', () => { req.destroy(); done({ kind: 'other' }); });
    req.on('error', error => done('code' in error && error.code === 'ECONNREFUSED' ? { kind: 'free' } : { kind: 'other' }));
    req.end();
  });
}

/** The open sessions on a profile, from their branches' live locks, oldest first. A session that is closing is left out. */
export async function liveSessions(profile: string): Promise<Session[]> {
  const branches = listBranches(profile).filter(b => !b.closed);
  const statuses = await Promise.all(branches.map(b => liveStatus(profile, b.id).catch(() => undefined)));
  return branches.flatMap((b, i) => {
    const s = statuses[i];
    if (!s || s.closing === true) return [];
    return [{ id: b.id, pid: typeof s.pid === 'number' ? s.pid : b.pid, cwd: typeof s.cwd === 'string' ? s.cwd : b.cwd, created: b.created, working: s.working === true }];
  });
}
/** Which session should get what the board sends to a thread: the one whose process ran its latest run, else one working in
 * its folder, else the oldest; none when no session is open. */
export function target(thread: Thread | undefined, sessions: Session[]): Target {
  if (!sessions.length) return {};
  const pick = (s: Session) => ({ to: s.id, ...s.pid && { toPid: s.pid } });
  // A PID recorded on another computer names no session here.
  const latest = thread && [...thread.runs].reverse().find(r => r.pid !== undefined && (r.machine === undefined || r.machine === machineId()));
  const owner = latest && sessions.find(s => s.pid === latest.pid);
  if (owner) return pick(owner);
  const here = thread?.cwd && sessions.find(s => s.cwd === thread.cwd);
  return pick(here || sessions[0]);
}

const json = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
};
const readBody = (req: IncomingMessage) => new Promise<string>((done, fail) => {
  let body = '', size = 0;
  req.setEncoding('utf8');
  req.on('data', (chunk: string) => { size += Buffer.byteLength(chunk); if (size > BODY_BYTES) { fail(new BoardError(413, 'Too large.')); req.destroy(); } else body += chunk; });
  req.on('end', () => done(body)); req.on('error', fail);
});

export interface ServerOptions { port: number; sessions?: () => Promise<Session[]>; poll?: number; sessionPoll?: number }

/** One start of a profile's board. `start` rejects with EADDRINUSE when the port is taken. */
export class BoardServer {
  readonly token = randomBytes(24).toString('base64url');
  private server?: Server;
  private readonly clients = new Set<ServerResponse>();
  private timer?: NodeJS.Timeout;
  private last = '';
  private sessions: Session[] = [];
  private sessionsAt = 0;
  private refreshing?: Promise<void>;
  /** One Ledger for every view, so its fold is cached while the log stays the same. */
  private readonly ledger: Ledger;
  constructor(readonly profile: string, readonly options: ServerOptions) { this.ledger = new Ledger(profile); }
  get port() { return this.options.port; }
  /** The address the server listens on, once started. */
  get address() { const a = this.server?.address(); return a && typeof a === 'object' ? a.address : undefined; }
  private get cookie() { return `optchat_board_${this.port}`; }
  get url() { return `http://${HOST}:${this.port}/`; }
  private origins() { return [`http://${HOST}:${this.port}`, `http://localhost:${this.port}`]; }
  async start() {
    const server = createServer((req, res) => { void this.handle(req, res).catch(error => this.fail(res, error)); });
    await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(this.port, HOST, () => { server.off('error', fail); done(); }); });
    this.server = server;
    // Answers a crash left half written are finished before anyone sees the board.
    await repair(this.profile).catch(() => {});
    this.timer = setInterval(() => { void this.push(); }, this.options.poll ?? 500); this.timer.unref();
    return this;
  }
  async close() {
    clearInterval(this.timer);
    for (const c of this.clients) c.end();
    this.clients.clear();
    const server = this.server; this.server = undefined;
    if (server) await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
  }
  private fail(res: ServerResponse, error: unknown) {
    if (res.headersSent) { res.end(); return; }
    if (error instanceof BoardError) json(res, error.status, { error: error.message });
    else json(res, 500, { error: error instanceof Error ? error.message : String(error) });
  }
  private async live() {
    if (Date.now() - this.sessionsAt > (this.options.sessionPoll ?? 3000)) {
      this.refreshing ??= (this.options.sessions ?? (() => liveSessions(this.profile)))()
        .then(s => { this.sessions = s; this.sessionsAt = Date.now(); }).catch(() => {}).finally(() => { this.refreshing = undefined; });
      await this.refreshing;
    }
    return this.sessions;
  }
  async view() {
    const sessions = await this.live();
    return boardView(basename(this.profile), this.ledger.state(), readOutbox(this.profile), sessions);
  }
  private async push() {
    if (!this.clients.size) return;
    const view = await this.view(), { now: _now, ...rest } = view, key = JSON.stringify(rest);
    if (key === this.last) return;
    this.last = key;
    const data = `event: state\ndata: ${JSON.stringify(view)}\n\n`;
    for (const c of this.clients) c.write(data);
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', `http://${HOST}:${this.port}`);
    // DNS rebinding: a hostile name resolved to 127.0.0.1 sends its own name as the Host.
    const host = req.headers.host ?? '';
    if (host !== `${HOST}:${this.port}` && host !== `localhost:${this.port}`) throw new BoardError(403, 'Wrong host.');
    const origin = req.headers.origin;
    if (req.method === 'POST' && origin !== undefined && !this.origins().includes(origin)) throw new BoardError(403, 'Cross-origin request refused.');
    if (url.pathname === '/api/hello') return json(res, 200, { board: 'optchat', profile: identity(this.profile), port: this.port, pid: process.pid });
    if (url.pathname === '/' && req.method === 'GET') return this.page(res);
    if (url.pathname === '/memory' && req.method === 'GET') {
      // A plain navigation can't send the token header, so the page's cookie stands in for it here (SameSite=Strict: another
      // site's link to /memory arrives without it).
      const header = req.headers['x-board-token'], cookie = new RegExp(`(?:^|;\\s*)${this.cookie}=([^;]+)`).exec(req.headers.cookie ?? '')?.[1];
      if (!this.tokenOk(typeof header === 'string' ? header : cookie ?? null)) throw new BoardError(403, 'Bad or missing token. Open the board first.');
      return this.memory(res);
    }
    const asset = /^\/board\/([a-z]+\.(?:js|css))$/.exec(url.pathname)?.[1];
    if (asset && ASSETS[asset] && req.method === 'GET') {
      res.writeHead(200, { 'content-type': `${ASSETS[asset]}; charset=utf-8`, 'cache-control': 'no-store' });
      return res.end(readFileSync(fileURLToPath(new URL(`./${asset}`, import.meta.url))));
    }
    if (!url.pathname.startsWith('/api/')) throw new BoardError(404, 'Not found.');
    // The query string carries the token only for the event stream (EventSource can't set headers); never for a write.
    const header = req.headers['x-board-token'], token = typeof header === 'string' ? header : url.pathname === '/api/events' ? url.searchParams.get('token') : null;
    if (!this.tokenOk(token)) throw new BoardError(403, 'Bad or missing token. Reload the page.');
    if (url.pathname === '/api/state' && req.method === 'GET') return json(res, 200, await this.view());
    if (url.pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`event: state\ndata: ${JSON.stringify(await this.view())}\n\n`);
      this.clients.add(res);
      const beat = setInterval(() => res.write(': beat\n\n'), 15_000); beat.unref();
      req.on('close', () => { clearInterval(beat); this.clients.delete(res); });
      return;
    }
    if (req.method !== 'POST') throw new BoardError(404, 'Not found.');
    if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new BoardError(415, 'Send JSON.');
    let body: unknown; try { body = JSON.parse(await readBody(req)); } catch (error) { if (error instanceof BoardError) throw error; throw new BoardError(400, 'Bad JSON.'); }
    if (!record(body)) throw new BoardError(400, 'Bad JSON.');
    const s = (key: string) => { const v = body[key]; if (typeof v !== 'string') throw new BoardError(400, `${key} is required.`); return v; };
    if (url.pathname === '/api/retry') {
      if (!await retryItem(this.profile, s('id'))) throw new BoardError(404, 'Nothing to try again: no such item, or it is not stuck.');
      void this.push();
      return json(res, 200, { id: body.id });
    }
    let request: Request;
    if (url.pathname === '/api/answer') request = { kind: 'answer', request: s('request'), question: s('question'), answer: s('answer') };
    else if (url.pathname === '/api/message') request = { kind: 'message', request: s('request'), thread: s('thread'), text: s('text') };
    else throw new BoardError(404, 'Not found.');
    const state = new Ledger(this.profile).state();
    const thread = request.kind === 'answer' ? state.threads.find(t => t.questions.some(q => q.id === request.question)) : state.threads.find(t => t.id === request.thread);
    this.sessionsAt = 0;
    const item = await submit(this.profile, request, target(thread, await this.live()));
    void this.push();
    return json(res, 200, { id: item.id, thread: item.thread, ...item.to && { to: item.to } });
  }
  private tokenOk(token: string | null) {
    if (token === null) return false;
    const given = Buffer.from(token), wanted = Buffer.from(this.token);
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  }
  private page(res: ServerResponse) {
    const html = readFileSync(fileURLToPath(new URL('./page.html', import.meta.url)), 'utf8')
      .replaceAll('{{token}}', this.token).replaceAll('{{profile}}', basename(this.profile).replace(/[<>&"]/g, ''));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
      'set-cookie': `${this.cookie}=${this.token}; Path=/; HttpOnly; SameSite=Strict`,
      'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'" });
    res.end(html);
  }
  /** The memory browser snapshot `/optchat browse` last wrote (src/browser.ts), so the board's Memory tab has somewhere to go.
   * Read-only, and as stale as that snapshot; it carries no token and makes no requests. */
  private memory(res: ServerResponse) {
    let html: string;
    try { html = readFileSync(join(this.profile, 'memory.html'), 'utf8'); }
    catch { throw new BoardError(404, 'No memory snapshot yet. Run /optchat browse in a session on this profile, then reload.'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
      'content-security-policy': inlineCsp(html) });
    // The one live thing on the page: how many threads need the user, as the board counts them, filled in now. Markup only,
    // so the CSP's script and style hashes stay valid.
    const needs = boardView('', this.ledger.state(), [], []).threads.filter(t => t.column === 'needs-you').length;
    res.end(html.replace('<!--needs-->', () => needs ? `<a class="needpill" href="/"><span><b class="num">${needs}</b> need you</span></a>` : ''));
  }
}

/** The CSP for a page whose scripts and styles are inline: exactly those blocks may run (by hash), nothing else may load or
 * connect. A `<script type="application/json">` holds data, not code, so it needs no hash. */
export function inlineCsp(html: string) {
  const hash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => hash(m[1]));
  const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(m => hash(m[1]));
  return `default-src 'none'; script-src ${scripts.join(' ') || "'none'"}; style-src ${styles.join(' ') || "'none'"}; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

export interface BoardSessionOptions extends Omit<MailboxOptions, 'interval'> {
  /** How often the session checks whether it should serve the board. */
  keep?: number;
}

/** What each OptChat session on a profile runs: the mailbox that delivers board answers into it, and the keeper that serves
 * the board while it is on and nobody else does. */
export class BoardSession {
  readonly mailbox: Mailbox;
  private server?: BoardServer;
  private timer?: NodeJS.Timeout;
  private keeping?: Promise<unknown>;
  private closed = false;
  private warned?: number;
  constructor(readonly profile: string, private readonly options: BoardSessionOptions) {
    this.mailbox = new Mailbox(profile, options);
  }
  start() {
    this.mailbox.start();
    this.timer = setInterval(() => { void this.keep(); }, this.options.keep ?? 3000); this.timer.unref();
    void this.keep();
    return this;
  }
  get serving() { return this.server; }
  /** Serves the board if it is on and nobody serves it; stops serving when it was turned off or moved to another port. */
  keep() {
    if (this.keeping || this.closed) return this.keeping;
    this.keeping = (async () => {
      const config = readBoardConfig(this.profile), port = boardPort(this.profile);
      if (this.server && (!config.enabled || this.server.port !== port)) { const s = this.server; this.server = undefined; await s.close(); }
      if (!config.enabled || this.server) return;
      const found = await probe(port);
      if (found.kind === 'free') this.warned = undefined;
      else {
        // Said once per port, not on every check: the board stays off until the port is free or another one is set.
        if ((found.kind === 'other' || found.profile !== identity(this.profile)) && this.warned !== port) {
          this.warned = port;
          this.options.warn?.(`The OptChat board can't start: port ${port} is taken by ${found.kind === 'board' ? `the board of profile ${basename(found.profile)}` : 'another program'}. Pick another with /optchat board port ${port + 1}.`);
        }
        return;
      }
      await this.serve(port).catch(() => { /* another session got there first, or the port is someone else's */ });
    })().finally(() => { this.keeping = undefined; });
    return this.keeping;
  }
  private async serve(port: number) {
    const server = await new BoardServer(this.profile, { port }).start();
    if (this.closed) { await server.close(); return; }
    this.server = server;
    saveBoardConfig(this.profile, { ...readBoardConfig(this.profile), enabled: true, token: server.token, pid: process.pid });
  }
  /** `/optchat board [stop|port <n>]`: what to tell the user, and the URL to open, if any. */
  async command(args: string): Promise<{ text: string; url?: string }> {
    const config = readBoardConfig(this.profile);
    if (args === 'stop') {
      saveBoardConfig(this.profile, { enabled: false, ...config.port && { port: config.port } });
      if (this.server) { const s = this.server; this.server = undefined; await s.close(); }
      return { text: 'Board turned off for this profile. Sessions serving it stop within a few seconds.' };
    }
    const portArg = /^port\s+(\d+)$/.exec(args);
    if (portArg) {
      const port = Number(portArg[1]);
      if (port < 1024 || port > 65535) throw new Error('Pick a port between 1024 and 65535.');
      saveBoardConfig(this.profile, { ...config, port });
    } else if (args) throw new Error('Use /optchat board, /optchat board stop, or /optchat board port <n>.');
    await this.keeping;
    if (!args && !readBoardConfig(this.profile).enabled) {
      // Turned on only when its port is free or already has this profile's board, so a taken port is reported now, not
      // grabbed silently whenever it frees up later.
      const port = boardPort(this.profile), found = await probe(port);
      if (found.kind === 'other') throw new Error(`Port ${port} is taken by another program, so the board is still off. Pick another: /optchat board port ${port + 1}`);
      if (found.kind === 'board' && found.profile !== identity(this.profile)) throw new Error(`Port ${port} has the board of another profile (${basename(found.profile)}), so this one is still off. Pick another: /optchat board port ${port + 1}`);
      saveBoardConfig(this.profile, { ...readBoardConfig(this.profile), enabled: true });
    }
    this.warned = undefined;
    if (!readBoardConfig(this.profile).enabled) return { text: `Board port set to ${boardPort(this.profile)}. Turn it on with /optchat board.` };
    await this.keep();
    const port = boardPort(this.profile), url = `http://${HOST}:${port}/`;
    if (this.server?.port === port) return { text: `Board for ${basename(this.profile)}: ${url} (served by this session)`, url };
    const found = await probe(port);
    if (found.kind === 'board' && found.profile === identity(this.profile)) return { text: `Board for ${basename(this.profile)}: ${url} (served by PID ${found.pid})`, url };
    if (found.kind === 'board') throw new Error(`Port ${port} has the board of another profile (${basename(found.profile)}). Pick another: /optchat board port ${port + 1}`);
    throw new Error(`Port ${port} is taken by another program. Pick another: /optchat board port ${port + 1}`);
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await this.keeping?.catch(() => {});
    await this.mailbox.close();
    const s = this.server; this.server = undefined;
    await s?.close();
  }
}

