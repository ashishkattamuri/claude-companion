import { useCallback, useEffect, useSyncExternalStore } from 'react';

export interface Draft {
  text: string;
  /** Why the last message could not be sent. */
  error: string | null;
}

const EMPTY: Draft = { text: '', error: null };

/** What you have typed and not sent, per conversation: switching to another one keeps it. */
export class Drafts {
  private drafts = new Map<string, Draft>();
  private suggested = new Set<string>();
  private listeners = new Set<() => void>();

  get = (key: string): Draft => this.drafts.get(key) ?? EMPTY;

  /** Typing also means the last error has been seen. */
  set(key: string, draft: { text: string; error?: string | null }): void {
    this.drafts.set(key, { text: draft.text, error: draft.error ?? null });
    for (const fn of this.listeners) fn();
  }

  /** A message that could not be sent goes back where it was typed, ahead of anything typed since. */
  giveBack(key: string, text: string, error: string): void {
    const since = this.get(key).text;
    this.set(key, { text: since ? `${text}\n\n${since}` : text, error });
  }

  /** Starts a conversation with a suggested message, once. */
  suggest(key: string, text: string): void {
    const id = `${key}\n${text}`;
    if (this.suggested.has(id)) return;
    this.suggested.add(id);
    this.set(key, { text });
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
}

export const drafts = new Drafts();

export function useDraft(key: string, suggestion?: string): [string, (text: string) => void, string | null] {
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(key));
  useEffect(() => {
    if (suggestion) drafts.suggest(key, suggestion);
  }, [key, suggestion]);
  return [draft.text, useCallback((text: string) => drafts.set(key, { text }), [key]), draft.error];
}
