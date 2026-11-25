import { describe, expect, it } from 'vitest';
import { AgentDriver, submit, type Target } from '../src/main/agent-driver.js';
import { FakePanel, MAIN, type FakeAgent } from './helpers/fake-panel.js';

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
    ['when Enter is taken as part of the paste', (p) => void (p.swallowEnters = 1)],
    ['when a row is already selected', (p) => void (p.selected = 1)],
    ['over suggested text', (p) => void (p.hint = true)],
  ])('delivers to the named agent and returns to main: %s', async (_n, set) => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    set(p);
    expect(await driver(p).send(target(p, 1), 'use jitter')).toEqual(DONE);
    expect(p.sent).toEqual([['Beta task', 'use jitter']]);
    expect([p.open, p.selected, p.input]).toEqual([MAIN, null, '']);
  });

  it('says so when Enter never submits it', async () => {
    const p = new FakePanel(named('Alpha'));
    p.swallowEnters = Infinity;
    expect(await driver(p).send(target(p, 0), 'hi')).toMatchObject({ ok: false, error: "It was typed but not sent. It's still in the terminal's input." });
    expect(p.sent).toEqual([]);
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

  it('is not fooled by rows that keep changing', async () => {
    const p = new FakePanel([{ name: 'Alpha', task: 'A', label: 'Running step' }, { name: 'Beta', task: 'B', label: 'Running step' }]);
    p.ticking = true;
    expect(await driver(p).send(target(p, 1), 'hi')).toEqual(DONE);
    expect(p.sent).toEqual([['B', 'hi']]);
    expect(await driver(p).stop(target(p, 0))).toEqual(DONE);
    expect(p.stopped).toEqual(['A']);
  });

  it('presses nothing twice when rows change before a key has shown', async () => {
    const p = new FakePanel(named('Job 1', 'Job 2', 'Job 3', 'Job 4'));
    Object.assign(p, { ticking: true, lag: 2 });
    expect(await driver(p).send(target(p, 2), 'hi')).toEqual(DONE);
    expect(p.sent).toEqual([['Job 3 task', 'hi']]);
    expect([p.open, p.selected, p.input]).toEqual([MAIN, null, '']);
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
    expect(await driver(p).send(target(p, 1), text)).toMatchObject({ ok: false, error, leftOn: null });
    expect(p.keys).toEqual([]);
  });

  it('refuses when the agent is not in the list, and returns to main', async () => {
    const p = new FakePanel(named('Alpha'));
    const gone = { name: 'Beta', task: 'Beta task', siblings: [{ name: 'Alpha', task: 'Alpha task' }] };
    expect(await driver(p).send(gone, 'hi')).toMatchObject({ ok: false, error: 'Claude Code no longer lists this agent.', leftOn: null });
    expect([p.open, p.selected, p.sent.length, pasted(p).length]).toEqual([MAIN, null, 0, 0]);
  });

  it('refuses when two agents have the same name and task', async () => {
    const p = new FakePanel([{ name: 'Same', task: 'Do it' }, { name: 'Same', task: 'Do it' }]);
    expect(await driver(p).send(target(p, 1), 'hi')).toMatchObject({ ok: false, error: "Two agents look the same here, so this wasn't sent.", leftOn: null });
    expect(p.keys).toEqual([]);
  });

  it('refuses when a same-named agent’s task differs only past what is compared', async () => {
    const same = 'Review the webhook sender and everything that calls it, very carefully, file ';
    const p = new FakePanel([{ name: 'Same', task: `${same}one` }, { name: 'Same', task: `${same}two` }]);
    expect(await driver(p).send(target(p, 1), 'hi')).toMatchObject({ ok: false });
    expect(p.sent).toEqual([]);
  });

  it('refuses a same-named agent whose task is not known', async () => {
    const p = new FakePanel([{ name: 'Same', task: 'One thing' }, { name: 'Same', task: 'Another thing' }]);
    expect(await driver(p).send({ name: 'Same', task: '', siblings: [{ name: 'Same', task: 'One thing' }] }, 'hi')).toMatchObject({ ok: false });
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
    expect(await driver(p).send(target(p, 1), 'hi')).toMatchObject({ ok: false, error: "Couldn't reach this agent in the terminal.", leftOn: null });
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

describe('same-named agents (C1)', () => {
  const same = (...tasks: string[]): FakeAgent[] => tasks.map((task) => ({ name: 'Same', task }));

  it.each([
    ['one task begins like the other', 'Run the tests', 'Run the tests in packages/api and fix them'],
    ['the other way round', 'Run the tests in packages/api and fix them', 'Run the tests'],
  ])('refuses when %s', async (_n, a, b) => {
    const p = new FakePanel(same(b, a));
    expect(await driver(p).send(target(p, 1), 'hi')).toMatchObject({ ok: false });
    expect(await driver(p).stop(target(p, 1))).toMatchObject({ ok: false });
    expect([p.sent, p.stopped]).toEqual([[], []]);
  });

  it('goes by the task it was given, not by what its conversation quotes', async () => {
    const p = new FakePanel([{ name: 'Same', task: 'Review the output of: check the logs for errors' }, { name: 'Same', task: 'check the logs for errors' }]);
    expect(await driver(p).send(target(p, 1), 'hi')).toEqual(DONE);
    expect(p.sent).toEqual([['check the logs for errors', 'hi']]);
  });
});

describe('what a failed send leaves behind (C3)', () => {
  it.each<[string, (p: FakePanel) => void]>([
    ['a dialog opens', (p) => void (p.dialog = true)],
    ['the screen cannot be read', (p) => void (p.readable = false)],
    ['the view switches', (p) => void (p.open = 0)],
  ])('says the text is still in the terminal when, after typing, %s', async (_n, change) => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    p.before = (d) => void (d.startsWith('\x1b[200~') && change(p));
    const r = await driver(p).send(target(p, 1), 'hi');
    expect(r).toMatchObject({ ok: false, typed: true });
    expect((r as { error: string }).error).toContain("still in the terminal's input");
    expect(p.sent).toEqual([]);
  });

  it('does not say so when nothing was typed', async () => {
    const p = new FakePanel(named('Alpha'));
    p.input = 'half a thought';
    expect(await driver(p).send(target(p, 0), 'hi')).toMatchObject({ ok: false, typed: false });
  });
});

describe('AgentDriver.stop', () => {
  it('stops the agent and no other, then returns to main', async () => {
    const p = new FakePanel(named('Alpha', 'Beta', 'Gamma'));
    expect(await driver(p).stop(target(p, 1))).toEqual(DONE);
    expect(p.stopped).toEqual(['Beta task']);
    expect(p.keys.filter((k) => k === '\x1b')).toHaveLength(1);
    expect([p.open, p.selected, p.input]).toEqual([MAIN, null, '']);
  });

  it('stops an agent that is already open, leaving it open', async () => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    p.open = 1;
    expect(await driver(p).stop(target(p, 1))).toEqual(DONE);
    expect([p.stopped, p.open, p.input]).toEqual([['Beta task'], 1, '']);
  });

  it('refuses with unsent text in the terminal, touching nothing', async () => {
    const p = new FakePanel(named('Alpha'));
    p.input = 'half a thought';
    expect(await driver(p).stop(target(p, 0))).toMatchObject({ ok: false, error: "There's unsent text in the terminal.", leftOn: null });
    expect([p.stopped, p.keys]).toEqual([[], []]);
  });

  it.each<[string, (p: FakePanel) => void]>([
    ['another terminal switches the view', (p) => void (p.open = 0)],
    ['another terminal goes back to main', (p) => void (p.open = MAIN)],
  ])('stops nothing when, at the last moment, %s', async (_n, change) => {
    const p = new FakePanel(named('Alpha', 'Beta'));
    p.before = (d) => void (d === '\x1b[A' && p.open === 1 && change(p));
    expect(await driver(p).stop(target(p, 1))).toMatchObject({ ok: false });
    expect(p.stopped).toEqual([]);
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

  it('tries again when an Up is ignored (I6)', async () => {
    const p = new FakePanel(named('Alpha'));
    p.selected = 0;
    p.ignoreUps = 1;
    expect(await driver(p).toMain()).toEqual(DONE);
    expect([p.selected, p.input]).toEqual([null, '']);
  });

  it('is not done while a row is still selected (I6)', async () => {
    const p = new FakePanel(named('Alpha'));
    p.selected = MAIN;
    p.ignoreUps = Infinity;
    expect(await driver(p).toMain()).toMatchObject({ ok: false });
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

describe('submit', () => {
  it('does not press Enter when the conversation is no longer the right one (C2)', async () => {
    const p = new FakePanel(named('Alpha'));
    p.before = (d) => void (d.startsWith('\x1b[200~') && (p.open = 0));
    expect(await submit(p, 'for main', () => p.open === MAIN)).toBe(false);
    expect([p.sent, p.keys.includes('\r')]).toEqual([[], false]);
  });

  it('does not press Enter again once it is no longer the right one (C2)', async () => {
    const p = new FakePanel(named('Alpha'));
    p.swallowEnters = 1;
    p.before = (d) => void (d === '\r' && (p.open = 0));
    expect(await submit(p, 'for main', () => p.open === MAIN)).toBe(false);
    expect(p.sent).toEqual([]);
  });

  it('does not press Enter again on a screen that has become unreadable (C2)', async () => {
    const p = new FakePanel([]);
    p.swallowEnters = 1;
    let reads = 0;
    const read = p.read.bind(p);
    p.read = () => (p.keys.includes('\r') && ++reads > 2 ? null : read());
    expect(await submit(p, 'hello', () => true)).toBe(false);
    expect(p.keys.filter((k) => k === '\r')).toHaveLength(1);
  });

  it('submits once when Enter works', async () => {
    const p = new FakePanel([]);
    expect(await submit(p, 'one\ntwo', () => true)).toBe(true);
    expect(p.sent).toEqual([['main', 'one\ntwo']]);
    expect(p.keys).toEqual(['\x1b[200~one\ntwo\x1b[201~', '\r']);
  });

  it('presses Enter again when the first was taken as part of the paste', async () => {
    const p = new FakePanel([]);
    p.swallowEnters = 1;
    expect(await submit(p, 'hello', () => true)).toBe(true);
    expect(p.sent).toEqual([['main', 'hello']]);
  });

  it('presses Enter once on a screen it cannot read', async () => {
    const p = new FakePanel([]);
    p.readable = false;
    expect(await submit(p, 'hello', () => true)).toBe(true);
    expect(p.keys).toEqual(['\x1b[200~hello\x1b[201~', '\r']);
  });

  it('does not submit what someone else has typed since', async () => {
    const p = new FakePanel([]);
    p.before = (d) => void (d === '\r' && setTimeout(() => (p.input = 'their draft')));
    p.wait = () => new Promise((r) => setTimeout(r, 1));
    await submit(p, 'hello', () => true);
    expect(p.keys.filter((k) => k === '\r')).toHaveLength(1);
  });

  it('stops when a dialog opens', async () => {
    const p = new FakePanel([]);
    p.swallowEnters = 1;
    p.before = (d) => void (d === '\r' && (p.dialog = true));
    await submit(p, 'hello', () => true);
    expect(p.keys.filter((k) => k === '\r')).toHaveLength(1);
  });
});
