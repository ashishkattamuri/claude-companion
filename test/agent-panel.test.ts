import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { matchApproval, openAgentTitle, readPanel, titleMatches, unsentText, type Panel } from '../src/main/agent-panel.js';
import { detectPrompt, Screen } from '../src/main/screen.js';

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
    ['narrow', 'webhook-retry-background-agents', null, ['*main', 'general-purpose  Quick look at …', 'general-purpose  Slow']],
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

  it.each([
    ['general-purpose  Running t… 1m 22s · ↓ 46.0k tokens', 'general-purpose  Running t…'],
    ['general-purpose  Run t… stopped · 35s · ↓ 46.0k tokens', 'general-purpose  Run t…'],
    ['general-purpose  Wait 30s then go', 'general-purpose  Wait 30s then go'],
    ['general-purpose  Long one 1h 2m 3s · ↓ 1.2M tokens · 1 queued', 'general-purpose  Long one'],
  ])('leaves the time and tokens out of a row: %s', (drawn, label) => {
    const rule = '─'.repeat(30);
    const p = readPanel([`${rule} t ─`, '❯ ', rule, '  ⏺ main', `❯ ◯ ${drawn}`].map((text) => ({ text, dim: false })))!;
    expect(p.rows[1]!.label).toBe(label);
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

describe('approvals from agents', () => {
  const lines = (name: string) => screen(name).map((r) => r.text);
  const pending = (id: string, command: string, type = 'general-purpose') => ({ id, type, name: 'Bash', input: { command } as Record<string, unknown> });

  it('names the type of agent that is asking', () => {
    expect(detectPrompt(lines('permission'))).toMatchObject({ kind: 'permission', header: 'Bash command', agent: { type: 'general-purpose', id: null } });
    expect(detectPrompt(lines('permission-second'))).toMatchObject({ header: 'Bash command', agent: { type: 'general-purpose' } });
  });

  it('finds the header of a long command', () => {
    const long = lines('permission').flatMap((l) => (l.trim() === 'touch alpha.txt' ? Array.from({ length: 25 }, (_, i) => ` echo ${i} \\`) : [l]));
    expect(detectPrompt(long)).toMatchObject({ agent: { type: 'general-purpose' } });
  });

  it('finds the agent by the command on screen', () => {
    const all = [pending('a', 'touch alpha.txt'), pending('b', 'sleep 60 && touch beta.txt')];
    expect(matchApproval(lines('permission'), 'general-purpose', all)?.id).toBe('a');
    expect(matchApproval(lines('permission-second'), 'general-purpose', all)?.id).toBe('b');
  });

  it('finds a wrapped command', () => {
    const wrapped = lines('permission').map((l) => (l.trim() === 'touch alpha.txt' ? ' touch' : l));
    wrapped.splice(wrapped.indexOf(' touch') + 1, 0, '   alpha.txt');
    expect(matchApproval(wrapped, 'general-purpose', [pending('a', 'touch alpha.txt')])?.id).toBe('a');
  });

  const dialog = (header: string, ...body: string[]) => ['─'.repeat(40), ` ${header} · from the general-purpose agent`, '╌'.repeat(40), ...body, '╌'.repeat(40), ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'];

  it('does not take a call for a longer one that contains it (I1)', () => {
    expect(matchApproval(dialog('Bash command', ' npm test && git push --force'), 'general-purpose', [pending('a', 'npm test')])).toBeNull();
  });

  it('does not take one tool’s call for another’s dialog (I1)', () => {
    const grep = { id: 'g', type: 'general-purpose', name: 'Grep', input: { pattern: 'test' } };
    expect(matchApproval(dialog('Tool use', ' db - drop_table latest_users'), 'general-purpose', [grep])).toBeNull();
    expect(matchApproval(dialog('Bash command', ' test'), 'general-purpose', [grep])).toBeNull();
  });

  it('finds a command that is cut short on screen', () => {
    expect(matchApproval(dialog('Bash command', ' npm run build && npm run …'), 'general-purpose', [pending('a', 'npm run build && npm run test:all')])?.id).toBe('a');
    expect(matchApproval(dialog('Bash command', ' npm …'), 'general-purpose', [pending('a', 'npm run build')])).toBeNull();
  });

  it('keeps what the dialog shows, for when the agent is not known', () => {
    expect(detectPrompt(lines('permission'))).toMatchObject({ agent: { shown: 'touch alpha.txt' } });
  });

  it('takes main to be on screen only when its row alone is open', () => {
    const rule = '─'.repeat(30);
    const p = readPanel([`${rule} Alpha ─`, '❯ ', rule, '  ⏺ main', '  ⏺ general-purpose  Alpha'].map((text) => ({ text, dim: false })))!;
    expect(openAgentTitle(p)).toBe('Alpha');
  });

  it('finds an edit by its file', () => {
    const edit = ['─'.repeat(40), ' Edit file · from the general-purpose agent', ' src/webhooks/send.ts', ' Do you want to make this edit to send.ts?', ' ❯ 1. Yes', '   2. No'];
    const call = { id: 'e', type: 'general-purpose', name: 'Edit', input: { file_path: '/repo/src/webhooks/send.ts' } };
    expect(matchApproval(edit, 'general-purpose', [call, pending('a', 'ls')])?.id).toBe('e');
  });

  it.each([
    ['two agents run the same command', [pending('a', 'touch alpha.txt'), pending('b', 'touch alpha.txt')]],
    ['none does', [pending('a', 'npm test')]],
    ['it is another type of agent', [pending('a', 'touch alpha.txt', 'Explore')]],
    ['the command is empty', [pending('a', '')]],
  ])('does not guess when %s', (_n, all) => {
    expect(matchApproval(lines('permission'), 'general-purpose', all)).toBeNull();
  });

  it('looks only at the dialog, not at the chat above it', () => {
    expect(matchApproval(['touch beta.txt', ...lines('permission')], 'general-purpose', [pending('b', 'touch beta.txt')])).toBeNull();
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
