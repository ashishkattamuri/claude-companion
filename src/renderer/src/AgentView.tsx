import { useEffect, useState } from 'react';
import type { AgentInfo, SessionState } from '../../shared/api';
import { Conversation } from './Conversation';
import { useAgent } from './store';

const NONE = new Set<string>();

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
  const [text, setText] = useState('');
  useEffect(() => setText(''), [agent.id]);
  // Shown like a session of its own: it is busy while it works, and main's dialogs stay with main.
  const working = agent.status === 'running';
  const own: SessionState = { ...state, status: working ? 'busy' : 'idle', prompt: null, queued: [] };
  const readOnly = agent.readOnly ?? 'Messaging comes next';
  return (
    <>
      {items ? (
        <Conversation key={agent.id} items={items} state={own} sentFromApp={NONE} from={parent} onAnswer={onAnswer} onShowTerminal={onShowTerminal} onOpenAgent={onAgent} />
      ) : (
        <div className="loading">Loading agent…</div>
      )}
      <div className="composer">
        <div className={`composer-box agent ${readOnly ? 'disabled' : ''}`}>
          <div className="to-agent">
            To <b>{agent.name}</b>
            <button className="link" onClick={() => onAgent(null)}>
              Back to main
            </button>
          </div>
          <textarea rows={2} value={text} disabled={!!readOnly} placeholder={readOnly ?? `Message ${agent.name}…`} onChange={(e) => setText(e.target.value)} />
          {agent.parentId && (
            <div className="bar">
              <button className="chip" onClick={() => onAgent(agent.parentId)}>
                Go to {parent}
              </button>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
