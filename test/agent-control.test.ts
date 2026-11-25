import { beforeEach, describe, expect, it } from 'vitest';
import { AgentControl } from '../src/main/agent-control.js';
import { submit } from '../src/main/agent-driver.js';
import type { AgentInfo } from '../src/shared/api.js';
import { FakePanel, MAIN } from './helpers/fake-panel.js';

const NOW = Date.parse('2026-11-24T12:00:00Z');
const info = (id: string, name: string, over: Partial<AgentInfo> = {}): AgentInfo => ({ id, parentId: null, name, type: 'general-purpose', status: 'running', activity: '', startedAt: null, endedAt: null, tokens: null, toolUseId: null, readOnly: null, ...over });

let panel: FakePanel;
let agents: AgentInfo[];
/** Messages in each transcript, by agent id or "main". */
let landed: Record<string, string[]>;
let control: AgentControl;
let typed: string[];
let startedAt: number | null;
beforeEach(() => {
  panel = new FakePanel([
    { name: 'Retry logic', task: 'retry task' },
    { name: 'Check docs', task: 'docs task' },
  ]);
  agents = [info('a', 'Retry logic'), info('b', 'Check docs')];
  landed = { main: [], a: [], b: [] };
  typed = [];
  startedAt = null;
  control = new AgentControl({
    terminal: panel,
    agents: () => agents,
    task: (id) => (id === 'a' ? 'retry task' : 'docs task'),
    counts: () => new Map(Object.entries(landed).map(([k, v]) => [k, v.length])),
    reached: (where, text, since) => (landed[where] ?? []).slice(since).includes(text),
    now: () => NOW,
    startedAt: () => startedAt,
    changed: () => {},
  });
});
/** What SessionChannel does to send main a message. */
const typeInMain = async () => {
  typed.push('hello main');
  await submit(panel, 'hello main', control.mainIsUp);
};

