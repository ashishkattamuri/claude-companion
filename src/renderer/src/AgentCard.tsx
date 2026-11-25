import { useEffect, useRef } from 'react';
import type { AgentInfo, ConversationItem } from '../../shared/api';
import { tokens } from '../../shared/cache';
import { AgentDot } from './AgentStrip';
import { agentCounts, cardAgents, elapsed } from './agents';
import { useNow } from './CacheStatus';

type Tool = Extract<ConversationItem, { kind: 'tool' }>;

/** The agents one part of a turn started, live, where they were started. */
export function AgentCard({ tools, agents, live, focus, onOpen }: { tools: Tool[]; agents: AgentInfo[]; live: boolean; focus: { id: string; at: number } | null; onOpen?: (id: string) => void }) {
  const now = useNow(1000);
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focus) card.current?.scrollIntoView({ block: 'center' });
  }, [focus]);
  const rows = cardAgents(tools, agents, live);
  const all = rows.map((r) => r.agent);
  const counts = agentCounts(all);
  const split = counts.indexOf(' · ');
  return (
    <div className={`agent-card ${focus ? 'focused' : ''}`} ref={card}>
      <header>
        <b>{counts.slice(0, split)}</b>
        {counts.slice(split)}
      </header>
      {rows.map(({ agent: a, opens }) => (
        <button key={a.id} className={`agent-row ${a.status}`} disabled={!opens || !onOpen} onClick={() => onOpen?.(a.id)}>
          <AgentDot status={a.status} />
          <b>
            {a.name} <span>{a.type}</span>
          </b>
          <em>{[elapsed(a, now), a.tokens !== null && `${tokens(a.tokens)} tokens`].filter(Boolean).join(' · ')}</em>
          <span className="now">{a.activity}</span>
        </button>
      ))}
    </div>
  );
}
