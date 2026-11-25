import type { AgentInfo, AgentStatus, ConversationItem, PromptAgent } from '../../shared/api.js';

type Tool = Extract<ConversationItem, { kind: 'tool' }>;

const AT_WORK = new Set<AgentStatus>(['running', 'needs', 'waiting']);

/**
 * The agents the strip shows: at work, or stopped since your last message. The rest are reached
 * from the chat. Nested agents follow the one that started them.
 */
export function stripAgents(agents: AgentInfo[], lastUserTs: string | null, viewing: string | null): (AgentInfo & { depth: number })[] {
  const shown = agents.filter((a) => AT_WORK.has(a.status) || a.id === viewing || (a.endedAt !== null && (lastUserTs === null || a.endedAt > lastUserTs)));
  const inStrip = new Set(shown.map((a) => a.id));
  const out: (AgentInfo & { depth: number })[] = [];
  const add = (a: AgentInfo, depth: number) => {
    out.push({ ...a, depth });
    for (const kid of shown) if (kid.parentId === a.id) add(kid, depth + 1);
  };
  for (const a of shown) {
    if (!a.parentId) add(a, 0);
    else if (!inStrip.has(a.parentId)) add(a, 1);
  }
  return out;
}

const GROUPS: [AgentStatus, string][] = [
  ['running', 'running'],
  ['needs', 'needs you'],
  ['waiting', 'waiting'],
  ['stopped', 'stopped'],
  ['finished', 'finished'],
  ['ended', 'ended'],
];

/** "4 agents · 2 running · 1 needs you · 1 finished" */
export function agentCounts(agents: AgentInfo[]): string {
  const parts = GROUPS.flatMap(([status, label]) => {
    const n = agents.filter((a) => a.status === status).length;
    return n ? [`${n} ${label}`] : [];
  });
  return [`${agents.length} agent${agents.length === 1 ? '' : 's'}`, ...parts].join(' · ');
}

/** What a session's agents are up to, for its header and the session list. */
export function agentsLabel(a: { working: number; needsYou: number } | null): string | null {
  if (!a) return null;
  if (a.needsYou) return a.needsYou === 1 ? '1 agent needs you' : `${a.needsYou} agents need you`;
  return a.working ? `${a.working} agent${a.working === 1 ? '' : 's'} working` : null;
}

/** Who a dialog is from. */
export function asker(agent: PromptAgent | null): string {
  if (!agent) return 'Claude';
  return agent.name ?? `${/^[aeiou]/i.test(agent.type) ? 'An' : 'A'} ${agent.type} agent`;
}

/** "31s", "2m 14s", "1h 5m": how long the agent has been at it. */
export function elapsed(a: AgentInfo, now: number): string {
  if (!a.startedAt) return '';
  const s = Math.max(0, Math.floor((Date.parse(a.endedAt ?? '') || now) / 1000 - Date.parse(a.startedAt) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** The agents a run of launching calls started. One whose files are gone is described by its call. */
export function cardAgents(tools: Tool[], agents: AgentInfo[], live: boolean): { agent: AgentInfo; opens: boolean }[] {
  return tools.map((t) => {
    const agent = agents.find((a) => a.toolUseId === t.toolUseId);
    if (agent) return { agent, opens: true };
    const type = String(t.input.subagent_type ?? 'agent');
    // A background launch has a result right away, so only another kind of result means it reported back.
    const reported = t.result && !t.result.text.startsWith('Async agent launched');
    const status: AgentStatus = reported ? 'finished' : live ? 'running' : 'ended';
    return {
      opens: false,
      agent: {
        id: t.id,
        parentId: null,
        name: String(t.input.description ?? '') || type,
        type,
        status,
        activity: status === 'running' ? 'Starting' : status === 'finished' ? 'Finished' : 'Ended',
        startedAt: null,
        endedAt: null,
        tokens: null,
        toolUseId: t.toolUseId,
        readOnly: null,
      },
    };
  });
}
