import { memo, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { AgentInfo, ConversationItem, ScreenPrompt, SessionState, SideChat } from '../../shared/api';
import type { SideAnchor } from './SidePanel';
import { AgentCard } from './AgentCard';
import { asker } from './agents';
import { CompactionMarker } from './CompactionMarker';
import { describeTool, summarizeSteps, toTurns, type Turn } from './turns';

type Tool = Extract<ConversationItem, { kind: 'tool' }>;

interface Props {
  items: ConversationItem[];
  state: SessionState;
  sentFromApp: Set<string>;
  onAnswer: (key: string) => void;
  /** Shows the terminal next to the conversation. */
  onShowTerminal: () => void;
  /** A step to scroll to and highlight (e.g. from the audit); `at` makes the same step focusable again. */
  focus?: { id: string; at: number } | null;
  /** Side chats, shown under the messages they reply to. */
  sideChats?: SideChat[];
  /** Ask a side question about a message. */
  onAskSide?: (anchor: SideAnchor) => void;
  onOpenSide?: (chatId: string) => void;
  onOpenAgent?: (agentId: string) => void;
  /** An agent's conversation: who started it. */
  from?: string;
  /** Messages sent to an agent that its transcript doesn't have yet. */
  pending?: PendingMessage[];
}

export interface PendingMessage {
  id: string;
  text: string;
  note: string;
  failed: boolean;
}

const NO_AGENTS: AgentInfo[] = [];

export function Conversation({ items, state, sentFromApp, onAnswer, onShowTerminal, focus, sideChats, onAskSide, onOpenSide, onOpenAgent, from, pending }: Props) {
  const turns = toTurns(items);
  const threads = new Map<string, SideChat[]>();
  for (const c of sideChats ?? []) if (c.anchor.id) threads.set(c.anchor.id, [...(threads.get(c.anchor.id) ?? []), c]);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  // Showing a step leaves the scroll where the step is, instead of following new output.
  if (focus) pinned.current = false;
  const live = state.status === 'busy' || state.status === 'waiting' || state.status === 'starting';

  // Follow new output while you're at the bottom; leave the scroll alone if you've scrolled up to read.
  useEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  });

  return (
    <div
      className="convo"
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
    >
      <div className="thread">
        {turns.length === 0 && state.status !== 'starting' && (
          <div className="empty-thread">
            {state.mode === 'history' ? 'This session has no messages yet.' : 'Send a message to get started.'}
          </div>
        )}
        {turns.map((t, i) => (
          <TurnView
            key={t.id}
            turn={t}
            cwd={state.cwd}
            last={i === turns.length - 1}
            live={live}
            waiting={state.status === 'waiting'}
            fromApp={t.user ? sentFromApp.has(t.user.id) : false}
            focus={focus && t.steps.some((s) => s.id === focus.id) ? focus : null}
            threads={threads}
            onAskSide={onAskSide}
            onOpenSide={onOpenSide}
            agents={t.parts.some((p) => p.kind === 'agents') ? state.agents : NO_AGENTS}
            running={state.mode !== 'history'}
            onOpenAgent={onOpenAgent}
            from={from}
            task={i === 0}
          />
        ))}
        {state.queued.map((q, i) => (
          <div className="u-msg queued" key={`q${i}`}>
            {q}
            <span className="via">queued · sends when Claude is ready</span>
          </div>
        ))}
        {pending?.map((m) => (
          <div className="u-msg queued" key={m.id}>
            {m.text}
            <span className={`via ${m.failed ? 'bad' : ''}`}>{m.note}</span>
          </div>
        ))}
        {state.prompt?.kind === 'menu' && <MenuCard lines={state.prompt.lines} queued={state.queued.length} onKey={onAnswer} onShowTerminal={onShowTerminal} />}
        {state.prompt && state.prompt.kind !== 'menu' && <PromptCard prompt={state.prompt} pendingTool={lastPendingTool(items)} cwd={state.cwd} onAnswer={onAnswer} />}
        {state.status === 'waiting' && !state.prompt && state.mode === 'mirror' && (
          <div className="notice warn">Claude is waiting for an answer in the other terminal.</div>
        )}
        {state.status === 'waiting' && !state.prompt && state.mode !== 'mirror' && (
          <div className="notice warn">Claude is asking you something. Answer it in the terminal view; your messages send after.</div>
        )}
        {state.status === 'busy' && (
          <div className="working">
            <span className="spinner" /> {from ? 'Working…' : 'Claude is working…'}
          </div>
        )}
        {state.status === 'starting' && (
          <div className="working">
            <span className="spinner" /> Starting Claude Code…
          </div>
        )}
      </div>
    </div>
  );
}

