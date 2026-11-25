import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as pty from 'node-pty';
import { ConversationParser } from '../adapter/conversation.js';
import type { AgentInfo, ConversationItem, SessionMode, SessionSnapshot, SessionState } from '../shared/api.js';
import { submit, type Terminal } from './agent-driver.js';
import { AgentControl } from './agent-control.js';
import { matchApproval, readPanel } from './agent-panel.js';
import { AgentTracker } from './agents.js';
import { findBackground, isAlive, readBackground, type BackgroundEntry } from './background.js';
import { detectPrompt, menuPrompt, Screen } from './screen.js';
import { TranscriptTail } from './transcript.js';

const POLL_MS = 250;
/** How often agents are read while none is working or being watched. */
const IDLE_AGENTS_MS = 1000;
/** How long to wait before trying again to get a terminal back to main. */
const RETRY_MS = 5000;
/** A dialog unreadable for this long is taken to be drawn for another terminal's size. */
const UNREADABLE_MS = 800;
/** Long enough for Claude Code to redraw at a new size. */
const REDRAW_MS = 400;
/** Enough scrollback to repaint the terminal view, without keeping a long session's whole output. */
const REPLAY_LIMIT = 512 * 1024;
const COLS = 120;
const ROWS = 36;
/** Enough room for Claude Code to draw its input box and agent list in full. */
const READABLE = { cols: 100, rows: 36 };

export interface ChannelDeps {
  projectsDir: string;
  claudeDir: string;
  claudeBin: string;
  env: () => Record<string, string>;
}

interface Attachment {
  jobId: string;
  pty: pty.IPty;
  screen: Screen;
  buffer: string;
  written: number;
  exited: boolean;
}

export interface ChannelInfo {
  cwd: string | null;
  title: string;
  mode: SessionMode;
  /** Background sessions: the short id `claude attach` takes. */
  jobId?: string;
  /** Sessions running in another terminal: the pid to watch. */
  mirrorPid?: number;
  /** Messages the app already sent (e.g. a new session's first prompt), to label them correctly. */
  sentFromApp?: string[];
}

/**
 * One session as the window sees it. Events: `items` (changed conversation items), `state`,
 * `agentItems` (an open agent's id and its changed items), `data` (terminal output chunk + stream offset), `sent` (id of a user message sent from the app),
 * `status` (status or mode changed), `turnEnded` (Claude finished a turn), `ended` (the session's
 * claude process finished).
 *
 * Sessions run as Claude Code background sessions. Companion's terminal pane is one more
 * `claude attach` client, next to any terminal you attach yourself, so every attached place can
 * type into the same live session. The conversation view is rendered from the transcript.
 */
export class SessionChannel extends EventEmitter {
  readonly parser = new ConversationParser();
  private tail: TranscriptTail;
  private agents: AgentTracker;
  private agentsAt = 0;
  private openAgents = new Set<string>();
  private readonly terminal: Terminal = {
    read: () => (this.attached ? readPanel(this.att!.screen.rows()) : null),
    write: (data) => this.write(data),
    dialogOpen: () => !!this.state.prompt || this.state.status === 'waiting',
    wait: (ms) => new Promise((r) => setTimeout(r, ms)),
    fit: () => this.fit(),
    restore: () => this.restoreSize(),
  };
  /** Everything typed into the session goes through here. */
  readonly control: AgentControl;
  private retryAt = 0;
  /** The terminal pane's own size, and whether a readable one stands in for it. */
  private paneSize = { cols: COLS, rows: ROWS };
  private fitted = false;
  private unreadable = { since: null as number | null, asked: false };
  private att: Attachment | null = null;
  private bg: BackgroundEntry | null = null;
  private timer: NodeJS.Timeout | null = null;
  private queue: string[] = [];
  private awaitingEcho: string[] = [];
  private sentFromApp = new Set<string>();
  private lastStateJson = '';
  private screenDirty = false;
  private mirrorPid: number | null;
  /** Hold messages until Companion's tools have connected (or this deadline passes). */
  private toolsDeadline = 0;
  state: SessionState;

