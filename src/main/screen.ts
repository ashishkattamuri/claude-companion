import xtermHeadless from '@xterm/headless';
import { dialogBlock } from './agent-panel.js';
import type { ScreenPrompt } from '../shared/api.js';

const { Terminal } = xtermHeadless;

/**
 * A terminal emulator with no display, fed the same bytes as the visible terminal. Claude Code
 * draws with cursor movement, so reading its dialogs needs the rendered screen, not the raw stream.
 */
export class Screen {
  private term: InstanceType<typeof Terminal>;

  constructor(cols: number, rows: number) {
    this.term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
  }

  write(data: string): void {
    this.term.write(data);
  }

  resize(cols: number, rows: number): void {
    this.term.resize(cols, rows);
  }

  lines(): string[] {
    const buf = this.term.buffer.active;
    const out: string[] = [];
    for (let i = 0; i < this.term.rows; i++) out.push(buf.getLine(buf.viewportY + i)?.translateToString(true) ?? '');
    return out;
  }

  /** The lines, and whether what follows the first two columns (the input's "❯ ") is drawn dim, as hints are. */
  rows(): { text: string; dim: boolean }[] {
    const buf = this.term.buffer.active;
    const out: { text: string; dim: boolean }[] = [];
    for (let i = 0; i < this.term.rows; i++) {
      const line = buf.getLine(buf.viewportY + i);
      // The block cursor sits on the first character, drawn inverse instead of dim.
      const at = line?.getCell(2)?.isInverse() ? 3 : 2;
      out.push({ text: line?.translateToString(true) ?? '', dim: !!line?.getCell(at)?.isDim() });
    }
    return out;
  }

  dispose(): void {
    this.term.dispose();
  }
}

const OPTION = /^\s*(❯)?\s*(\d+)\.\s+(.+?)\s*$/;
/** An option's indented description line, or a separator line. */
const BETWEEN_OPTIONS = /^(\s{3,}\S|\s*─+\s*$)/;

/**
 * Recognises the dialogs Claude Code shows at the bottom of the screen, so the UI can offer the
 * same choices. Answers are sent back as the keys a person would press.
 */
export function detectPrompt(lines: string[]): ScreenPrompt | null {
  const text = lines.join('\n');

  if (/trust this folder/i.test(text) && /No, exit/.test(text)) {
    const yesSelected = lines.some((l) => /❯\s*Yes, I trust this folder/.test(l));
    return { kind: 'trust', question: 'Do you trust the files in this folder?', options: [], yesSelected };
  }

  // Numbered menus: tool permissions, plan approval, questions Claude asks.
  let end = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (OPTION.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  if (end === -1) return null;
  // Walk up through options numbered down to 1. Questions Claude asks put a description under
  // each option and a separator before the last one, so those lines may sit between options.
  const options: { key: string; label: string; selected: boolean }[] = [];
  let start = end;
  for (let i = end; i >= 0; i--) {
    const m = lines[i]!.match(OPTION);
    if (m) {
      if (options.length && Number(m[2]) !== Number(options[0]!.key) - 1) return null;
      options.unshift({ key: m[2]!, label: m[3]!, selected: !!m[1] });
      start = i;
      if (m[2] === '1') break;
    } else if (!BETWEEN_OPTIONS.test(lines[i]!) || start - i > 2) {
      return null;
    }
  }
  if (options.length < 2 || options[0]!.key !== '1') return null;

  // The question is the nearest non-empty line above the options.
  let q = start - 1;
  while (q >= 0 && !lines[q]!.trim()) q--;
  const question = q >= 0 ? lines[q]!.trim() : '';
  const { header, agentType } = findHeader(lines, q);
  const agent = agentType ? { type: agentType, id: null, name: null, tool: null, shown: dialogBlock(lines) } : null;
  const kind = /proceed\?/i.test(question) ? 'permission' : 'choice';
  return { kind, question, options, header, agent };
}

/**
 * A dialog we can't read (e.g. the /plugin menu), as drawn: the visible lines without blank
 * margins or runs of blank lines, so the window can show it while it waits for keys.
 */
export function menuPrompt(lines: string[]): ScreenPrompt {
  const out: string[] = [];
  for (const l of lines.map((x) => x.trimEnd())) if (l || (out.length && out.at(-1))) out.push(l);
  while (out.length && !out.at(-1)) out.pop();
  return { kind: 'menu', lines: out.slice(-40) };
}

/**
 * The dialog title Claude Code draws above a permission prompt, e.g. "Bash command", and the type of
 * agent asking when it isn't main: "Bash command · from the general-purpose agent        1 of 2".
 */
function findHeader(lines: string[], from: number): { header: string | null; agentType: string | null } {
  for (let i = from - 1; i >= Math.max(0, from - 60); i--) {
    const m = lines[i]!.trim().match(/^(Bash command|Edit file|Create file|Write file|Read file|Fetch|Web search|Tool use|Use skill|.* tool)(?: · from the (.+?) agent)?(?:\s+\d+ of \d+)?$/i);
    if (m) return { header: m[1]!, agentType: m[2] ?? null };
    if (/^─{10,}/.test(lines[i]!.trim())) break;
  }
  return { header: null, agentType: null };
}