const TurnView = memo(function TurnView({
  turn,
  cwd,
  last,
  live,
  waiting,
  fromApp,
  focus,
  threads,
  onAskSide,
  onOpenSide,
  agents,
  running,
  onOpenAgent,
  from,
  task,
}: {
  turn: Turn;
  cwd: string | null;
  last: boolean;
  live: boolean;
  waiting: boolean;
  fromApp: boolean;
  focus: { id: string; at: number } | null;
  threads: Map<string, SideChat[]>;
  onAskSide?: (anchor: SideAnchor) => void;
  onOpenSide?: (chatId: string) => void;
  agents: AgentInfo[];
  running: boolean;
  onOpenAgent?: (agentId: string) => void;
  from?: string;
  /** In an agent's conversation: the message it was started with. */
  task: boolean;
}) {
  if (turn.compaction) return <CompactionMarker notice={turn.compaction} />;
  // The answer can be asked about once it's written: its text is what Claude said after its last step.
  const answerText = turn.answer.flatMap((i) => (i.kind === 'assistant' ? [i.text] : [])).join('\n\n');
  const answerId = turn.answer.findLast((i) => i.kind === 'assistant')?.id ?? null;
  const answerDone = !(last && live);
  return (
    <>
      {turn.user?.from && (
        <div className="agent-task">
          <b>
            {task ? 'Task' : 'Message'} from {from}
          </b>
          <div className="u-text">{turn.user.text}</div>
        </div>
      )}
      {turn.user && !turn.user.from && (
        <div className="msg-wrap user">
          <div className="u-msg">
            <div className="u-text">{turn.user.text}</div>
            {turn.user.images > 0 && <div className="via">{turn.user.images} image(s) attached</div>}
            <span className="via">
              {time(turn.user.ts)} · {fromApp ? (from ? 'Delivered · from Companion' : 'from Companion') : 'typed in the terminal'}
            </span>
          </div>
          {onAskSide && (
            <button className="side-ask" title="Ask on the side" aria-label="Ask on the side" onClick={() => onAskSide({ id: turn.user!.id, role: 'user', text: turn.user!.text })}>
              <ReplyIcon />
            </button>
          )}
          <SideBadges chats={threads.get(turn.user.id)} onOpen={onOpenSide} />
        </div>
      )}
      {turn.cacheMisses.map((n) => (
        <div key={n.id} className={`cache-miss ${n.cacheMiss!.reason}`} title="Judged from the transcript: what changed between this call and the one before it">
          {n.text}
        </div>
      ))}
      {turn.parts.map((p, i) => {
        const end = i === turn.parts.length - 1;
        if (p.kind === 'steps') return <Steps key={i} steps={p.items} cwd={cwd} openByDefault={last && live && end} waiting={last && waiting && end} focus={focus && p.items.some((s) => s.id === focus.id) ? focus : null} />;
        return <AgentCard key={i} tools={p.tools} agents={agents} live={running} focus={focus && p.tools.some((t) => t.id === focus.id) ? focus : null} onOpen={onOpenAgent} />;
      })}
      {turn.answer.length > 0 && (
        <div className="msg-wrap answer">
          {turn.answer.map((item) => (
            <AnswerItem key={item.id} item={item} cwd={cwd} />
          ))}
          {onAskSide && answerId && answerDone && (
            <button className="side-ask" title="Ask on the side" aria-label="Ask on the side" onClick={() => onAskSide({ id: answerId, role: 'assistant', text: answerText })}>
              <ReplyIcon />
            </button>
          )}
          {answerId && <SideBadges chats={threads.get(answerId)} onOpen={onOpenSide} />}
        </div>
      )}
    </>
  );
});