describe('main guard', () => {
  it('types straight away when main is on screen', async () => {
    expect(await control.inMain(typeInMain)).toBe(true);
    expect(panel.sent).toEqual([['main', 'hello main']]);
    expect(panel.keys).toHaveLength(2);
  });

  it('brings main back first when an agent is on screen', async () => {
    panel.open = 0;
    expect(await control.inMain(typeInMain)).toBe(true);
    expect(panel.sent).toEqual([['main', 'hello main']]);
  });

  it('types nothing when main cannot be reached, and says which agent is in the way', async () => {
    panel.open = 0;
    panel.ignoreDowns = Infinity;
    expect(await control.inMain(typeInMain)).toBe(false);
    expect(typed).toEqual([]);
    expect(control.blocked).toBe('The terminal is on "Retry logic". Switch it back to main to continue.');
  });

  it('is not blocked any more once main is back', async () => {
    panel.open = 0;
    panel.ignoreDowns = Infinity;
    await control.inMain(typeInMain);
    panel.open = MAIN;
    expect(await control.inMain(typeInMain)).toBe(true);
    expect(control.blocked).toBeNull();
  });

  it('types nothing while agents are about and the screen cannot be read', async () => {
    panel.readable = false;
    expect(await control.inMain(typeInMain)).toBe(false);
    expect(control.blocked).toBe("Can't read Claude Code's screen, and this could reach an agent instead of main. Use the terminal.");
  });

  it.each<[string, () => void]>([
    ['the session has no agents', () => (agents = [])],
    ['it was restarted since its agents stopped', () => ((agents = [info('a', 'Retry logic', { status: 'ended', endedAt: '2026-11-24T11:58:00Z' })]), (startedAt = NOW - 60_000))],
    ['its agents ended long ago', () => (agents = [info('a', 'Retry logic', { status: 'finished', endedAt: '2026-11-24T11:00:00Z' })])],
  ])('gets out of the way on an unreadable screen when %s', async (_n, set) => {
    set();
    panel.readable = false;
    expect(await control.inMain(typeInMain)).toBe(true);
    expect(typed).toEqual(['hello main']);
  });

  it.each<[string, () => void]>([
    ['is garbled by a bigger terminal', () => void ((panel.readable = false), (panel.readableOnceFit = true))],
    ['has no room for the list', () => void (panel.cramped = true)],
  ])('asks for a screen it can read when this one %s, and puts it back', async (_n, set) => {
    panel.open = 0;
    set();
    expect(await control.inMain(typeInMain)).toBe(true);
    expect(panel.sent).toEqual([['main', 'hello main']]);
    expect([panel.fits, panel.restored]).toEqual([1, 1]);
  });

  it('takes an agent’s name above the input to mean it is open, when the list never shows', async () => {
    panel.open = 0;
    panel.cramped = true;
    panel.fit = () => {};
    expect(await control.inMain(typeInMain)).toBe(false);
    expect(typed).toEqual([]);
    expect(control.blocked).toContain('Retry logic');
  });

  it('leaves the size alone when the screen reads fine', async () => {
    await control.inMain(typeInMain);
    await control.send('b', 'hi');
    expect(panel.fits).toBe(0);
  });

  it('presses no keys of its own when the session has no agents', async () => {
    agents = [];
    await control.inMain(async () => panel.write('\x1b'));
    expect(panel.keys).toEqual(['\x1b']);
  });

  it('gives keys back to the input before an interrupt when a row is selected', async () => {
    panel.selected = 0;
    await control.inMain(async () => panel.write('\x1b'));
    expect(panel.selected).toBeNull();
    expect(panel.keys.at(-1)).toBe('\x1b');
  });

  it('waits for a message to an agent, then types in main', async () => {
    const agent = control.send('b', 'use jitter');
    const main = control.inMain(typeInMain);
    expect(control.busy).toBe(true);
    expect([(await agent).ok, await main]).toEqual([true, true]);
    expect(panel.sent).toEqual([
      ['docs task', 'use jitter'],
      ['main', 'hello main'],
    ]);
    expect(control.busy).toBe(false);
  });

  it.each<[string, () => void]>([
    ['main is open', () => {}],
    ['an agent is open', () => void (panel.open = 0)],
  ])('never adds to unsent text when %s (C3)', async (_n, set) => {
    set();
    panel.input = 'for alpha only';
    expect(await control.inMain(typeInMain)).toBe(false);
    expect([typed, panel.sent]).toEqual([[], []]);
    expect(control.blocked).toBe("There's unsent text in the terminal.");
    control.check();
    expect(control.blocked).not.toBeNull();
    panel.input = '';
    panel.open = MAIN;
    control.check();
    expect(control.blocked).toBeNull();
  });

  it('still interrupts main over unsent text', async () => {
    panel.input = 'half a thought';
    expect(await control.inMain(async () => panel.write('\x1b'), { typing: false })).toBe(true);
    expect(panel.stopped).toEqual(['main']);
  });

  it('does not hand main what a failed message to an agent left in the terminal (C3)', async () => {
    let once = true;
    panel.before = (d) => {
      if (!d.startsWith('\x1b[200~') || !once) return;
      once = false;
      panel.open = 0;
    };
    const agent = control.send('b', 'for docs only');
    const main = control.inMain(typeInMain);
    expect([(await agent).ok, await main]).toEqual([false, false]);
    expect(panel.sent).toEqual([]);
  });

  it('does not submit main’s message when another terminal switches to an agent while it is typed (C2)', async () => {
    panel.before = (d) => void (d.startsWith('\x1b[200~') && (panel.open = 0));
    await control.inMain(typeInMain);
    expect(panel.sent).toEqual([]);
  });

  it('carries on after something it ran threw', async () => {
    await expect(control.inMain(async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await control.inMain(typeInMain)).toBe(true);
  });
});

describe('messages to agents', () => {
  const statuses = () => control.messages.map((m) => [m.agentId, m.text, m.status, m.error]);

  it('is delivered only once it shows in the agent’s transcript', async () => {
    const sending = control.send('b', 'use jitter');
    expect(statuses()).toEqual([['b', 'use jitter', 'opening', null]]);
    expect(await sending).toMatchObject({ ok: true });
    expect(statuses()).toEqual([['b', 'use jitter', 'queued', null]]);
    control.check();
    expect(statuses()).toEqual([['b', 'use jitter', 'queued', null]]);
    landed.b!.push('use jitter');
    control.check();
    expect(statuses()).toEqual([['b', 'use jitter', 'delivered', null]]);
  });

  it('is delivered as soon as it shows there, while the terminal is still being put back', async () => {
    let seen: unknown;
    panel.before = (d) => {
      if (d !== '\x1b[A' || !panel.sent.length || seen) return;
      landed.b!.push('use jitter');
      control.check();
      seen = statuses();
    };
    await control.send('b', 'use jitter');
    expect(seen).toEqual([['b', 'use jitter', 'delivered', null]]);
    expect(statuses()).toEqual(seen);
  });

  it('does not take an earlier identical message for this one', async () => {
    landed.b!.push('ok');
    await control.send('b', 'ok');
    control.check();
    expect(statuses()).toEqual([['b', 'ok', 'queued', null]]);
  });

  it.each([
    ['main', 'main'],
    ['a', '"Retry logic"'],
  ])('says so when it reached %s instead', async (where, name) => {
    await control.send('b', 'use jitter');
    landed[where]!.push('use jitter');
    control.check();
    expect(statuses()).toEqual([['b', 'use jitter', 'failed', `This reached ${name} instead.`]]);
  });

  it('does not call it misdelivered when the same text was sent there on purpose (I4)', async () => {
    await control.send('a', 'continue');
    await control.send('b', 'continue');
    landed.b!.push('continue');
    control.check();
    expect(control.messages.map((m) => [m.agentId, m.status])).toEqual([['a', 'queued'], ['b', 'delivered']]);
    control.sentToMain('ok');
    await control.send('a', 'ok');
    landed.main!.push('ok');
    control.check();
    expect(control.messages.at(-1)).toMatchObject({ agentId: 'a', status: 'queued' });
  });

  it('matches two equal messages to two records', async () => {
    await control.send('b', 'ok');
    landed.b!.push('ok');
    control.check();
    await control.send('b', 'ok');
    control.check();
    expect(control.messages.map((m) => m.status)).toEqual(['delivered', 'queued']);
  });

  it('leaves no message behind when it could not be sent', async () => {
    panel.input = 'half a thought';
    expect(await control.send('b', 'use jitter')).toEqual({ ok: false, error: "There's unsent text in the terminal." });
    expect(control.messages).toEqual([]);
  });

  it('refuses an agent that can only be read, with its reason', async () => {
    agents[1] = info('b', 'Check docs', { readOnly: 'This agent has finished. Ask main about its result.' });
    expect(await control.send('b', 'hi')).toEqual({ ok: false, error: 'This agent has finished. Ask main about its result.' });
    expect(await control.send('nobody', 'hi')).toEqual({ ok: false, error: 'This agent is gone.' });
    expect(await control.send('a', '  ')).toEqual({ ok: false, error: 'Nothing to send.' });
    expect(panel.keys).toEqual([]);
  });

  it('says when the terminal was left on the agent', async () => {
    panel.before = (d) => void (d.startsWith('\x1b[200~') && (panel.ignoreDowns = Infinity));
    expect(await control.send('b', 'hi')).toMatchObject({ ok: true });
    expect(control.blocked).toBe('The terminal is still on "Check docs".');
  });

  it('is not held up by an identical agent from long ago', async () => {
    agents.push(info('old', 'Check docs', { status: 'finished', endedAt: '2026-11-24T10:00:00Z', readOnly: 'x' }));
    expect(await control.send('b', 'hi')).toMatchObject({ ok: true });
  });

  it('stops saying where the terminal was left once it is back on main', async () => {
    panel.before = (d) => void (d.startsWith('\x1b[200~') && (panel.ignoreDowns = Infinity));
    await control.send('b', 'hi');
    control.check();
    expect(control.blocked).not.toBeNull();
    panel.open = MAIN;
    control.check();
    expect(control.blocked).toBeNull();
  });

  it('reaches an agent through a screen that had to be made readable', async () => {
    Object.assign(panel, { readable: false, readableOnceFit: true });
    expect(await control.send('b', 'hi')).toMatchObject({ ok: true });
    expect(panel.sent).toEqual([['docs task', 'hi']]);
    expect(panel.restored).toBe(1);
  });

  it('waits a moment for a terminal that was just attached', async () => {
    panel.readable = false;
    let waits = 0;
    panel.wait = async () => void (++waits === 10 && (panel.readable = true));
    expect(await control.send('b', 'hi')).toMatchObject({ ok: true });
  });
});

describe('stopping an agent', () => {
  it('stops it', async () => {
    expect(await control.stop('b')).toEqual({ ok: true, value: undefined });
    expect(panel.stopped).toEqual(['docs task']);
  });
  it('does nothing to one that finished while it was waiting its turn', async () => {
    const first = control.send('a', 'hi');
    const stop = control.stop('b');
    agents[1] = info('b', 'Check docs', { status: 'finished' });
    await first;
    expect(await stop).toEqual({ ok: false, error: "This agent isn't working." });
    expect(panel.stopped).toEqual([]);
  });

  it('does nothing to one that is not at work', async () => {
    agents[1] = info('b', 'Check docs', { status: 'waiting' });
    expect(await control.stop('b')).toEqual({ ok: false, error: "This agent isn't working." });
    expect(panel.keys).toEqual([]);
  });
});
