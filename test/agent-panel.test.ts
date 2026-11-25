import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openAgentTitle, readPanel, titleMatches, unsentText, type Panel } from '../src/main/agent-panel.js';
import { Screen } from '../src/main/screen.js';

/** Screens recorded from Claude Code 2.1.331 and 2.1.332. A leading ~ marks a line drawn dim after its first character. */
const screen = (name: string) =>
  readFileSync(new URL(`./fixtures/screens/${name}.txt`, import.meta.url), 'utf8')
    .split('\n')
    .map((l) => (l.startsWith('~') ? { text: l.slice(1), dim: true } : { text: l, dim: false }));
const panel = (name: string): Panel => readPanel(screen(name))!;
const labels = (p: Panel) => p.rows.map((r) => `${r.selected ? '>' : ''}${r.open ? '*' : ''}${r.main ? 'main' : r.label}`);

describe('readPanel', () => {
  it.each<[string, string, string | null, string[]]>([
    ['two-running', 'parallel-sleep-tick-agents', null, ['*main', 'general-purpose  Alpha count', 'general-purpose  Beta count']],
    ['main-selected', 'parallel-sleep-tick-agents', null, ['>*main', 'general-purpose  Alpha count', 'general-purpose  Beta count']],
    ['agent-selected', 'parallel-sleep-tick-agents', null, ['*main', '>general-purpose  Alpha count', 'general-purpose  Beta count']],
    ['agent-open', 'Alpha count', 'Alpha count', ['main', '>*general-purpose  Alpha count', 'general-purpose  Beta count']],
    ['agent-queued', 'Alpha count', 'Alpha count', ['main', '*general-purpose  Alpha count', 'general-purpose  Beta count']],
    ['relabelled', 'Alpha count', 'Alpha count', ['main', '*general-purpose  Running sleep tick command 2/6', 'general-purpose  Running sleep tick command 3 of 6']],
    ['stopped', 'Alpha count', 'Alpha count', ['main', '*general-purpose  Running sleep tick command 2/6', 'general-purpose  Running sleep tick command 3 of 6']],
    ['same-names', 'same-name-background-agents', null, ['*main', 'general-purpose  Same name', 'general-purpose  Same name']],
    ['waiting', 'same-name-background-agents', null, ['*main', '>general-purpose  waiting on 1 shell · Same name · since 6:49 PM', 'general-purpose  waiting on 1 shell · Same name · since 6:49 PM']],
    ['one-left', 'parallel-background-sleep-agents', null, ['>*main', 'general-purpose  Running 100-second sleep loop']],
    ['no-agents', 'fix-login', null, []],
    ['narrow', 'webhook-retry-background-agents', null, ['*main', 'general-purpose  Quick look at … 6s · ↓ 41.4k tokens', 'general-purpose  Slow']],
    ['tiny', 'webhook-retry-background-agents', null, []],
  ])('%s', (name, title, open, rows) => {
    const p = panel(name);
    expect([p.title, openAgentTitle(p), labels(p)]).toEqual([title, open, rows]);
  });

  it('knows an agent is open from the input when there is no room for the list', () => {
    const rule = '─'.repeat(38);
    const p = readPanel([{ text: `${rule} Alpha count ─`, dim: false }, { text: '❯ Message @general-purpose…', dim: true }, { text: rule, dim: false }])!;
    expect(openAgentTitle(p)).toBe('Alpha count');
  });

  it('knows when the list goes on above or below', () => {
    expect(panel('two-running').more).toEqual({ up: false, down: false });
    expect(panel('nine').more).toEqual({ up: false, down: true });
    const scrolled = panel('nine-scrolled');
    expect(scrolled.more).toEqual({ up: true, down: true });
    expect(labels(scrolled)).toEqual(['*main', ...[3, 4, 5, 6].map((n) => `general-purpose  waiting on 1 shell · Job ${n} · since 6:51 PM`), '>general-purpose  waiting on 1 shell · Job 8 · since 6:51 PM']);
  });

  it('keeps what is above the input box, to tell agents apart by their task', () => {
    expect(panel('agent-open').body).toContain('Run the bash command sleep 12');
  });

  it.each(['permission', 'permission-second', 'tasks-dialog', 'garbled'])('cannot read %s', (name) => {
    expect(readPanel(screen(name))).toBeNull();
  });

  it('cannot read a blank screen', () => {
    expect(readPanel(Array.from({ length: 36 }, () => ({ text: '', dim: false })))).toBeNull();
  });
});

describe('unsentText', () => {
  it.each([
    ['two-running', false],
    ['agent-open', false],
    ['agent-selected', false],
    ['main-draft', true],
    ['agent-draft', true],
    ['one-left', true],
  ])('%s: %s', (name, unsent) => {
    expect(unsentText(panel(name))).toBe(unsent);
  });

  it('sees a draft of several lines', () => {
    const rule = '─'.repeat(60);
    const p = readPanel([`${rule} t ─`, '❯ ', '  second line', rule].map((text) => ({ text, dim: false })))!;
    expect(unsentText(p)).toBe(true);
  });
});

describe('titleMatches', () => {
  it('is the same name, or one cut short', () => {
    expect(titleMatches('Alpha count', 'Alpha count')).toBe(true);
    expect(titleMatches('A very long descri…', 'A very long description of work')).toBe(true);
    expect(titleMatches('Alpha', 'Alpha count')).toBe(false);
    expect(titleMatches('…', 'Alpha count')).toBe(false);
    expect(titleMatches('Alpha  count', 'Alpha count ')).toBe(true);
  });
});

describe('Screen.rows', () => {
  const rows = async (data: string) => {
    const s = new Screen(40, 3);
    s.write(data);
    await new Promise((r) => setTimeout(r, 20));
    return s.rows();
  };
  it('says which input lines are drawn dim', async () => {
    expect(await rows('❯ \x1b[2mMessage @x\x1b[0m\r\n❯ typed\r\n❯ ')).toEqual([
      { text: '❯ Message @x', dim: true },
      { text: '❯ typed', dim: false },
      { text: '❯ ', dim: false },
    ]);
  });
  it('looks past the block cursor on the first character', async () => {
    expect((await rows('❯ \x1b[7mM\x1b[0m\x1b[2message @x\x1b[0m')).at(0)!.dim).toBe(true);
  });
});
