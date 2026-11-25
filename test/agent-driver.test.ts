import { describe, expect, it } from 'vitest';
import { AgentDriver, type Target, type Terminal } from '../src/main/agent-driver.js';
import type { Panel } from '../src/main/agent-panel.js';

const MAIN = -1;
interface FakeAgent {
  name: string;
  task: string;
  /** What its row reads, when not its name. */
  label?: string;
}

/** Claude Code's panel as observed: arrow keys, Enter and x act on what is selected; everything else is typed. */
class FakePanel implements Terminal {
  open = MAIN;
  selected: number | null = null;
  input = '';
  hint = false;
  dialog = false;
  readable = true;
  ignoreDowns = 0;
  /** Reads right after a key that find a half-drawn screen. */
  redraw = 0;
  private redrawing = 0;
  /** Reads before a key shows on screen. */
  lag = 0;
  sent: [string, string][] = [];
  stopped: string[] = [];
  keys: string[] = [];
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
      return this.drawn;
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
      rows: [
        { label: 'main', main: true, open: this.open === MAIN, selected: this.selected === MAIN },
        ...shown.map(({ a, i }) => ({ label: `general-purpose  ${a.label ?? a.name}`, main: false, open: this.open === i, selected: this.selected === i })),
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
      if (this.selected === null) this.input = 'recalled from history';
      else this.selected = this.selected === MAIN ? null : this.selected - 1;
    } else if (data === '\r') {
      if (this.selected !== null) this.open = this.selected;
      else if (this.input) {
        this.sent.push([this.open === MAIN ? 'main' : this.agents[this.open]!.task, this.input]);
        this.input = '';
      }
    } else if (data === 'x' && this.selected !== null && this.selected !== MAIN) this.stopped.push(this.agents[this.selected]!.task);
    else this.input += data;
  }
}

const named = (...names: string[]): FakeAgent[] => names.map((name) => ({ name, task: `${name} task` }));
const target = (p: FakePanel, i: number): Target => ({
  name: p.agents[i]!.name,
  task: p.agents[i]!.task,
  siblings: p.agents.filter((_, j) => j !== i).map(({ name, task }) => ({ name, task })),
});
const driver = (p: FakePanel) => new AgentDriver(p, { timeoutMs: 10_000, stepMs: 120 });
const pasted = (p: FakePanel) => p.keys.filter((k) => k.startsWith('\x1b[200~'));
const DONE = { ok: true, leftOn: null };