/** A reply arrow, as on a message's thread button in Slack. */
function ReplyIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.5 3.5 2.5 7.5l4 4" />
      <path d="M2.5 7.5h6.5a4.5 4.5 0 0 1 4.5 4.5v.5" />
    </svg>
  );
}

/** Links to the side chats on a message, like a Slack thread's reply count. */
function SideBadges({ chats, onOpen }: { chats: SideChat[] | undefined; onOpen?: (chatId: string) => void }) {
  if (!chats?.length) return null;
  return (
    <div className="side-badges">
      {chats.map((c) => {
        const replies = c.messages.filter((m) => m.role === 'assistant').length;
        return (
          <button key={c.id} className="side-badge" onClick={() => onOpen?.(c.id)} title={c.messages[0]?.text}>
            💬 {c.running ? 'answering…' : `${replies} repl${replies === 1 ? 'y' : 'ies'}`}
          </button>
        );
      })}
    </div>
  );
}

function Steps({
  steps,
  cwd,
  openByDefault,
  waiting,
  focus,
}: {
  steps: ConversationItem[];
  cwd: string | null;
  openByDefault: boolean;
  waiting: boolean;
  focus: { id: string; at: number } | null;
}) {
  const [open, setOpen] = useState(openByDefault);
  useEffect(() => {
    if (openByDefault) setOpen(true);
  }, [openByDefault]);
  useEffect(() => {
    if (focus) setOpen(true);
  }, [focus]);
  const tools = steps.filter((s): s is Tool => s.kind === 'tool');
  let added = 0;
  let removed = 0;
  for (const t of tools) {
    const d = describeTool(t, cwd);
    added += d.added;
    removed += d.removed;
  }
  const n = tools.length || steps.length;
  return (
    <details className="steps" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>
        <b>
          {n} step{n === 1 ? '' : 's'}
        </b>
        {tools.length > 0 && <span> · {summarizeSteps(steps)}</span>}
        <span className="grow" />
        {added > 0 && <span className="stat-add">+{added}</span>}
        {removed > 0 && <span className="stat-del">−{removed}</span>}
      </summary>
      {open && (
        <div className="step-list">
          {steps.map((s, i) => (
            <StepItem key={s.id} item={s} cwd={cwd} waiting={waiting && i === steps.length - 1} focus={focus?.id === s.id ? focus : null} />
          ))}
        </div>
      )}
    </details>
  );
}

function StepItem({ item, cwd, waiting, focus }: { item: ConversationItem; cwd: string | null; waiting: boolean; focus: { id: string; at: number } | null }) {
  if (item.kind === 'assistant') return <div className="narr">{item.text}</div>;
  if (item.kind === 'thinking') return <Thinking text={item.text} />;
  if (item.kind === 'notice') return <div className={`notice ${item.tone}`}>{item.text}</div>;
  if (item.kind === 'tool') return <ToolRow tool={item} cwd={cwd} waiting={waiting} focus={focus} />;
  return null;
}

function Thinking({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="thinking">
      <button className="link" onClick={() => setOpen(!open)}>
        {open ? 'Hide thinking' : 'Show thinking'}
      </button>
      {open && <div className="thinking-text">{text}</div>}
    </div>
  );
}

