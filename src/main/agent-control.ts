import { randomUUID } from 'node:crypto';
import type { AgentInfo, AgentMessage, Result } from '../shared/api.js';
import { AgentDriver, type DriveResult, type Target, type Terminal } from './agent-driver.js';
import { openAgentTitle, titleMatches, unsentText, type Panel } from './agent-panel.js';

/** Agents that stopped this recently may still be open in some terminal. */
const RECENT_MS = 10 * 60_000;
/** Waits for the input box of a terminal that was just attached or resized, before and after asking for a readable size. */
const READY_WAITS = 12;
const STEP_MS = 120;
const UNSENT = "There's unsent text in the terminal.";

export interface AgentControlDeps {
  terminal: Terminal;
  agents: () => AgentInfo[];
  /** What an agent was asked to do. */
  task: (agentId: string) => string;
  /** How many items each transcript has: agents by id, and "main". */
  counts: () => Map<string, number>;
  /** Whether a person's message is in a transcript, past its first `since` items. */
  reached: (where: string, text: string, since: number) => boolean;
  now: () => number;
  /** When the session's process started. */
  startedAt: () => number | null;
  changed: () => void;
}

interface Sent extends AgentMessage {
  since: Map<string, number>;
}

/**
 * Everything typed into a session that has agents goes through here, one thing at a time: which
 * conversation receives it depends on which agent every attached terminal happens to show.
 */
export class AgentControl {
  private driver: AgentDriver;
  private chain: Promise<unknown> = Promise.resolve();
  private running = 0;
  private fitted = false;
  private mainSent = new Set<string>();
  private sent: Sent[] = [];
  /** Why something meant for main or an agent is being held, or where a terminal was left. */
  blocked: string | null = null;

  constructor(private d: AgentControlDeps) {
    this.driver = new AgentDriver(d.terminal, { stepMs: STEP_MS });
  }

  get busy(): boolean {
    return this.running > 0;
  }

  get messages(): AgentMessage[] {
    return this.sent.map(({ since: _, ...m }) => m);
  }

  /** Main is on screen with the keys going to its input, as far as that can matter here. */
  mainIsUp = (): boolean => {
    if (!this.d.agents().some((a) => this.about(a))) return true;
    const p = this.d.terminal.dialogOpen() ? null : this.d.terminal.read();
    return !!p && openAgentTitle(p) === null && !this.hidden(p) && !p.rows.some((r) => r.selected);
  };

  /** A message typed for main that didn't go: it is in an input every conversation shares. */
  leftTyped(): void {
    this.block("Your message was typed but not sent. It's still in the terminal's input.");
  }

  /** Remembers what Companion sent main, so finding it there later is no surprise. */
  sentToMain(text: string): void {
    this.mainSent.add(text);
  }

  /** Runs `type` with main on screen and the keys going to its input; false when that can't be had. */
  inMain(type: () => Promise<void>, { typing = true } = {}): Promise<boolean> {
    return this.exclusive(async () => {
      const problem = await this.reachMain(typing);
      this.block(problem);
      if (problem !== null) return false;
      await type();
      return true;
    });
  }

  /** Resolves once it is typed to the agent; `messages` follows it from there. */
  send(agentId: string, text: string): Promise<Result<string>> {
    const agent = this.d.agents().find((a) => a.id === agentId);
    const refuse = !text.trim() ? 'Nothing to send.' : !agent ? 'This agent is gone.' : agent.readOnly;
    if (refuse) return Promise.resolve({ ok: false, error: refuse });
    const message: Sent = { id: randomUUID(), agentId, text, status: 'opening', error: null, since: new Map() };
    this.sent.push(message);
    this.d.changed();
    return this.exclusive(async () => {
      await this.ready();
      message.since = this.d.counts();
      const r = await this.driver.send(this.target(agent!), text);
      this.leftOn(r);
      if (!r.ok) this.sent = this.sent.filter((m) => m !== message);
      else if (message.status === 'opening') message.status = 'queued';
      this.d.changed();
      return r.ok ? { ok: true, value: message.id } : { ok: false, error: r.error };
    });
  }

  stop(agentId: string): Promise<Result> {
    const agent = this.d.agents().find((a) => a.id === agentId);
    if (!agent) return Promise.resolve({ ok: false, error: 'This agent is gone.' });
    if (agent.readOnly) return Promise.resolve({ ok: false, error: agent.readOnly });
    if (agent.status !== 'running') return Promise.resolve({ ok: false, error: "This agent isn't working." });
    return this.exclusive(async () => {
      // It may have finished while this waited its turn.
      if (this.d.agents().find((a) => a.id === agentId)?.status !== 'running') return { ok: false, error: "This agent isn't working." };
      await this.ready();
      const r = await this.driver.stop(this.target(agent));
      this.leftOn(r);
      return r.ok ? { ok: true, value: undefined } : { ok: false, error: r.error };
    });
  }

