import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentSummary, AgentTracker, type AgentContext } from '../src/main/agents.js';

/** Noon; agent records are written at times relative to it. */
const T0 = Date.parse('2026-11-24T12:00:00Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

let root: string;
let transcript: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'companion-agents-'));
  mkdirSync(join(root, '-repo'));
  transcript = join(root, '-repo', 's1.jsonl');
  writeFileSync(transcript, '');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const dir = () => {
  const d = transcript.replace(/\.jsonl$/, '/subagents');
  mkdirSync(d, { recursive: true });
  return d;
};
let n = 0;
const rec = (s: number, type: string, content: unknown, extra: Record<string, unknown> = {}) => ({ type, uuid: `r${n++}`, timestamp: at(s), isSidechain: true, message: { role: type, content, model: 'claude-haiku-5-5', ...((extra.usage as object) ? { usage: extra.usage } : {}) }, ...extra });
const task = (s: number, text = 'Do the thing') => rec(s, 'user', text);
const bash = (s: number, id: string, command: string) => rec(s, 'assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command } }]);
const result = (s: number, id: string, extra: Record<string, unknown> = {}) => rec(s, 'user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }], extra);
const person = (s: number, text: string) => rec(s, 'user', text, { origin: { kind: 'human' } });

/** Writes an agent; `end` is when its metadata was last written (Claude Code writes it when the agent stops). */
function agent(id: string, records: { timestamp: string }[], meta: Record<string, unknown> | null = {}, end = 0) {
  const path = join(dir(), `agent-${id}.jsonl`);
  writeFileSync(path, records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const last = records.at(-1) ? Date.parse(records.at(-1)!.timestamp) / 1000 : T0 / 1000;
  utimesSync(path, last, last);
  if (!meta) return;
  const metaPath = join(dir(), `agent-${id}.meta.json`);
  writeFileSync(metaPath, JSON.stringify({ agentType: 'general-purpose', description: `Agent ${id}`, toolUseId: `tu-${id}`, spawnDepth: 1, ...meta }));
  utimesSync(metaPath, T0 / 1000 + end, T0 / 1000 + end);
}
const append = (id: string, ...records: object[]) => appendFileSync(join(dir(), `agent-${id}.jsonl`), records.map((r) => `${JSON.stringify(r)}\n`).join(''));
const ctx = (over: Partial<AgentContext> = {}): AgentContext => ({ live: true, startedAt: T0 - 60_000, drivable: true, now: T0 + 20_000, needs: null, ...over });
const tracker = () => new AgentTracker(() => transcript, () => '/repo');
const one = (over: Partial<AgentContext> = {}) => tracker().poll(ctx(over)).agents[0]!;

describe('AgentTracker', () => {
  it('lists agents with their metadata, in the order they started', () => {
    agent('b', [task(5)], { description: 'Second', agentType: 'Explore', parentAgentId: 'a' });
    agent('a', [task(1), rec(2, 'assistant', [{ type: 'text', text: 'hi' }], { usage: { input_tokens: 10, output_tokens: 5 } })], { description: 'First' });
    expect(tracker().poll(ctx()).agents).toMatchObject([
      { id: 'a', parentId: null, name: 'First', type: 'general-purpose', toolUseId: 'tu-a', tokens: 15, startedAt: at(1) },
      { id: 'b', parentId: 'a', name: 'Second', type: 'Explore', toolUseId: 'tu-b' },
    ]);
  });

  it('has no agents when the session has none', () => {
    expect(tracker().poll(ctx()).agents).toEqual([]);
  });

  const background = [task(0), bash(1, 'tu', 'npm run watch'), result(2, 'tu', { toolUseResult: { backgroundTaskId: 'b1' } })];
  it.each<[string, { timestamp: string }[], Record<string, unknown>, number, Partial<AgentContext>, string]>([
    ['working', [task(0)], {}, 0, {}, 'running'],
    ['reported back', [task(0)], { finished: true }, 1, {}, 'finished'],
    ['reported back, own background work open', background, { finished: true }, 3, {}, 'waiting'],
    ['working again after finishing', [task(0), person(10, 'more')], { finished: true }, 3, {}, 'running'],
    ['stopped', [task(0)], { stoppedByUser: true }, 3, {}, 'stopped'],
    ['stopped with background work open', background, { stoppedByUser: true, finished: true }, 3, {}, 'stopped'],
    ['revived after being stopped', [task(0), person(10, 'go on')], { stoppedByUser: true, revivedAt: T0 + 9000 }, 3, {}, 'running'],
    ['waiting for an approval', [task(0)], {}, 0, { needs: 'x' }, 'needs'],
    ['never finished, session gone', [task(0)], {}, 0, { live: false }, 'ended'],
    ['never finished, session restarted since', [task(0)], {}, 0, { startedAt: T0 + 5000 }, 'ended'],
    ['finished with background work open, session gone', background, { finished: true }, 3, { live: false }, 'finished'],
  ])('status: %s', (_name, records, meta, end, over, status) => {
    agent('x', records, meta, end);
    expect(one(over).status).toBe(status);
  });

  it('says what an agent is doing', () => {
    agent('x', [task(0), bash(1, 't1', 'npm test')]);
    const t = tracker();
    expect(t.poll(ctx()).agents[0]!.activity).toBe('Running npm test');
    append('x', result(2, 't1'));
    expect(t.poll(ctx()).agents[0]!.activity).toBe('Thinking');
  });

  it('says how much background work an agent waits on', () => {
    agent('x', background, { finished: true }, 3);
    expect(one().activity).toBe('Waiting on 1 background task');
  });

  it('keeps times: started at the first record, ended when it stopped', () => {
    agent('x', [task(1), bash(2, 't', 'ls')], { finished: true }, 9);
    expect(one()).toMatchObject({ startedAt: at(1), endedAt: at(9) });
    agent('y', [task(3)]);
    expect(tracker().poll(ctx()).agents.find((a) => a.id === 'y')!.endedAt).toBeNull();
  });

  it.each<[string, Record<string, unknown>, Partial<AgentContext>, string | null]>([
    ['running', {}, {}, null],
    ['just finished', { finished: true }, { now: T0 + 29_000 }, null],
    ['finished a while ago', { finished: true }, { now: T0 + 31_000 }, 'This agent has finished. Ask main about its result.'],
    ['stopped a while ago', { stoppedByUser: true }, { now: T0 + 31_000 }, 'This agent was stopped. Ask main about it.'],
    ['session gone', {}, { live: false }, "This agent isn't running any more."],
    ['nested', { parentAgentId: 'p' }, {}, 'Only its parent agent can be messaged.'],
    ['not drivable', {}, { drivable: false }, "View only: this session isn't running in Companion."],
  ])('read-only: %s', (_name, meta, over, reason) => {
    agent('x', [task(0)], meta, 0);
    expect(one(over).readOnly).toBe(reason);
  });

  it('shows an agent before its metadata is readable, and names it once it is', () => {
    agent('x', [task(0)], null);
    const t = tracker();
    const unnamed = { name: 'Agent', status: 'running', readOnly: "Claude Code hasn't named this agent yet." };
    expect(t.poll(ctx()).agents).toMatchObject([unnamed]);
    writeFileSync(join(dir(), 'agent-x.meta.json'), '{"agentTy');
    expect(t.poll(ctx()).agents).toMatchObject([unnamed]);
    writeFileSync(join(dir(), 'agent-x.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Look around', toolUseId: 'tu' }));
    utimesSync(join(dir(), 'agent-x.meta.json'), T0 / 1000, T0 / 1000);
    expect(t.poll(ctx()).agents).toMatchObject([{ name: 'Look around', type: 'Explore', readOnly: null }]);
  });

  it('falls back to the type for an agent without a description', () => {
    agent('x', [task(0)], { description: '' });
    expect(one().name).toBe('general-purpose');
  });

  it('reads agents that were already over only when they are opened', () => {
    agent('x', [task(0), bash(1, 't', 'ls')], { finished: true }, 3);
    const t = tracker();
    t.poll(ctx({ live: false }));
    expect(t.itemCount('x')).toBe(0);
    expect(t.open('x').map((i) => i.kind)).toEqual(['user', 'tool']);
    expect(t.itemCount('x')).toBe(2);
  });

  it('reports new items for an open agent only', () => {
    agent('x', [task(0)]);
    agent('y', [task(0)]);
    const t = tracker();
    t.poll(ctx());
    t.open('x');
    append('x', bash(1, 't', 'ls'));
    append('y', bash(1, 't', 'ls'));
    expect([...t.poll(ctx()).changed].map(([id, items]) => [id, items.length])).toEqual([['x', 1]]);
    t.close('x');
    append('x', result(2, 't'));
    expect(t.poll(ctx()).changed.size).toBe(0);
  });

  it('follows the agents when the session moves to a worktree folder, without repeating items', () => {
    agent('x', [task(0)]);
    const t = tracker();
    t.poll(ctx());
    t.open('x');
    mkdirSync(join(root, '-wt'));
    renameSync(join(root, '-repo', 's1'), join(root, '-wt', 's1'));
    expect(t.poll(ctx()).agents).toHaveLength(1);
    renameSync(transcript, join(root, '-wt', 's1.jsonl'));
    transcript = join(root, '-wt', 's1.jsonl');
    append('x', bash(1, 't', 'ls'));
    t.poll(ctx());
    expect(t.open('x').map((i) => i.kind)).toEqual(['user', 'tool']);
  });

  it('knows which of an agent\'s calls are still running', () => {
    agent('x', [task(0), bash(1, 't1', 'ls'), result(2, 't1'), bash(3, 't2', 'touch a.txt')], { agentType: 'Explore' });
    const t = tracker();
    t.poll(ctx());
    expect(t.pending()).toEqual([{ id: 'x', type: 'Explore', name: 'Bash', input: { command: 'touch a.txt' } }]);
  });

  it('finds a message a person typed, after a point in the conversation', () => {
    agent('x', [task(0, 'use jitter'), person(1, 'use   jitter\nplease')]);
    const t = tracker();
    t.poll(ctx());
    expect(t.hasMessage('x', 'use jitter please', 0)).toBe(true);
    expect(t.hasMessage('x', 'use jitter', 0)).toBe(false);
    expect(t.hasMessage('x', 'use jitter please', 2)).toBe(false);
  });
});

describe('agentSummary', () => {
  it('counts working agents from their files alone', () => {
    agent('a', [task(0)]);
    agent('b', [task(0)], { finished: true }, 1);
    agent('c', [task(-100)]);
    expect(agentSummary(transcript, true, T0 - 60_000)).toEqual({ working: 1 });
    expect(agentSummary(transcript, false, null)).toEqual({ working: 0 });
  });
  it('is null for a session without agents', () => {
    expect(agentSummary(transcript, true, null)).toBeNull();
  });
});