  constructor(
    readonly sessionId: string,
    private deps: ChannelDeps,
    info: ChannelInfo,
  ) {
    super();
    this.tail = new TranscriptTail(deps.projectsDir, sessionId);
    this.agents = new AgentTracker(
      () => this.tail.current,
      () => this.state.cwd,
    );
    this.control = new AgentControl({
      terminal: this.terminal,
      agents: () => this.state?.agents ?? [],
      task: (id) => this.agents.task(id),
      counts: () => new Map([['main', this.parser.all().length], ...this.state.agents.map((a): [string, number] => [a.id, this.agents.itemCount(a.id)])]),
      reached: (where, text, since) =>
        where === 'main'
          ? this.parser.all().slice(since).some((i) => i.kind === 'user' && sameText(i.text, text))
          : this.agents.hasMessage(where, text, since),
      now: () => Date.now(),
      startedAt: () => this.bg?.startedAt ?? null,
      changed: () => this.update({ agentMessages: this.control.messages, blocked: this.control.blocked }),
    });
    this.mirrorPid = info.mirrorPid ?? null;
    this.state = {
      sessionId,
      mode: info.mode,
      status: info.mode === 'history' ? 'stopped' : 'starting',
      prompt: null,
      queued: [],
      facts: this.parser.facts,
      cwd: info.cwd,
      title: info.title,
      elsewhere: info.mirrorPid ? `pid ${info.mirrorPid}` : null,
      jobId: info.jobId ?? null,
      agents: [],
      agentMessages: [],
      blocked: null,
    };
    if (info.jobId) this.bg = findBackground(deps.claudeDir, info.jobId);
    this.awaitingEcho.push(...(info.sentFromApp ?? []));
    this.tick();
    this.timer = setInterval(() => this.tick(), POLL_MS);
  }

  snapshot(): SessionSnapshot {
    return {
      state: this.state,
      items: this.parser.all(),
      sentFromApp: [...this.sentFromApp],
      replay: this.att ? { data: this.att.buffer, end: this.att.written } : null,
    };
  }

  /** Companion's terminal pane is attached and can type into the session. */
  get attached(): boolean {
    return !!this.att && !this.att.exited;
  }

  /** The session's claude process is running in the background (attached here or not). */
  get alive(): boolean {
    return !!this.bg;
  }

  /** A background session was just started or found for this session. */
  useBackground(entry: BackgroundEntry): void {
    // Attached to another job: let it go, so attach() connects to this one.
    if (this.attached && this.att!.jobId !== entry.jobId) {
      const old = this.att!;
      this.att = null;
      old.pty.kill();
    }
    this.bg = entry;
    this.mirrorPid = null;
    this.tail.follow(entry.sessionId);
    this.update({ mode: 'background', jobId: entry.jobId, elsewhere: null, status: 'starting' });
  }

