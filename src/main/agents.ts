import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ConversationParser, type ConversationItem } from '../adapter/conversation.js';
import type { AgentInfo, AgentStatus } from '../shared/api.js';
import { describeTool } from '../shared/tools.js';
import { FileTail } from './transcript.js';

/** Claude Code keeps an agent in its panel, where it can be messaged, for about this long after it stops. */
const LISTED_MS = 30_000;
/** An agent's metadata is rewritten as it stops; a record this much newer means it is at work again. */
const SLACK_MS = 1000;

interface Meta {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  parentAgentId?: string;
  finished?: boolean;
  stoppedByUser?: boolean;
}

/** What the session an agent runs in is like right now. */
export interface AgentContext {
  live: boolean;
  /** When the session's process started: agents last heard from before that are gone. */
  startedAt: number | null;
  /** Companion can type into the session. */
  drivable: boolean;
  now: number;
  /** The agent whose approval is on screen. */
  needs: string | null;
}

interface Agent {
  id: string;
  path: string;
  meta: Meta | null;
  /** When the metadata was last written. */
  metaAt: number | null;
  tail: FileTail;
  parser: ConversationParser | null;
  open: boolean;
}

/**
 * A session's subagents, read from the transcripts Claude Code keeps beside the session's own
 * (`<session>/subagents/agent-<id>.jsonl`, with `agent-<id>.meta.json`).
 */
export class AgentTracker {
  private agents = new Map<string, Agent>();

  constructor(
    private transcriptPath: () => string | null,
    private cwd: () => string | null,
  ) {}

  /** Reads what's new. `changed`: new or updated items of the agents that are open. */
  poll(ctx: AgentContext): { agents: AgentInfo[]; changed: Map<string, ConversationItem[]> } {
    this.discover();
    const changed = new Map<string, ConversationItem[]>();
    for (const a of this.agents.values()) {
      // An agent that is over in a session that is gone (or restarted) has nothing new to say.
      if (!a.parser && !a.open && overByFiles(a) && (!ctx.live || (ctx.startedAt !== null && a.metaAt! < ctx.startedAt))) continue;
      const items = this.read(a);
      if (a.open && items.length) changed.set(a.id, items);
    }
    const infos = [...this.agents.values()].map((a) => this.info(a, ctx));
    infos.sort((x, y) => (x.startedAt ?? '').localeCompare(y.startedAt ?? '') || x.id.localeCompare(y.id));
    return { agents: infos, changed };
  }

  /** The agent's whole conversation; its new items are reported from here on. */
  open(id: string): ConversationItem[] {
    const a = this.agents.get(id);
    if (!a) return [];
    a.open = true;
    this.read(a);
    return a.parser!.all();
  }

  close(id: string): void {
    const a = this.agents.get(id);
    if (a) a.open = false;
  }

  has(id: string): boolean {
    return this.agents.has(id);
  }

  itemCount(id: string): number {
    return this.agents.get(id)?.parser?.all().length ?? 0;
  }

  /** Calls the agents made that have no result yet. */
  pending(): { id: string; type: string; name: string; input: Record<string, unknown> }[] {
    return [...this.agents.values()].flatMap((a) =>
      (a.parser?.all() ?? []).flatMap((i) => (i.kind === 'tool' && !i.result ? [{ id: a.id, type: typeOf(a), name: i.name, input: i.input }] : [])),
    );
  }

  /** Whether a person's message reached the agent, looking past its first `sinceItems` items. */
  hasMessage(id: string, text: string, sinceItems: number): boolean {
    const items = this.agents.get(id)?.parser?.all() ?? [];
    return items.slice(sinceItems).some((i) => i.kind === 'user' && !i.from && squash(i.text) === squash(text));
  }

  /** What the agent was asked to do. */
  task(id: string): string {
    const first = this.agents.get(id)?.parser?.all().find((i) => i.kind === 'user');
    return first?.kind === 'user' ? first.text : '';
  }

  private discover(): void {
    const dir = agentsDir(this.transcriptPath());
    for (const id of dir ? agentIds(dir) : []) {
      const path = join(dir!, `agent-${id}.jsonl`);
      const known = this.agents.get(id);
      // Claude Code moves the folder when the session enters a worktree: carry on in the new place.
      if (known) known.path = path;
      else this.agents.set(id, { id, path, meta: null, metaAt: null, tail: new FileTail(), parser: null, open: false });
    }
    for (const a of this.agents.values()) readMeta(a);
  }

  private read(a: Agent): ConversationItem[] {
    a.parser ??= new ConversationParser({ agent: true });
    const lines = a.tail.poll(a.path);
    return lines?.length ? a.parser.push(lines) : [];
  }