function ToolRow({ tool, cwd, waiting, focus }: { tool: Tool; cwd: string | null; waiting: boolean; focus: { id: string; at: number } | null }) {
  const d = describeTool(tool, cwd);
  const isEdit = ['Edit', 'MultiEdit', 'Write'].includes(tool.name);
  const [open, setOpen] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focus) return;
    setOpen(true);
    row.current?.scrollIntoView({ block: 'center' });
  }, [focus]);
  const failed = tool.result?.isError;
  const icon = !tool.result ? (waiting ? <span className="wait-dot" /> : <span className="spinner small" />) : failed ? <span className="bad">✕</span> : <span className="ok">✓</span>;
  return (
    <div className={`tool ${focus ? 'focused' : ''}`} ref={row}>
      <button className="step" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="step-icon">{icon}</span>
        <span className="step-main">
          <span className="verb">{d.verb}</span> {d.target && <span className="target">{d.target}</span>}
        </span>
        <span className="res">
          {d.added > 0 && <span className="stat-add">+{d.added}</span>} {d.removed > 0 && <span className="stat-del">−{d.removed}</span>}
          {!tool.result && waiting && <span className="waiting-label">needs you</span>}
          {failed && <span className="bad">failed</span>}
        </span>
      </button>
      {open && (isEdit ? <Diff tool={tool} /> : <ToolDetail tool={tool} />)}
    </div>
  );
}

function Diff({ tool }: { tool: Tool }) {
  const patch = tool.result?.patch;
  if (patch?.length) {
    return (
      <div className="diff">
        {patch.map((h, i) => (
          <div key={i}>
            <div className="h">
              @@ −{h.oldStart} +{h.newStart} @@
            </div>
            {h.lines.map((l, j) => (
              <div key={j} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : ''}>
                {l}
              </div>
            ))}
          </div>
        ))}
      </div>
    );
  }
  const before = typeof tool.input.old_string === 'string' ? tool.input.old_string : '';
  const after = typeof tool.input.new_string === 'string' ? tool.input.new_string : typeof tool.input.content === 'string' ? tool.input.content : '';
  return (
    <div className="diff">
      {before.split('\n').filter(Boolean).map((l, i) => (
        <div key={`d${i}`} className="del">
          -{l}
        </div>
      ))}
      {after.split('\n').slice(0, 200).map((l, i) => (
        <div key={`a${i}`} className="add">
          +{l}
        </div>
      ))}
    </div>
  );
}

function ToolDetail({ tool }: { tool: Tool }) {
  const input =
    tool.name === 'Bash' ? `$ ${String(tool.input.command ?? '')}` : JSON.stringify(tool.input, null, 2).slice(0, 4000);
  return (
    <div className="tool-detail">
      <pre className="cmd">{input}</pre>
      {tool.result && (
        <pre className={`output ${tool.result.isError ? 'error' : ''}`}>
          {tool.result.text || '(no output)'}
          {tool.result.truncated ? '\n… output truncated' : ''}
        </pre>
      )}
    </div>
  );
}

function AnswerItem({ item, cwd }: { item: ConversationItem; cwd: string | null }) {
  if (item.kind === 'assistant')
    return (
      <div className="a-text">
        <Markdown remarkPlugins={[remarkGfm]}>{item.text}</Markdown>
      </div>
    );
  if (item.kind === 'notice') return <div className={`notice ${item.tone}`}>{item.text}</div>;
  if (item.kind === 'tool') return <ToolRow tool={item} cwd={cwd} waiting={false} />;
  return null;
}

const KEYS = { up: '\x1b[A', down: '\x1b[B', enter: '\r', esc: '\x1b' };

/**
 * A dialog Companion can't read, such as the /plugin menu: shown as Claude Code draws it, with
 * the keys it needs. Esc closes any of them.
 */
function MenuCard({ lines, queued, onKey, onShowTerminal }: { lines: string[]; queued: number; onKey: (k: string) => void; onShowTerminal: () => void }) {
  return (
    <div className="approval menu-card">
      <header>
        <b>Claude Code has a menu open</b>
        <span className="muted">Use the keys below, or the terminal</span>
      </header>
      <pre className="menu-screen">{lines.join('\n')}</pre>
      <div className="actions">
        <button className="btn" aria-label="Up" onClick={() => onKey(KEYS.up)}>
          ↑
        </button>
        <button className="btn" aria-label="Down" onClick={() => onKey(KEYS.down)}>
          ↓
        </button>
        <button className="btn primary" onClick={() => onKey(KEYS.enter)}>
          Enter
        </button>
        <button className="btn" onClick={() => onKey(KEYS.esc)}>
          Esc · close
        </button>
        <button className="btn quiet" onClick={onShowTerminal}>
          Open terminal
        </button>
      </div>
      <div className="sync-hint">
        {queued ? `${queued} message${queued > 1 ? 's' : ''} will send once the menu is closed.` : 'Messages you type now send once the menu is closed.'}
      </div>
    </div>
  );
}

