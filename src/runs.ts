import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { atomicWrite } from './store.ts';
import { record } from './cache.ts';
import { textContent } from './transcript.ts';
import { TOOL_SETS, type ToolSet } from './roles.ts';
import type { Worktree } from './worktree.ts';

/** `paused`: interrupted by the user with nothing queued, alive and waiting for its next message. `interrupted` is a finished run cut off by Pi closing. */
export const runStates = ['running', 'waiting', 'stopping', 'completed', 'failed', 'stopped', 'interrupted', 'paused'] as const;
export type RunState = typeof runStates[number];
export interface RunInfo {
  id: string; task: string; cwd: string; model: string; thinking: string;
  /** The spawning agent's short label for the task, shown instead of it where there is room for one line. */
  title?: string;
  parentSession: string; sessionFile?: string; started: number; ended?: number;
  parentId?: string; depth: number;
  state: RunState; report?: string;
  /** Working when Pi closed or crashed: the next start resumes it (see `Children.resumeCutOff`). */
  cutOff?: boolean;
  /** Spawn options, kept so a resumed run gets them again. Missing on runs saved before they existed: no role, all tools, memory on, no isolation. */
  role?: string; tools?: ToolSet; memory?: boolean;
  /** The ledger thread (src/ledger.ts) the main agent's spawn attached it to; its state changes are recorded there. */
  thread?: string;
  /** Set for isolation "worktree": the child's own worktree and branch. `cwd` is inside `worktree.path`. */
  worktree?: Worktree;
  /** `from` is missing on runs saved before senders were recorded. */
  guidance: { text: string; date: number; state: 'queued' | 'delivered' | 'undelivered'; from?: 'user' | 'manager' }[];
}
/** How a run's reports and messages start: `[id]`, or `[id · title]` (see `HEAD` in report-message.ts). */
export const reportHead = (run: { id: string; title?: string }) => `[${run.id}${run.title ? ` · ${run.title}` : ''}]`;
const moves: Record<RunState, readonly RunState[]> = {
  running: ['waiting', 'paused', 'stopping', 'completed', 'failed', 'stopped', 'interrupted'],
  waiting: ['running', 'paused', 'stopping', 'completed', 'failed', 'stopped', 'interrupted'],
  paused: ['running', 'stopping', 'failed', 'stopped', 'interrupted'],
  stopping: ['stopped', 'failed', 'interrupted'],
  // Pi closing turns a stopped run into an interrupted one (see Children.execute). The other moves out of a finished
  // state date from connected-window handoffs; they are kept so no run's state changes differently than before.
  completed: ['interrupted'], failed: ['completed', 'interrupted'], stopped: ['completed', 'interrupted'], interrupted: ['completed'],
};
/** Every run state change goes through here, so a late stop cannot rewrite a finished run. Returns whether the run is now in `to` (true for a repeat, so a second stop can still abort a child that ignored the first). */
export function transition(run: RunInfo, to: RunState) {
  if (run.state !== to && !moves[run.state].includes(to)) return false;
  run.state = to; return true;
}
export const isActiveRun = (run: RunInfo) => run.state === 'running' || run.state === 'waiting' || run.state === 'stopping' || run.state === 'paused';
/** Live and working: a paused run is neither running nor finished. */
export const isRunning = (run: RunInfo) => isActiveRun(run) && run.state !== 'paused';
/** Runs saved by older versions may also hold `connected` and `handoff` (from connected windows); they are ignored, not refused. */
function isRun(value: unknown): value is RunInfo {
  return record(value) && ['id', 'task', 'cwd', 'model', 'thinking', 'parentSession'].every(k => typeof value[k] === 'string')
    && typeof value.id === 'string' && /^[a-zA-Z0-9-]+$/.test(value.id)
    && runStates.includes(value.state as RunState) && typeof value.started === 'number' && Number.isFinite(value.started)
    && (value.ended === undefined || typeof value.ended === 'number')
    && (value.title === undefined || typeof value.title === 'string')
    && (value.sessionFile === undefined || typeof value.sessionFile === 'string')
    && (value.report === undefined || typeof value.report === 'string')
    && (value.cutOff === undefined || typeof value.cutOff === 'boolean')
    && (value.role === undefined || typeof value.role === 'string')
    && (value.thread === undefined || typeof value.thread === 'string')
    && (value.tools === undefined || TOOL_SETS.includes(value.tools as ToolSet))
    && (value.memory === undefined || typeof value.memory === 'boolean')
    && (value.worktree === undefined || record(value.worktree) && ['repo', 'path', 'branch', 'base'].every(k => typeof (value.worktree as Record<string, unknown>)[k] === 'string'))
    && typeof value.depth === 'number' && Number.isInteger(value.depth) && value.depth >= 1
    && (value.parentId === undefined || typeof value.parentId === 'string')
    && Array.isArray(value.guidance) && value.guidance.every(g => record(g) && typeof g.text === 'string' && typeof g.date === 'number' && ['queued', 'delivered', 'undelivered'].includes(String(g.state)) && (g.from === undefined || g.from === 'user' || g.from === 'manager'));
}
export const CUT_OFF = 'Pi closed before this agent finished. Its partial transcript is retained.';
export function sessionMessages(file: string): AgentMessage[] {
  return SessionManager.open(file).getEntries().flatMap(e => e.type === 'message' ? [e.message] : []);
}