  private info(a: Agent, ctx: AgentContext): AgentInfo {
    const status = statusOf(a, ctx);
    const over = status === 'finished' || status === 'stopped' || status === 'waiting';
    const type = typeOf(a);
    return {
      id: a.id,
      parentId: a.meta?.parentAgentId ?? null,
      name: a.meta ? a.meta.description?.trim() || type : 'Agent',
      type,
      status,
      activity: this.activity(a, status),
      startedAt: a.parser?.firstTs ?? iso(birth(a.path)),
      endedAt: over ? iso(a.metaAt) : status === 'ended' ? iso(lastActive(a)) : null,
      tokens: a.parser?.facts.contextTokens ?? null,
      toolUseId: a.meta?.toolUseId ?? null,
      readOnly: readOnly(a, status, ctx),
    };
  }

  private activity(a: Agent, status: AgentStatus): string {
    if (status === 'needs') return 'Needs you';
    if (status === 'stopped') return 'Stopped';
    if (status === 'finished') return 'Finished';
    if (status === 'ended') return 'Ended';
    if (status === 'waiting') {
      const n = a.parser!.openBackground.size;
      return `Waiting on ${n} background task${n === 1 ? '' : 's'}`;
    }
    const call = a.parser?.all().findLast((i) => i.kind === 'tool' && !i.result);
    if (call?.kind !== 'tool') return 'Thinking';
    const d = describeTool(call, this.cwd());
    return `${d.verb} ${d.target}`.trim();
  }
}

/** How many agents a session has at work, from file names, times and metadata alone; null without agents. */
export function agentSummary(transcriptPath: string, live: boolean, startedAt: number | null): { working: number } | null {
  const dir = agentsDir(transcriptPath)!;
  const ids = agentIds(dir);
  if (!ids.length) return null;
  let working = 0;
  for (const id of live ? ids : []) {
    const a: Agent = { id, path: join(dir, `agent-${id}.jsonl`), meta: null, metaAt: null, tail: new FileTail(), parser: null, open: false };
    readMeta(a);
    if (!overByFiles(a) && (startedAt === null || lastActive(a) >= startedAt)) working++;
  }
  return { working };
}

function statusOf(a: Agent, ctx: AgentContext): AgentStatus {
  const flagged = a.meta?.finished || a.meta?.stoppedByUser;
  const over = flagged && (a.parser ? lastActive(a) <= a.metaAt! + SLACK_MS : overByFiles(a));
  const here = ctx.live && (ctx.startedAt === null || lastActive(a) >= ctx.startedAt);
  if (over) {
    if (a.meta!.stoppedByUser) return 'stopped';
    return here && a.parser?.openBackground.size ? 'waiting' : 'finished';
  }
  if (!here) return 'ended';
  return ctx.needs === a.id ? 'needs' : 'running';
}

function readOnly(a: Agent, status: AgentStatus, ctx: AgentContext): string | null {
  if (status === 'ended') return "This agent isn't running any more.";
  if (!ctx.drivable) return "View only: this session isn't running in Companion.";
  if (!a.meta) return "Claude Code hasn't named this agent yet.";
  if (a.meta.parentAgentId) return 'Only its parent agent can be messaged.';
  if ((status === 'finished' || status === 'stopped') && ctx.now - a.metaAt! > LISTED_MS)
    return status === 'finished' ? 'This agent has finished. Ask main about its result.' : 'This agent was stopped. Ask main about it.';
  return null;
}

function agentsDir(transcriptPath: string | null): string | null {
  return transcriptPath && join(transcriptPath.replace(/\.jsonl$/, ''), 'subagents');
}

function agentIds(dir: string): string[] {
  try {
    return readdirSync(dir).flatMap((f) => f.match(/^agent-(.+)\.jsonl$/)?.[1] ?? []);
  } catch {
    return []; // No agents, or the folder is being moved.
  }
}

function readMeta(a: Agent): void {
  const path = a.path.replace(/\.jsonl$/, '.meta.json');
  const at = mtime(path);
  if (at === null || (at === a.metaAt && a.meta)) return;
  try {
    a.meta = JSON.parse(readFileSync(path, 'utf8'));
    a.metaAt = at;
  } catch {
    // Being written; the next poll reads it.
  }
}

/** Stopped, and nothing written to its transcript since. */
function overByFiles(a: Agent): boolean {
  return !!(a.meta?.finished || a.meta?.stoppedByUser) && (mtime(a.path) ?? 0) <= a.metaAt! + SLACK_MS;
}

function lastActive(a: Agent): number {
  return a.parser?.lastTs ? Date.parse(a.parser.lastTs) : (mtime(a.path) ?? 0);
}

function typeOf(a: Agent): string {
  return a.meta?.agentType || 'agent';
}

function mtime(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function birth(path: string): number | null {
  try {
    return statSync(path).birthtimeMs;
  } catch {
    return null;
  }
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
