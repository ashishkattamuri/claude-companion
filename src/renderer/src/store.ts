import { useEffect, useSyncExternalStore } from 'react';
import type { ConversationItem, SessionSnapshot, SessionState } from '../../shared/api';
import { api } from './api';

export interface SessionView {
  state: SessionState;
  items: ConversationItem[];
  sentFromApp: Set<string>;
  replay: { data: string; end: number } | null;
}

/**
 * Conversations for the sessions the window has open, kept up to date from main-process events.
 * Items arrive as upserts: a tool call is sent again when its result lands, and keeps its place.
 */
class SessionStore {
  private views = new Map<string, SessionView>();
  private positions = new Map<string, Map<string, number>>();
  /** Conversations of the agents being viewed, by `session/agent`. */
  private agentItems = new Map<string, ConversationItem[]>();
  private listeners = new Set<() => void>();
  private version = 0;

  constructor() {
    api.onItems((id, items) => this.upsert(id, items));
    api.onAgentItems((id, agentId, items) => this.upsertAgent(`${id}/${agentId}`, items));
    api.onState((state) => this.patch(state.sessionId, (v) => ({ ...v, state })));
    api.onSentFromApp((id, itemId) => this.patch(id, (v) => ({ ...v, sentFromApp: new Set(v.sentFromApp).add(itemId) })));
  }

  async open(sessionId: string): Promise<string | null> {
    const r = await api.openSession(sessionId);
    if (!r.ok) return r.error;
    this.load(sessionId, r.value);
    return null;
  }

  close(sessionId: string): void {
    api.closeSessionView(sessionId);
  }

  async openAgent(sessionId: string, agentId: string): Promise<string | null> {
    const key = `${sessionId}/${agentId}`;
    const r = await api.openAgent(sessionId, agentId);
    if (!r.ok) return r.error;
    this.positions.set(key, positions(r.value));
    this.agentItems.set(key, r.value);
    this.emit();
    return null;
  }

  closeAgent(sessionId: string, agentId: string): void {
    const key = `${sessionId}/${agentId}`;
    this.agentItems.delete(key);
    this.positions.delete(key);
    api.closeAgent(sessionId, agentId);
  }

  agent(sessionId: string, agentId: string | null): ConversationItem[] | undefined {
    return agentId ? this.agentItems.get(`${sessionId}/${agentId}`) : undefined;
  }

  get(sessionId: string | null): SessionView | undefined {
    return sessionId ? this.views.get(sessionId) : undefined;
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  snapshotVersion = () => this.version;

  private load(id: string, snap: SessionSnapshot) {
    this.positions.set(id, positions(snap.items));
    this.views.set(id, { state: snap.state, items: snap.items, sentFromApp: new Set(snap.sentFromApp), replay: snap.replay });
    this.emit();
  }

  private upsert(id: string, incoming: ConversationItem[]) {
    const view = this.views.get(id);
    if (!view) return;
    this.views.set(id, { ...view, items: merge(view.items, this.positions.get(id)!, incoming) });
    this.emit();
  }

  private upsertAgent(key: string, incoming: ConversationItem[]) {
    const items = this.agentItems.get(key);
    if (!items) return;
    this.agentItems.set(key, merge(items, this.positions.get(key)!, incoming));
    this.emit();
  }

  private patch(id: string, fn: (v: SessionView) => SessionView) {
    const view = this.views.get(id);
    if (!view) return;
    this.views.set(id, fn(view));
    this.emit();
  }

  private emit() {
    this.version++;
    for (const fn of this.listeners) fn();
  }
}

const positions = (items: ConversationItem[]) => new Map(items.map((it, i) => [it.id, i]));

/** Adds new items and replaces changed ones in place; `pos` is updated to match. */
function merge(current: ConversationItem[], pos: Map<string, number>, incoming: ConversationItem[]): ConversationItem[] {
  const items = [...current];
  for (const it of incoming) {
    const at = pos.get(it.id);
    if (at === undefined) {
      pos.set(it.id, items.length);
      items.push(it);
    } else {
      items[at] = it;
    }
  }
  return items;
}

export const sessions = new SessionStore();

export function useSession(sessionId: string | null): SessionView | undefined {
  useSyncExternalStore(sessions.subscribe, sessions.snapshotVersion);
  return sessions.get(sessionId);
}

/** An agent's conversation, kept up to date while it is shown. */
export function useAgent(sessionId: string, agentId: string | null): ConversationItem[] | undefined {
  useSyncExternalStore(sessions.subscribe, sessions.snapshotVersion);
  useEffect(() => {
    if (!agentId) return;
    void sessions.openAgent(sessionId, agentId);
    return () => sessions.closeAgent(sessionId, agentId);
  }, [sessionId, agentId]);
  return sessions.agent(sessionId, agentId);
}