describe('AgentDriver.send', () => {
  it.each<[string, (p: FakePanel) => void]>([
    ['from main', () => {}],
    ['when the first Down is ignored', (p) => void (p.ignoreDowns = 1)],
    ['when keys show late', (p) => void (p.lag = 2)],
    ['when the screen is half drawn after each key', (p) => void (p.redraw = 2)],
    ['when a row is already selected', (p) => void (p.selected = 1)],
    ['over suggested text', (p) => void (p.hint = true)],
  ])('delivers to the named agent and returns to main: %s', async (_n, set) => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    set(p);
    expect(await driver(p).send(target(p, 1), 'use jitter')).toEqual(DONE);
    expect(p.sent).toEqual([['Beta task', 'use jitter']]);
    expect([p.open, p.selected, p.input]).toEqual([MAIN, null, '']);
  });

  it('reaches an agent further down a long list', async () => {
    const p = new FakePanel(named(...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `Job ${n}`)));
    expect(await driver(p).send(target(p, 7), 'hi')).toEqual(DONE);
    expect(p.sent).toEqual([['Job 8 task', 'hi']]);
  });

  it('tells Job 1 from Job 10', async () => {
    const p = new FakePanel(named(...[10, 1, 2].map((n) => `Job ${n}`)));
    await driver(p).send(target(p, 1), 'hi');
    expect(p.sent).toEqual([['Job 1 task', 'hi']]);
  });

  it('finds an agent whose row shows what it is doing instead of its name', async () => {
    const p = new FakePanel([{ name: 'Alpha', task: 'A', label: 'Running tests 2/6' }, { name: 'Beta', task: 'B', label: 'Reading files' }, { name: 'Gamma', task: 'C', label: 'Reading files' }]);
    expect(await driver(p).send(target(p, 2), 'hi')).toEqual(DONE);
    expect(p.sent).toEqual([['C', 'hi']]);
  });

  it('puts back the agent that was open before', async () => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    p.open = 0;
    expect(await driver(p).send(target(p, 1), 'hi')).toEqual(DONE);
    expect(p.sent).toEqual([['Beta task', 'hi']]);
    expect(p.open).toBe(0);
  });

  it('sends straight away when the agent is already open', async () => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    p.open = 1;
    expect(await driver(p).send(target(p, 1), 'hi')).toEqual(DONE);
    expect(p.sent).toEqual([['Beta task', 'hi']]);
    expect(p.open).toBe(1);
  });

  it('sends several lines as one message', async () => {
    const p = new FakePanel(named('Alpha'));
    await driver(p).send(target(p, 0), 'one\ntwo');
    expect(p.sent).toEqual([['Alpha task', 'one\ntwo']]);
    expect(pasted(p)).toEqual(['\x1b[200~one\ntwo\x1b[201~']);
  });

  it.each<[string, string, (p: FakePanel) => void, string]>([
    ['unsent text', 'hi', (p) => void (p.input = 'half a thought'), "There's unsent text in the terminal."],
    ['a dialog', 'hi', (p) => void (p.dialog = true), 'Claude Code is showing a dialog.'],
    ['an unreadable screen', 'hi', (p) => void (p.readable = false), "Can't read Claude Code's screen."],
    ['a slash command', ' /compact', () => {}, "Commands can't be sent to an agent."],
    ['a shell command', '!ls', () => {}, "Commands can't be sent to an agent."],
  ])('refuses with %s, touching nothing', async (_n, text, set, error) => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    set(p);
    expect(await driver(p).send(target(p, 1), text)).toEqual({ ok: false, error, leftOn: null });
    expect(p.keys).toEqual([]);
  });

  it('refuses when the agent is not in the list, and returns to main', async () => {
    const p = new FakePanel(named('Alpha'));
    const gone = { name: 'Beta', task: 'Beta task', siblings: [{ name: 'Alpha', task: 'Alpha task' }] };
    expect(await driver(p).send(gone, 'hi')).toEqual({ ok: false, error: 'Claude Code no longer lists this agent.', leftOn: null });
    expect([p.open, p.selected, p.sent.length, pasted(p).length]).toEqual([MAIN, null, 0, 0]);
  });

  it('refuses when two agents have the same name and task', async () => {
    const p = new FakePanel([{ name: 'Same', task: 'Do it' }, { name: 'Same', task: 'Do it' }]);
    expect(await driver(p).send(target(p, 1), 'hi')).toEqual({ ok: false, error: "Two agents look the same here, so this wasn't sent.", leftOn: null });
    expect(p.keys).toEqual([]);
  });

  it('refuses when a same-named agent’s task differs only past what is compared', async () => {
    const same = 'Review the webhook sender and everything that calls it, very carefully, file ';
    const p = new FakePanel([{ name: 'Same', task: `${same}one` }, { name: 'Same', task: `${same}two` }]);
    expect(await driver(p).send(target(p, 1), 'hi')).toMatchObject({ ok: false });
    expect(p.sent).toEqual([]);
  });

  it('tells same-named agents apart by their task', async () => {
    const p = new FakePanel([{ name: 'Same', task: 'Review `src/a.ts` for bugs in the retry loop and report' }, { name: 'Same', task: 'Review `src/b.ts` for bugs in the retry loop and report' }]);
    expect(await driver(p).send(target(p, 1), 'hi')).toEqual(DONE);
    expect(p.sent).toEqual([[p.agents[1]!.task, 'hi']]);
  });

  it.each<[string, (p: FakePanel) => void]>([
    ['another terminal switches the view', (p) => void (p.open = 0)],
    ['the agent leaves the list', (p) => void ((p.agents = [p.agents[0]!]), (p.open = MAIN))],
    ['someone starts typing', (p) => void (p.input = 'wait')],
    ['a dialog opens', (p) => void (p.dialog = true)],
  ])('does not type when, once it is open, %s', async (_n, change) => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    let opened = false;
    p.before = (data) => {
      if (data === '\r' && p.selected === 1) opened = true;
    };
    const read = p.read.bind(p);
    let reads = 0;
    p.read = () => {
      // The read that confirms the agent is open has happened; change things before the next one.
      if (opened && ++reads === 2) change(p);
      return read();
    };
    expect(await driver(p).send(target(p, 1), 'hi')).toMatchObject({ ok: false });
    expect([p.sent.length, pasted(p).length]).toEqual([0, 0]);
  });

  it('does not submit when the view switches after typing', async () => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    p.before = (data) => {
      if (data.startsWith('\x1b[200~')) p.open = 0;
    };
    expect(await driver(p).send(target(p, 1), 'hi')).toMatchObject({ ok: false, error: "The terminal switched away before this was sent. It's still in the terminal's input." });
    expect(p.sent).toEqual([]);
  });

  it('gives up when the panel never responds, and says where the terminal was left', async () => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    p.open = 0;
    p.ignoreDowns = Infinity;
    expect(await driver(p).send(target(p, 1), 'hi')).toEqual({ ok: false, error: "Couldn't reach this agent in the terminal.", leftOn: null });
    expect(p.sent).toEqual([]);
  });

  it('says which agent the terminal was left on when it cannot go back', async () => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    p.before = (data) => {
      if (data.startsWith('\x1b[200~')) p.ignoreDowns = Infinity;
    };
    expect(await driver(p).send(target(p, 1), 'hi')).toEqual({ ok: true, leftOn: 'Beta' });
    expect(p.sent).toEqual([['Beta task', 'hi']]);
  });
});