/** Metadata sits beside the SDK's canonical child transcripts, inside this profile. */
export class RunHistory {
  readonly records = new Map<string, RunInfo>();
  readonly warnings: string[] = [];
  /** Runs a crash or kill left active, marked interrupted while loading, so their owner can say so where else they are recorded (the ledger). */
  readonly recovered: RunInfo[] = [];
  private readonly directory: string;
  constructor(profileDirectory: string) {
    this.directory = join(profileDirectory, 'runs');
    const files = existsSync(this.directory) ? readdirSync(this.directory) : [];
    for (const file of files.filter(f => f.endsWith('.optchat.json'))) {
      try {
        const run: unknown = JSON.parse(readFileSync(join(this.directory, file), 'utf8'));
        if (record(run) && run.depth === undefined) run.depth = 1;
        if (!isRun(run) || file !== `${run.id}.optchat.json`) throw new Error('Invalid metadata');
        // Never follow a stored transcript pointer outside this profile's run directory.
        if (run.sessionFile) run.sessionFile = join(this.directory, basename(run.sessionFile));
        this.records.set(run.id, run);
        if (isActiveRun(run)) {
          // Paused runs wait for the user and stopping ones were stopped on purpose: neither is picked up again by itself.
          // Nor is a connected-window conversation an older version left open: it waited on the user in a window that is gone.
          if ((run.state === 'running' || run.state === 'waiting') && !('connected' in run && run.connected)) run.cutOff = true;
          transition(run, 'interrupted'); run.ended = Date.now();
          run.report = CUT_OFF;
          for (const g of run.guidance) if (g.state === 'queued') g.state = 'undelivered';
          this.save(run); this.recovered.push(run);
        }
      } catch { this.warnings.push(`Could not read run metadata: ${file}`); }
    }
    const known = new Set([...this.records.values()].map(r => r.sessionFile));
    // Make pre-inspector child sessions browsable without pretending to know their parent session.
    for (const file of files.filter(f => f.endsWith('.jsonl') && !known.has(join(this.directory, f)))) {
      try {
        const manager = SessionManager.open(join(this.directory, file));
        const messages = manager.getEntries().flatMap(e => e.type === 'message' ? [e.message] : []);
        const first = messages.find(m => m.role === 'user'), last = messages.findLast(m => m.role === 'assistant');
        const content = first?.role === 'user' ? textContent(first.content) : 'Historical child session';
        const task = content.includes('\n\nYour task:\n') ? content.split('\n\nYour task:\n').slice(1).join('\n\nYour task:\n') : content;
        const run: RunInfo = { id: manager.getSessionId(), task, cwd: manager.getCwd(), model: last?.role === 'assistant' ? last.model : 'unknown',
          thinking: 'unknown', parentSession: '', depth: 1, sessionFile: join(this.directory, file), started: first?.timestamp ?? 0,
          ended: last?.timestamp, state: last?.role === 'assistant' && last.stopReason === 'stop' ? 'completed' : 'interrupted', guidance: [] };
        this.records.set(run.id, run); this.save(run);
      } catch { this.warnings.push(`Could not read historical child: ${file}`); }
    }
  }
  save(run: RunInfo) {
    atomicWrite(join(this.directory, `${run.id}.optchat.json`), JSON.stringify(run));
    this.records.set(run.id, run);
  }
  /** The transcript goes first: left behind, it would come back at the next start as a historical child. */
  remove(id: string) {
    const file = this.records.get(id)?.sessionFile;
    if (file) rmSync(file, { force: true });
    rmSync(join(this.directory, `${id}.optchat.json`), { force: true });
    this.records.delete(id);
  }
  descendants(id: string) {
    const result: RunInfo[] = [], visited = new Set([id]);
    const visit = (parent: string) => {
      for (const run of this.records.values()) {
        if (run.parentId !== parent || visited.has(run.id)) continue;
        visited.add(run.id); result.push(run); visit(run.id);
      }
    };
    visit(id);
    return result;
  }
  list() {
    const sorted = [...this.records.values()].sort((a, b) => Number(isActiveRun(b)) - Number(isActiveRun(a)) || b.started - a.started || a.id.localeCompare(b.id));
    const descendants = new Map<string, RunInfo[]>();
    for (const run of sorted) if (run.parentId) {
      const siblings = descendants.get(run.parentId) ?? []; siblings.push(run); descendants.set(run.parentId, siblings);
    }
    const result: RunInfo[] = [], visited = new Set<string>();
    const visit = (run: RunInfo) => {
      if (visited.has(run.id)) return;
      visited.add(run.id); result.push(run);
      for (const child of descendants.get(run.id) ?? []) visit(child);
    };
    for (const run of sorted) if (!run.parentId || !this.records.has(run.parentId)) visit(run);
    for (const run of sorted) visit(run); // Keep even malformed/orphaned old trees visible.
    return result;
  }
}