/** The dialog on screen, offered here too. Whichever side answers first wins. */
function PromptCard({ prompt, pendingTool, cwd, onAnswer }: { prompt: Exclude<ScreenPrompt, { kind: 'menu' }>; pendingTool: Tool | null; cwd: string | null; onAnswer: (k: string) => void }) {
  if (prompt.kind === 'trust') {
    return (
      <div className="approval">
        <header>
          <b>Trust this folder?</b>
          <span className="muted">{cwd?.replace(/^\/Users\/[^/]+/, '~')}</span>
        </header>
        <div className="why">Claude Code asks once per folder before it reads, edits or runs files there.</div>
        <div className="actions">
          <button className="btn primary" onClick={() => onAnswer('yes')}>
            Yes, I trust this folder
          </button>
          <button className="btn quiet" onClick={() => onAnswer('no')}>
            No, exit
          </button>
        </div>
      </div>
    );
  }
  // An agent's dialog is about the agent's call, never about main's.
  if (prompt.agent) pendingTool = prompt.agent.tool && { kind: 'tool', id: 'prompt', ts: '', toolUseId: '', result: null, ...prompt.agent.tool };
  const d = pendingTool ? describeTool(pendingTool, cwd) : null;
  const command = pendingTool?.name === 'Bash' ? String(pendingTool.input.command ?? '') : null;
  return (
    <div className="approval">
      <header>
        <b>{prompt.kind === 'permission' || prompt.agent ? `${asker(prompt.agent)} wants to ${pendingTool ? verbFor(pendingTool.name) : 'continue'}` : prompt.question}</b>
        {prompt.header && <span className="muted">{prompt.header}</span>}
      </header>
      {!pendingTool && prompt.agent?.shown && <pre className="cmd">{prompt.agent.shown}</pre>}
      {command && <pre className="cmd">$ {command}</pre>}
      {!command && pendingTool && ['Edit', 'MultiEdit', 'Write'].includes(pendingTool.name) && (
        <>
          <div className="why mono">{d?.target}</div>
          <Diff tool={pendingTool} />
        </>
      )}
      {!command && pendingTool && !['Edit', 'MultiEdit', 'Write'].includes(pendingTool.name) && d && (
        <div className="why">
          {d.verb} <span className="mono">{d.target}</span>
        </div>
      )}
      {prompt.kind === 'permission' && pendingTool?.name === 'Bash' && typeof pendingTool.input.description === 'string' && (
        <div className="why">{pendingTool.input.description}</div>
      )}
      <div className="actions">
        {prompt.options.map((o, i) => (
          <button key={o.key} className={`btn ${i === 0 ? 'primary' : i === prompt.options.length - 1 ? 'quiet' : ''}`} onClick={() => onAnswer(o.key)}>
            {o.label}
          </button>
        ))}
      </div>
      <div className="sync-hint">↔ The same prompt is open in the terminal. Answer in either place.</div>
    </div>
  );
}

function verbFor(tool: string): string {
  return tool === 'Bash' ? 'run a command' : tool === 'Write' ? 'create a file' : ['Edit', 'MultiEdit'].includes(tool) ? 'edit a file' : tool === 'WebFetch' ? 'fetch a page' : `use ${tool}`;
}

function lastPendingTool(items: ConversationItem[]): Tool | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'tool') return it.result ? null : it;
    if (it.kind === 'user') return null;
  }
  return null;
}

const time = (ts: string) => (ts ? new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '');
