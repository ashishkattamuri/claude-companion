import type { Terminal } from '../../src/main/agent-driver.js';
import type { Panel } from '../../src/main/agent-panel.js';

export const MAIN = -1;
export interface FakeAgent {
  name: string;
  task: string;
  /** What its row reads, when not its name. */
  label?: string;
}

/** Claude Code's panel as observed: arrow keys and Enter act on what is selected, x on a
 * selected agent that isn't open, Esc on what is open; everything else is typed. */
export class FakePanel implements Terminal {
  open = MAIN;
  selected: number | null = null;
  input = '';
  hint = false;
  dialog = false;
  readable = true;
  /** No room for the list. */
  cramped = false;
  /** Asked for a screen it can read, and put back after. */
  fits = 0;
  restored = 0;
  fit = () => void (this.fits++, (this.cramped = false), (this.readable ||= this.readableOnceFit));
  restore = () => void this.restored++;
  readableOnceFit = false;
  ignoreDowns = 0;
  ignoreUps = 0;
  /** Enters taken as part of the paste before them, as Claude Code does while it is starting up. */
  swallowEnters = 0;
  /** Reads right after a key that find a half-drawn screen. */
  redraw = 0;
  private redrawing = 0;
  /** Reads before a key shows on screen. */
  lag = 0;
  sent: [string, string][] = [];
  stopped: string[] = [];
  keys: string[] = [];
  /** Rows say something new every time they are drawn. */
  ticking = false;
  private draws = 0;
  before: (data: string, p: FakePanel) => void = () => {};
  private drawn: Panel | null = null;
  private stale = 0;
  constructor(public agents: FakeAgent[]) {}

  dialogOpen = () => this.dialog;
  wait = async () => {};
  read(): Panel | null {
    if (!this.readable || this.redrawing-- > 0) return null;
    if (this.stale > 0 && this.drawn) {
      this.stale--;
      if (!this.ticking) return this.drawn;
      return { ...this.drawn, rows: this.drawn.rows.map((r) => (r.main ? r : { ...r, label: `${r.label} ${this.draws++}` })) };
    }
    return (this.drawn = this.draw());
  }
  private draw(): Panel {
    const top = Math.max(0, Math.min((this.selected ?? 0) - 4, this.agents.length - 5));
    const shown = this.agents.map((a, i) => ({ a, i })).slice(top, top + 5);
    return {
      title: this.open === MAIN ? 'session-name' : this.agents[this.open]!.name,
      input: this.input || (this.hint ? 'Try this' : ''),
      hint: !this.input && this.hint,
      rows: this.cramped ? [] : [
        { label: 'main', main: true, open: this.open === MAIN, selected: this.selected === MAIN },
        ...shown.map(({ a, i }) => ({ label: `general-purpose  ${a.label ?? a.name}${this.ticking ? ` ${this.draws++}` : ''}`, main: false, open: this.open === i, selected: this.selected === i })),
      ],
      more: { up: top > 0, down: top + 5 < this.agents.length },
      body: this.open === MAIN ? 'main chat' : `› From main\n❯ ${this.agents[this.open]!.task.replace(/(.{30})/g, '$1\n  ').replace(/`/g, '')}`,
    };
  }
  write(data: string): void {
    this.before(data, this);
    this.keys.push(data);
    this.stale = this.lag;
    this.redrawing = this.redraw;
    const paste = data.match(/^\x1b\[200~([\s\S]*)\x1b\[201~$/)?.[1];
    if (paste !== undefined) {
      this.input += paste;
      this.selected = null;
    } else if (data === '\x1b[B') {
      if (this.ignoreDowns-- > 0) return;
      this.selected = this.selected === null ? this.open : Math.min(this.selected + 1, this.agents.length - 1);
    } else if (data === '\x1b[A') {
      if (this.ignoreUps-- > 0) return;
      if (this.selected === null) this.input = 'recalled from history';
      else this.selected = this.selected === MAIN ? null : this.selected - 1;
    } else if (data === '\r') {
      if (this.selected !== null) this.open = this.selected;
      else if (this.input && this.swallowEnters-- > 0) this.input += '\n';
      else if (this.input) {
        this.sent.push([this.open === MAIN ? 'main' : this.agents[this.open]!.task, this.input.trimEnd()]);
        this.input = '';
      }
    } else if (data === '\x1b') {
      // From the list it only leaves the list; otherwise it stops the conversation on screen.
      if (this.selected !== null) this.selected = null;
      else this.stopped.push(this.open === MAIN ? 'main' : this.agents[this.open]!.task);
    } else if (data === 'x' && this.selected !== null && this.selected !== MAIN && this.selected !== this.open) this.stopped.push(this.agents[this.selected]!.task);
    else this.input += data;
  }
}
