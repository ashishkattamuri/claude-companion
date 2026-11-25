import { useEffect, useRef, useState } from 'react';
import { useDraft } from './drafts';
import type { SessionState } from '../../shared/api';
import { COLD_WARN_TOKENS, cacheStatus, tokens } from '../../shared/cache';
import { shortModel } from '../../shared/model';

interface Props {
  state: SessionState;
  draft?: string;
  onSend: (text: string) => Promise<string | null>;
  onInterrupt: () => void;
  onCycleMode: () => void;
  onShowTerminal: () => void;
}

const MODE_LABEL: Record<string, string> = {
  default: 'Ask before edits',
  acceptEdits: 'Auto-accept edits',
  plan: 'Plan mode',
  bypassPermissions: 'Bypass permissions',
  auto: 'Auto mode',
  dontAsk: "Don't ask",
  manual: 'Ask before edits',
};

export { shortModel };

export function Composer({ state, draft, onSend, onInterrupt, onCycleMode, onShowTerminal }: Props) {
  const [text, setText] = useDraft(state.sessionId, draft);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const mirror = state.mode === 'mirror';
  const attached = state.mode === 'attached';
  const busy = state.status === 'busy';

  useEffect(() => {
    box.current?.focus();
  }, [draft, state.sessionId]);

  // Grow with the text, up to a limit.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  const submit = async () => {
    if (!text.trim() || mirror) return;
    const err = await onSend(text);
    if (err) setError(err);
    else {
      setText('');
      setError(null);
    }
  };

  const placeholder = mirror
    ? `View only: this is a plain claude in another terminal${state.elsewhere ? ` (${state.elsewhere})` : ''}.`
    : state.mode === 'history'
      ? 'Continue this session…'
      : state.status === 'waiting'
        ? 'Answer above, or type a message to send after…'
        : busy
          ? 'Type to queue a message for when Claude is done…'
          : 'Message Claude…';

  // Switching models drops this chat's cache (each model has its own), unless it has expired anyway.
  const ctx = state.facts.contextTokens ?? 0;
  const modelNote =
    /^\/model(\s|$)/.test(text.trim()) && ctx >= COLD_WARN_TOKENS && cacheStatus(state.facts.cache, Date.now())?.state !== 'expired';

  return (
    <div className="composer">
      {modelNote && (
        <div className="model-note" role="status">
          Switching models processes this chat's ~{tokens(ctx)} tokens again at full price on your next message, since each model has its own cache.
          A hand-off to a fresh session starts small instead.
        </div>
      )}
      {state.blocked && (
        <div className="composer-error" role="alert">
          {state.blocked}{' '}
          <button className="link" onClick={onShowTerminal}>
            Show terminal
          </button>
        </div>
      )}
      {error && (
        <div className="composer-error" role="alert">
          {error}
        </div>
      )}
      <div className={`composer-box ${mirror ? 'disabled' : ''}`}>
        <textarea
          ref={box}
          id={`composer-${state.sessionId}`}
          rows={2}
          value={text}
          disabled={mirror}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            } else if (e.key === 'Escape' && busy) {
              e.preventDefault();
              onInterrupt();
            }
          }}
        />
        <div className="bar">
          <button className="chip" onClick={() => setText(`${text}@`)} disabled={mirror} title="Mention a file">
            @ file
          </button>
          <button className="chip" onClick={() => setText(text || '/')} disabled={mirror} title="Slash command">
            / command
          </button>
          <span className="chip static" title="Model">
            {shortModel(state.facts.model)}
          </span>
          <button
            className="chip mode"
            onClick={onCycleMode}
            disabled={!attached}
            title="Permission mode (Shift+Tab in the terminal)"
          >
            {MODE_LABEL[state.facts.permissionMode ?? 'default'] ?? state.facts.permissionMode}
          </button>
          <span className="spacer" />
          {busy && (
            <button className="stop" onClick={onInterrupt} title="Interrupt (Esc)">
              Stop
            </button>
          )}
          <button className="send" onClick={() => void submit()} disabled={mirror || !text.trim()}>
            {state.mode === 'history' ? 'Continue ↵' : 'Send ↵'}
          </button>
        </div>
      </div>
      <div className="hint">
        {mirror ? (
          <span>
            Updates live as that terminal works. To drive a session from here and from a terminal, start it with <code>claude --bg</code> or
            from Companion.
          </span>
        ) : (
          <>
            <span>Same live session as every attached terminal.</span>
            <span>Esc interrupts · ⇧↵ new line</span>
          </>
        )}
      </div>
    </div>
  );
}