  /** Looks for sent messages in the transcripts, which say where they really went. */
  check(): void {
    let changed = false;
    for (const m of this.sent) {
      // Not typed yet, or done with.
      if (m.status === 'delivered' || !m.since.size) continue;
      if (this.found(m, m.agentId)) {
        Object.assign(m, { status: 'delivered', error: null });
        // The same text again is a later record.
        for (const later of this.sent) if (later.status === 'queued' && later.agentId === m.agentId && later.text === m.text) later.since = this.d.counts();
        changed = true;
      } else if (m.status === 'queued') {
        const where = [...m.since.keys()].find((id) => id !== m.agentId && !this.meantFor(id, m) && this.found(m, id));
        if (where === undefined) continue;
        const name = this.d.agents().find((a) => a.id === where)?.name;
        Object.assign(m, { status: 'failed', error: `This reached ${name ? `"${name}"` : 'main'} instead.` });
        changed = true;
      }
    }
    if (changed) this.d.changed();
    if (this.blocked === null || this.busy) return;
    const panel = this.d.terminal.read();
    if (panel && openAgentTitle(panel) === null && !unsentText(panel)) this.block(null);
  }

  /** Companion sent the same text there too, on purpose. */
  private meantFor(where: string, m: Sent): boolean {
    return where === 'main' ? this.mainSent.has(m.text) : this.sent.some((o) => o !== m && o.agentId === where && o.text === m.text);
  }

  private found(m: Sent, where: string): boolean {
    return this.d.reached(where, m.text, m.since.get(where) ?? 0);
  }

  /** What stands in the way of typing in main, or null. */
  private async reachMain(typing: boolean): Promise<string | null> {
    const agents = this.d.agents();
    if (!agents.length) return null;
    if (agents.some((a) => this.about(a))) await this.ready();
    const panel = this.d.terminal.read();
    if (!panel) {
      return agents.some((a) => this.about(a)) ? "Can't read Claude Code's screen, and this could reach an agent instead of main. Use the terminal." : null;
    }
    // Text in the input goes along to whichever conversation is next: never add to it.
    if (typing && unsentText(panel) && agents.some((a) => this.about(a))) return UNSENT;
    const hidden = this.hidden(panel);
    if (hidden) return this.onAgent(hidden.name);
    if (openAgentTitle(panel) === null && !panel.rows.some((r) => r.selected)) return null;
    const r = await this.driver.toMain();
    if (r.ok) {
      const now = this.d.terminal.read();
      return typing && now && unsentText(now) ? UNSENT : null;
    }
    return r.leftOn === null ? r.error : this.onAgent(r.leftOn);
  }

  /** An agent that is on screen without the list to show it. */
  private hidden(p: Panel): AgentInfo | undefined {
    return p.rows.length ? undefined : this.d.agents().find((a) => this.about(a) && titleMatches(p.title, a.name));
  }

  private onAgent(name: string): string {
    return `The terminal is on "${name}". Switch it back to main to continue.`;
  }

  private target(a: AgentInfo): Target {
    const siblings = this.d.agents().filter((s) => s.id !== a.id && !s.parentId && this.about(s));
    return { name: a.name, task: this.d.task(a.id), siblings: siblings.map((s) => ({ name: s.name, task: this.d.task(s.id) })) };
  }

  /** At work, or stopped so recently that a terminal may still show it. */
  private about(a: AgentInfo): boolean {
    if (a.endedAt === null) return true;
    const ended = Date.parse(a.endedAt);
    return ended >= (this.d.startedAt() ?? 0) && this.d.now() - ended < RECENT_MS;
  }

  private leftOn(r: DriveResult): void {
    this.block(r.leftOn !== null ? `The terminal is still on "${r.leftOn}".` : !r.ok && r.typed ? r.error : null);
  }

  private block(why: string | null): void {
    if (why === this.blocked) return;
    this.blocked = why;
    this.d.changed();
  }

  private async ready(): Promise<void> {
    const t = this.d.terminal;
    // Claude Code draws for whichever attached terminal was resized last: here that can come out
    // garbled, or without the list of agents.
    const listed = this.d.agents().some((a) => a.status === 'running' && !a.parentId);
    const readable = () => {
      const p = t.read();
      return t.dialogOpen() || (!!p && (!listed || p.rows.length > 0));
    };
    const settle = async () => {
      for (let i = 0; i < READY_WAITS && !readable(); i++) await t.wait(STEP_MS);
      return readable();
    };
    if (await settle()) return;
    this.fitted = true;
    t.fit();
    await settle();
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.running++;
    const result = this.chain.then(fn).finally(() => {
      this.running--;
      if (!this.fitted) return;
      this.fitted = false;
      this.d.terminal.restore();
    });
    this.chain = result.catch(() => {});
    return result;
  }
}