describe('AgentDriver.stop', () => {
  it('stops the agent and no other, then returns to main', async () => {
    const p = new FakePanel(named('Alpha', 'Beta', 'Gamma'));
    expect(await driver(p).stop(target(p, 1))).toEqual(DONE);
    expect(p.stopped).toEqual(['Beta task']);
    expect(p.keys.filter((k) => k === 'x')).toHaveLength(1);
    expect([p.open, p.selected, p.input]).toEqual([MAIN, null, '']);
  });

  it('stops an agent that is already open, leaving it open', async () => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    p.open = 1;
    expect(await driver(p).stop(target(p, 1))).toEqual(DONE);
    expect([p.stopped, p.open, p.input]).toEqual([['Beta task'], 1, '']);
  });

  it('keeps unsent text in the terminal', async () => {
    const p = new FakePanel(named('Alpha'));
    p.input = 'half a thought';
    expect(await driver(p).stop(target(p, 0))).toEqual(DONE);
    expect([p.stopped, p.input]).toEqual([['Alpha task'], 'half a thought']);
  });
});

describe('AgentDriver.toMain', () => {
  it.each<[string, (p: FakePanel) => void]>([
    ['an agent is open', (p) => void (p.open = 1)],
    ['an agent is open and selected', (p) => void ((p.open = 1), (p.selected = 1))],
    ['main is open with a row selected', (p) => void (p.selected = 1)],
    ['keys show late', (p) => void ((p.open = 1), (p.lag = 2))],
    ['main is open already', () => {}],
  ])('shows main with the input focused: %s', async (_n, set) => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    set(p);
    expect(await driver(p).toMain()).toEqual(DONE);
    expect([p.open, p.selected, p.input]).toEqual([MAIN, null, '']);
  });

  it('presses nothing when main is already open', async () => {
    const p = new FakePanel(named('Alpha'));
    await driver(p).toMain();
    expect(p.keys).toEqual([]);
  });

  it('says which agent is open when it cannot get back', async () => {
    const p = new FakePanel(named('Alpha'));
    p.open = 0;
    p.ignoreDowns = Infinity;
    expect(await driver(p).toMain()).toMatchObject({ ok: false, leftOn: 'Alpha' });
  });
});
