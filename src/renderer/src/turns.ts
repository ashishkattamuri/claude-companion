import type { ConversationItem } from '../../shared/api.js';

export { describeTool, patchStats, type ToolView } from '../../shared/tools.js';

type Tool = Extract<ConversationItem, { kind: 'tool' }>;
type User = Extract<ConversationItem, { kind: 'user' }>;
type Notice = Extract<ConversationItem, { kind: 'notice' }>;

/** A stretch of a turn's steps, or the agents started between two of them. */
export type TurnPart = { kind: 'steps'; items: ConversationItem[] } | { kind: 'agents'; tools: Tool[] };

export interface Turn {
  id: string;
  user: User | null;
  /** Narration, thinking, tool calls and notices up to the last tool call: shown as "N steps". */
  steps: ConversationItem[];
  /** The same steps, with the agents it started set apart. */
  parts: TurnPart[];
  /** What Claude said after its last tool call: the answer, shown in full. */
  answer: ConversationItem[];
  /** Calls in this turn that missed the prompt cache: shown under your message, not folded into the steps. */
  cacheMisses: Notice[];
  /** A compaction stands on its own between turns, where it happened. */
  compaction?: Notice;
}

/** Splits a conversation at each message you sent, and around each compaction. */
export function toTurns(items: ConversationItem[]): Turn[] {
  const turns: Turn[] = [];
  let body: ConversationItem[] = [];
  let user: User | null = null;
  const close = () => {
    if (!user && !body.length) return;
    const cacheMisses = body.filter((i): i is Notice => i.kind === 'notice' && !!i.cacheMiss);
    body = body.filter((i) => !(i.kind === 'notice' && i.cacheMiss));
    const lastTool = body.map((i) => i.kind).lastIndexOf('tool');
    const steps = lastTool >= 0 ? body.slice(0, lastTool + 1) : body.filter((i) => i.kind === 'thinking');
    turns.push({
      id: user?.id ?? body[0]!.id,
      user,
      steps,
      parts: toParts(steps),
      answer: lastTool >= 0 ? body.slice(lastTool + 1) : body.filter((i) => i.kind !== 'thinking'),
      cacheMisses,
    });
  };
  for (const item of items) {
    if (item.kind === 'notice' && item.compaction) {
      close();
      turns.push({ id: item.id, user: null, steps: [], parts: [], answer: [], cacheMisses: [], compaction: item });
      user = null;
      body = [];
    } else if (item.kind === 'user') {
      close();
      user = item;
      body = [];
    } else {
      body.push(item);
    }
  }
  close();
  return turns;
}

/** Claude Code's tool for starting an agent; older versions call it Task. */
export const startsAgent = (i: ConversationItem): i is Tool => i.kind === 'tool' && (i.name === 'Agent' || i.name === 'Task');

function toParts(steps: ConversationItem[]): TurnPart[] {
  const parts: TurnPart[] = [];
  for (const item of steps) {
    let last = parts.at(-1);
    if (startsAgent(item)) {
      const before = parts.at(-2);
      // Thinking between two launches doesn't split the card: it goes ahead of it.
      if (last?.kind === 'steps' && before?.kind === 'agents' && last.items.every((i) => i.kind === 'thinking')) {
        parts.splice(-2, 2, last, before);
        last = before;
      }
      if (last?.kind === 'agents') last.tools.push(item);
      else parts.push({ kind: 'agents', tools: [item] });
    } else if (last?.kind === 'steps') last.items.push(item);
    else parts.push({ kind: 'steps', items: [item] });
  }
  return parts;
}

/** "read 3 files, edited 2, ran 4 commands" for a collapsed step group. */
export function summarizeSteps(steps: ConversationItem[]): string {
  const tools = steps.filter((s): s is Tool => s.kind === 'tool' && !startsAgent(s));
  const count = (names: string[]) => tools.filter((t) => names.includes(t.name)).length;
  const parts: string[] = [];
  const read = count(['Read']);
  const edited = count(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
  const ran = count(['Bash']);
  const searched = count(['Grep', 'Glob', 'WebSearch', 'WebFetch', 'mcp__companion__search_earlier_conversation']);
  const chats = count(['mcp__companion__start_new_chat']);
  // Looking up deferred tools is plumbing, not a step worth naming.
  const plumbing = count(['ToolSearch']);
  if (read) parts.push(`read ${read} file${read > 1 ? 's' : ''}`);
  if (edited) parts.push(`changed ${edited} file${edited > 1 ? 's' : ''}`);
  if (ran) parts.push(`ran ${ran} command${ran > 1 ? 's' : ''}`);
  if (searched) parts.push(`searched ${searched}×`);
  if (chats) parts.push(chats > 1 ? `opened ${chats} new chats` : 'opened a new chat');
  const other = tools.length - read - edited - ran - searched - chats - plumbing;
  if (other) parts.push(`${other} other`);
  return parts.join(', ');
}