  /** Attaches Companion's terminal pane: `claude attach <job>` in a pseudo-terminal. */
  attach(): void {
    if (this.attached || !this.bg) return;
    const att: Attachment = {
      jobId: this.bg.jobId,
      pty: pty.spawn(this.deps.claudeBin, ['attach', this.bg.jobId], {
        name: 'xterm-256color',
        cols: COLS,
        rows: ROWS,
        cwd: this.state.cwd ?? process.cwd(),
        env: { ...this.deps.env(), TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      }),
      screen: new Screen(COLS, ROWS),
      buffer: '',
      written: 0,
      exited: false,
    };
    this.att = att;
    this.paneSize = { cols: COLS, rows: ROWS };
    this.fitted = false;
    att.pty.onData((chunk) => {
      att.written += chunk.length;
      att.buffer += chunk;
      if (att.buffer.length > REPLAY_LIMIT) att.buffer = att.buffer.slice(-REPLAY_LIMIT);
      att.screen.write(chunk);
      this.screenDirty = true;
      this.emit('data', chunk, att.written);
    });
    att.pty.onExit(() => {
      att.exited = true;
      att.screen.dispose();
      if (this.att !== att) return; // replaced by an attachment to another job
      // Detaching leaves a background session running; it just isn't attached here any more.
      this.update({ mode: this.bg ? 'background' : 'history', prompt: null });
    });
    this.update({ mode: 'attached' });
  }

  /**
   * The session was started with Companion's tools: hold messages until its MCP server reports in,
   * so the first message can already use them. Gives up waiting after `ms`.
   */
  expectTools(ms = 10_000): void {
    this.toolsDeadline = Date.now() + ms;
  }

  toolsReady(): void {
    if (!this.toolsDeadline) return;
    this.toolsDeadline = 0;
    this.flush();
  }

  /** Closes Companion's terminal pane. The session keeps running. */
  detach(): void {
    if (this.attached) this.att!.pty.kill();
  }

  /** An agent's conversation; its new items come as `agentItems` until closeAgent. */
  openAgent(id: string): ConversationItem[] {
    this.openAgents.add(id);
    return this.agents.open(id);
  }

  closeAgent(id: string): void {
    this.openAgents.delete(id);
    this.agents.close(id);
  }

  /** Queues a message; it is typed into the session as soon as Claude Code can take input. */
  send(text: string): void {
    this.queue.push(text);
    this.update({ queued: [...this.queue] });
    this.flush();
  }

  answer(key: string): void {
    const a = this.att;
    if (!a || a.exited || !this.state.prompt) return;
    if (this.state.prompt.kind === 'trust') {
      // The trust menu has no numbers: move to the wanted option, then confirm.
      const wantYes = key === 'yes';
      if (wantYes !== this.state.prompt.yesSelected) a.pty.write(wantYes ? '\x1b[B' : '\x1b[A');
      setTimeout(() => a.pty.write('\r'), 60);
    } else {
      a.pty.write(key);
    }
  }

  /** Interrupts main; Esc would stop whichever agent is on screen. A dialog takes it as it is. */
  interrupt(): void {
    if (this.state.prompt || this.state.status === 'waiting') return this.write('\x1b');
    void this.control.inMain(async () => this.write('\x1b'), { typing: false });
  }

  /** Shift+Tab: Claude Code cycles default → accept edits → plan mode. */
  cyclePermissionMode(): void {
    this.write('\x1b[Z');
  }

  write(data: string): void {
    if (this.attached) this.att!.pty.write(data);
  }

  resize(cols: number, rows: number): void {
    if (!this.attached || cols < 10 || rows < 4) return;
    this.paneSize = { cols, rows };
    if (!this.fitted) this.applySize(cols, rows);
  }

  /** Claude Code draws for the attached terminal that was resized last: make that this one, big enough to read. */
  private fit(): void {
    if (!this.attached) return;
    this.fitted = true;
    const { pty } = this.att!;
    const cols = Math.max(pty.cols, READABLE.cols);
    const rows = Math.max(pty.rows, READABLE.rows);
    // Only a change of size makes it draw again.
    this.applySize(cols, cols === pty.cols && rows === pty.rows ? rows + 1 : rows);
  }

  private restoreSize(): void {
    this.fitted = false;
    if (this.attached) this.applySize(this.paneSize.cols, this.paneSize.rows);
  }

  private applySize(cols: number, rows: number): void {
    this.att!.pty.resize(cols, rows);
    this.att!.screen.resize(cols, rows);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.detach();
    this.removeAllListeners();
  }

  private tick(): void {
    const lines = this.tail.poll();
    if (lines.length) {
      const changed = this.parser.push(lines);
      for (const item of changed) {
        if (item.kind !== 'user') continue;
        const i = this.awaitingEcho.findIndex((t) => sameText(t, item.text));
        if (i >= 0) {
          this.awaitingEcho.splice(i, 1);
          this.sentFromApp.add(item.id);
          this.emit('sent', item.id);
        }
      }
      if (changed.length) this.emit('items', changed);
      if (this.parser.facts.title && this.parser.facts.title !== this.state.title) this.update({ title: this.parser.facts.title });
    }

    // Agents first: a dialog is matched to the calls they have made.
    this.tickAgents();
    if (this.state.mode === 'mirror') this.tickMirror();
    else if (this.bg) this.tickBackground();
    this.update({ facts: { ...this.parser.facts } });
  }

  private tickBackground(): void {
    const entry = readBackground(this.deps.claudeDir, this.bg!.pid);
    if (!entry) {
      // Stopped, or claude exited inside it.
      this.bg = null;
      this.detach();
      this.update({ mode: 'history', status: 'stopped', prompt: null, jobId: null });
      this.emit('ended');
      return;
    }
    this.bg = entry;

    let prompt = this.state.prompt;
    // Claude Code draws a dialog before its registry says "waiting", so read the screen again once
    // it does, even if nothing new was drawn since.
    if (this.attached && (this.screenDirty || (entry.status === 'waiting' && !prompt))) {
      this.screenDirty = false;
      const lines = this.att!.screen.lines();
      const found = detectPrompt(lines);
      // A numbered list in Claude's own reply looks like a menu; only trust it while Claude Code says it's waiting.
      // Waiting on a dialog we can't read (e.g. /plugin): show it as drawn, to be answered with keys.
      prompt = found && (found.kind === 'trust' || entry.status === 'waiting') ? found : entry.status === 'waiting' ? menuPrompt(lines) : null;
    } else if (!this.attached || (prompt && prompt.kind !== 'trust' && entry.status !== 'waiting')) {
      prompt = null;
    }

    if (this.attached && redrawDue(this.unreadable, prompt?.kind === 'menu', Date.now()) && !this.control.busy) {
      this.fit();
      setTimeout(() => this.restoreSize(), REDRAW_MS);
    }

    // Claude Code only says what type of agent is asking; the transcripts say which, and may catch up later.
    if (this.attached && prompt && (prompt.kind === 'permission' || prompt.kind === 'choice') && prompt.agent) {
      const call = matchApproval(this.att!.screen.lines(), prompt.agent.type, this.agents.pending());
      const name = call && this.state.agents.find((a) => a.id === call.id)?.name;
      const found = call && name ? { id: call.id, name, tool: { name: call.name, input: call.input } } : { id: null, name: null, tool: null };
      prompt = { ...prompt, agent: { ...prompt.agent, ...found } };
    }

    const status: SessionState['status'] =
      prompt || entry.status === 'waiting' ? 'waiting' : entry.status === 'busy' ? 'busy' : entry.status === 'idle' ? 'idle' : 'starting';
    this.update({ status, prompt });
    this.flush();
  }

  private tickAgents(): void {
    const now = Date.now();
    const active = this.openAgents.size > 0 || this.state.agents.some((a) => a.status === 'running' || a.status === 'needs');
    if (!active && now - this.agentsAt < IDLE_AGENTS_MS) return;
    this.agentsAt = now;
    const { agents, changed } = this.agents.poll({
      live: this.state.mode !== 'history',
      startedAt: this.state.mode === 'mirror' ? (this.mirrorPid === null ? null : readEntry(this.deps.claudeDir, this.mirrorPid).startedAt) : (this.bg?.startedAt ?? null),
      drivable: this.state.mode === 'attached' || this.state.mode === 'background',
      now,
      needs: promptAgent(this.state.prompt),
    });
    for (const [id, items] of changed) this.emit('agentItems', id, items);
    const before = agentTally(this.state.agents);
    this.update({ agents });
    // The session list counts them too.
    if (agentTally(agents) !== before) this.emit('status');
    this.control.check();
  }

  private tickMirror(): void {
    if (this.mirrorPid === null || !isAlive(this.mirrorPid)) {
      this.update({ mode: 'history', status: 'stopped', elsewhere: null });
      this.emit('ended');
      return;
    }
    const { status } = readEntry(this.deps.claudeDir, this.mirrorPid);
    this.update({ status: status === 'busy' ? 'busy' : status === 'waiting' ? 'waiting' : 'idle' });
  }

  /**
   * Types queued messages once Claude Code shows its input box (registered, no dialog open).
   * While it is waiting on a dialog, even one we can't read, typing would go into the dialog.
   */
  private flush(): void {
    const a = this.att;
    if (!a || a.exited || !this.queue.length) return;
    if (this.state.prompt || this.state.status === 'starting' || this.state.status === 'waiting') return;
    if (this.toolsDeadline && Date.now() < this.toolsDeadline) return;
    if (this.control.busy || Date.now() < this.retryAt) return;
    void this.control
      .inMain(async () => {
        if (a.exited || !this.queue.length || this.state.prompt || this.state.status === 'waiting') return;
        const text = this.queue.shift()!;
        this.awaitingEcho.push(text);
        this.update({ queued: [...this.queue] });
        this.control.sentToMain(text);
        if (!(await submit(this.terminal, text, this.control.mainIsUp))) this.control.leftTyped();
      })
      .then((typed) => {
        if (!typed) this.retryAt = Date.now() + RETRY_MS;
      });
  }

  private update(patch: Partial<SessionState>): void {
    const next = { ...this.state, ...patch };
    const json = JSON.stringify(next);
    if (json === this.lastStateJson) return;
    this.lastStateJson = json;
    const statusChanged = next.status !== this.state.status || next.mode !== this.state.mode;
    // Claude finished a turn: a good moment to bring the session's notes up to date.
    const turnEnded = (this.state.status === 'busy' || this.state.status === 'waiting') && next.status !== 'busy' && next.status !== 'waiting';
    this.state = next;
    this.emit('state', next);
    // The session list shows status too (e.g. "needs you"), so let it refresh.
    if (statusChanged) this.emit('status');
    if (turnEnded) this.emit('turnEnded');
  }
}

/**
 * Claude Code draws for whichever attached terminal was resized last; in a smaller one a dialog comes
 * out garbled. Says when to have it drawn for us instead: once per dialog, in case it is a menu we
 * simply don't know.
 */
export function redrawDue(w: { since: number | null; asked: boolean }, unreadable: boolean, now: number): boolean {
  if (!unreadable) {
    w.since = null;
    w.asked = false;
    return false;
  }
  w.since ??= now;
  if (w.asked || now - w.since < UNREADABLE_MS) return false;
  w.asked = true;
  return true;
}

function readEntry(claudeDir: string, pid: number): { status: string | null; startedAt: number | null } {
  try {
    const r = JSON.parse(readFileSync(join(claudeDir, 'sessions', `${pid}.json`), 'utf8'));
    return { status: r.status ?? null, startedAt: typeof r.startedAt === 'number' ? r.startedAt : null };
  } catch {
    return { status: null, startedAt: null };
  }
}

const promptAgent = (p: SessionState['prompt']) => (p?.kind === 'permission' || p?.kind === 'choice' ? (p.agent?.id ?? null) : null);
const agentTally = (agents: AgentInfo[]) => ['running', 'needs'].map((s) => agents.filter((a) => a.status === s).length).join();
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const sameText = (a: string, b: string) => squash(a) === squash(b);
