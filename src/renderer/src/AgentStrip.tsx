import type { AgentInfo } from '../../shared/api';
import { elapsed } from './agents';
import { useNow } from './CacheStatus';

/** Main and its agents, each with what it is doing now. Clicking one shows its conversation. */
export function AgentStrip({ agents, main, viewing, onView }: { agents: (AgentInfo & { depth: number })[]; main: string; viewing: string | null; onView: (id: string | null) => void }) {
  const now = useNow(1000);
  return (
    <div className="agent-strip" role="group" aria-label="Agents">
      <button className="agent-tab" aria-pressed={viewing === null} onClick={() => onView(null)}>
        <span className="agent-dot main" />
        <b>Main</b>
        <small>{main}</small>
      </button>
      {agents.map((a) => (
        <button key={a.id} className={`agent-tab ${a.status}`} aria-pressed={viewing === a.id} onClick={() => onView(a.id)} title={`${a.name} · ${a.type}`}>
          <AgentDot status={a.status} />
          <b>
            {a.depth > 0 && <span className="muted">↳ </span>}
            {a.name}
          </b>
          <small>{[a.activity, elapsed(a, now)].filter(Boolean).join(' · ')}</small>
        </button>
      ))}
    </div>
  );
}

export function AgentDot({ status }: { status: AgentInfo['status'] }) {
  return <span className={`agent-dot ${status}`} />;
}
