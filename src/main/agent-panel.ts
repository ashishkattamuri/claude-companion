/**
 * Reads Claude Code's agent panel from the rendered screen: which agent is open in the terminal,
 * what is in the input box, and the list under it that arrow keys move through.
 */

export interface PanelRow {
  /** As drawn, without the time and tokens: "general-purpose  Retry logic". Changes as the agent works. */
  label: string;
  main: boolean;
  /** Its conversation is the one on screen. */
  open: boolean;
  /** The arrow keys are on it. */
  selected: boolean;
}

export interface Panel {
  /** On the line above the input: the open agent's description, or the session's name. */
  title: string;
  input: string;
  /** The input holds placeholder or suggested text, not something typed. */
  hint: boolean;
  rows: PanelRow[];
  /** The list continues beyond what is drawn. */
  more: { up: boolean; down: boolean };
  /** Everything above the input box. */
  body: string;
}

/** Short in a narrow terminal, where the title takes most of the line. */
const RULE = /^─{2,}/;
const PLAIN_RULE = /^─{10,}\s*$/;
const ROW = /^([❯ ])\s+([⏺◯])\s+(.*)$/;
/** A row's time and tokens; in a narrow terminal only a space sets them apart. */
const TALLY = /\s+(?:stopped · )?(?:\d+[hm] )*\d+s · ↓.*$/;
const MAIN = /^main(\s+↑ \d+ more)?\s*$/;
/** A long draft is drawn over several lines. */
const MAX_INPUT_LINES = 12;

/** null when the input box isn't on screen (a dialog, a menu, or a screen we don't know). */
export function readPanel(rows: { text: string; dim: boolean }[]): Panel | null {
  for (let top = rows.length - 2; top >= 0; top--) {
    if (!RULE.test(rows[top]!.text) || !/^❯/.test(rows[top + 1]!.text)) continue;
    let bottom = top + 2;
    while (bottom < rows.length && bottom <= top + MAX_INPUT_LINES && !PLAIN_RULE.test(rows[bottom]!.text)) bottom++;
    if (!PLAIN_RULE.test(rows[bottom]?.text ?? '')) return null;
    const below = rows.slice(bottom + 1).map((r) => r.text);
    const input = rows.slice(top + 1, bottom).map((r) => r.text);
    return {
      title: rows[top]!.text.trim().replace(/^─+/, '').replace(/─+$/, '').trim(),
      input: [input[0]!.slice(1), ...input.slice(1)].map((l) => l.trim()).join('\n').trim(),
      hint: rows[top + 1]!.dim && input.length === 1,
      rows: below.flatMap((l) => {
        const m = l.match(ROW);
        if (!m) return [];
        return [{ label: m[3]!.trim().split(/\s{3,}/)[0]!.replace(TALLY, ''), main: MAIN.test(m[3]!), open: m[2] === '⏺', selected: m[1] === '❯' }];
      }),
      more: { up: below.some((l) => /↑ \d+ more/.test(l)), down: below.some((l) => /^\s*↓ \d+ more/.test(l)) },
      body: rows
        .slice(0, top)
        .map((r) => r.text)
        .join('\n'),
    };
  }
  return null;
}

/** The agent open in the terminal; null while it shows main. */
export function openAgentTitle(p: Panel): string | null {
  // In a short terminal the list isn't drawn; the input still says whom it would message.
  if (!p.rows.length) return p.hint && p.input.startsWith('Message @') ? p.title : null;
  const open = p.rows.filter((r) => r.open);
  return open.length === 1 && open[0]!.main ? null : p.title;
}

/** Whether a title on screen, possibly cut short, is this agent's description. */
export function titleMatches(title: string, name: string): boolean {
  const t = squash(title);
  const n = squash(name);
  if (t === n) return true;
  const cut = t.match(/^(.{4,})…$/)?.[1];
  return cut !== undefined && n.startsWith(cut.trim());
}

/** Someone has typed into the terminal's input without sending it. */
export function unsentText(p: Panel): boolean {
  return p.input !== '' && !p.hint;
}

/** A call an agent made that has no result yet. */
export interface PendingCall {
  id: string;
  type: string;
  name: string;
  input: Record<string, unknown>;
}

const AGENT_HEADER = /^\s*(.+?) · from the (.+?) agent\b/;
const BLOCK = /^\s*╌{5,}/;
/** The calls each kind of dialog asks about. Others show too little to tell whose call they are. */
const DIALOG_TOOLS: Record<string, string[]> = {
  'bash command': ['Bash'],
  'edit file': ['Edit', 'MultiEdit'],
  'create file': ['Write'],
  'write file': ['Write'],
  'read file': ['Read'],
  fetch: ['WebFetch'],
};
/** Enough of a cut-short command to go by. */
const MIN_CUT = 12;

/** What an agent's dialog shows of the call it asks about: the block between dashed lines, or all of it. */
export function dialogBlock(screen: string[]): string | null {
  const header = screen.findLastIndex((l) => AGENT_HEADER.test(l));
  if (header < 0) return null;
  const rest = screen.slice(header + 1);
  const top = rest.findIndex((l) => BLOCK.test(l));
  const bottom = top < 0 ? -1 : rest.findIndex((l, i) => i > top && BLOCK.test(l));
  const question = rest.findIndex((l) => /^\s*(❯\s*)?1\. /.test(l)) - 1;
  const block = bottom > 0 ? rest.slice(top + 1, bottom) : rest.slice(0, Math.max(0, question));
  return block.map((l) => l.trim()).filter(Boolean).join('\n') || null;
}

/** The agent behind the dialog on screen: the only one of its type whose waiting call is the one shown. */
export function matchApproval(screen: string[], type: string, pending: PendingCall[]): PendingCall | null {
  const header = screen.findLast((l) => AGENT_HEADER.test(l))?.match(AGENT_HEADER)?.[1]?.toLowerCase();
  const tools = DIALOG_TOOLS[header ?? ''];
  const block = dialogBlock(screen);
  if (!tools || !block) return null;
  const matches = pending.filter((c) => c.type === type && tools.includes(c.name) && shows(block, c));
  return new Set(matches.map((c) => c.id)).size === 1 ? matches.at(-1)! : null;
}

function shows(block: string, call: PendingCall): boolean {
  if (call.name === 'Bash') {
    const shown = squeeze(block);
    const command = squeeze(String(call.input.command ?? ''));
    if (!shown.endsWith('…')) return command !== '' && shown === command;
    const cut = shown.slice(0, -1);
    return cut.length >= MIN_CUT && command.startsWith(cut);
  }
  const words = block.split(/\s+/);
  if (call.name === 'WebFetch') return words.includes(String(call.input.url ?? ''));
  const file = String(call.input.file_path ?? '').split('/').at(-1)!;
  return file !== '' && words.some((w) => w.split('/').at(-1)!.replace(/[?:]$/, '') === file);
}

const squeeze = (s: string) => s.replace(/\s+/g, '');
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
