import { useMemo, useState } from 'react';
import type { AgentInfo, SessionState } from '../../shared/api';
import { api } from './api';
import { Conversation, type PendingMessage } from './Conversation';
import { useAgent } from './store';

const PROGRESS = { opening: 'Opening this agent in Claude Code…', queued: 'Queued · reaches the agent after its current step' };
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/** One agent's conversation, in place of the main one. */
export function AgentView({
  state,
  agent,
  onAgent,
  onAnswer,
  onShowTerminal,
}: {
  state: SessionState;
  agent: AgentInfo;
  onAgent: (id: string | null) => void;
  onAnswer: (key: string) => void;
  onShowTerminal: () => void;
}) {
  const items = useAgent(state.sessionId, agent.id);
  const parent = agent.parentId ? (state.agents.find((a) => a.id === agent.parentId)?.name ?? 'its parent') : 'main';
  // Shown like a session of its own: it is busy while it works, and only its own dialogs show here.
  const asking = agent.status === 'needs';
  const own: SessionState = { ...state, status: asking ? 'waiting' : agent.status === 'running' ? 'busy' : 'idle', prompt: asking ? state.prompt : null, queued: [] };
  const mine = state.agentMessages.filter((m) => m.agentId === agent.id);
  const pending: PendingMessage[] = mine.flatMap((m) =>
    m.status === 'delivered' ? [] : [{ id: m.id, text: m.text, note: m.status === 'failed' ? m.error! : PROGRESS[m.status], failed: m.status === 'failed' }],
  );
  const sent = new Set(mine.map((m) => squash(m.text)));
  const sentKey = [...sent].join('\n');
  const fromApp = useMemo(
    () => new Set((items ?? []).flatMap((i) => (i.kind === 'user' && !i.from && sent.has(squash(i.text)) ? [i.id] : []))),
    [items, sentKey],
  );
  return (
    <>
      {items ? (
        <Conversation key={agent.id} items={items} state={own} sentFromApp={fromApp} pending={pending} from={parent} onAnswer={onAnswer} onShowTerminal={onShowTerminal} onOpenAgent={onAgent} />
      ) : (
        <div className="loading">Loading agent…</div>
      )}
      <AgentComposer key={agent.id} state={state} agent={agent} parent={parent} onAgent={onAgent} onShowTerminal={onShowTerminal} />
    </>
  );
}

function AgentComposer({ state, agent, parent, onAgent, onShowTerminal }: { state: SessionState; agent: AgentInfo; parent: string; onAgent: (id: string | null) => void; onShowTerminal: () => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const readOnly = agent.readOnly;
  const why = error ?? state.blocked;

  const send = async () => {
    if (!text.trim() || sending || readOnly) return;
    setSending(true);
    setText('');
    const r = await api.sendToAgent(state.sessionId, agent.id, text);
    setSending(false);
    if (r.ok) return;
    setText(text);
    setError(r.error);
  };
  const stop = async () => {
    const r = await api.stopAgent(state.sessionId, agent.id);
    if (!r.ok) setError(r.error);
  };

  return (
    <div className="composer">
      {why && (
        <div className="composer-error" role="alert">
          {why}{' '}
          <button className="link" onClick={onShowTerminal}>
            Show terminal
          </button>
        </div>
      )}
      <div className={`composer-box agent ${readOnly ? 'disabled' : ''}`}>
        <div className="to-agent">
          To <b>{agent.name}</b>
          <button className="link" onClick={() => onAgent(null)}>
            Back to main
          </button>
        </div>
        <textarea
          rows={2}
          autoFocus
          value={text}
          disabled={!!readOnly}
          readOnly={sending}
          placeholder={readOnly ?? `Message ${agent.name}…`}
          aria-label={`Message ${agent.name}`}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="bar">
          {agent.parentId && (
            <button className="chip" onClick={() => onAgent(agent.parentId)}>
              Go to {parent}
            </button>
          )}
          <span className="spacer" />
          {!readOnly && (agent.status === 'running' || agent.status === 'waiting') && (
            <button className="stop" onClick={() => void stop()} title="Stops this agent only">
              Stop this agent
            </button>
          )}
          {!readOnly && (
            <button className="send" onClick={() => void send()} disabled={sending || !text.trim()}>
              {sending ? 'Sending…' : 'Send ↵'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
