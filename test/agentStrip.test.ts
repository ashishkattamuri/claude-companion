import { describe, expect, it } from 'vitest';
import { ConversationParser } from '../src/adapter/conversation.js';
import { agentCounts, agentsLabel, asker, cardAgents, elapsed, stripAgents } from '../src/renderer/src/agents.js';
import { summarizeSteps, toTurns } from '../src/renderer/src/turns.js';
import type { AgentInfo, AgentStatus } from '../src/shared/api.js';

const agent = (id: string, status: AgentStatus, over: Partial<AgentInfo> = {}): AgentInfo => ({
  id, parentId: null, name: id, type: 'general-purpose', status, activity: '', startedAt: '2026-11-24T12:00:00Z', endedAt: null, tokens: null, toolUseId: `tu-${id}`, readOnly: null, ...over,
});
const ids = (l: AgentInfo[]) => l.map((a) => a.id);

describe('stripAgents', () => {
  const at = '2026-11-24T12:10:00Z';
  it('keeps agents that are working, waiting or need you', () => {
    expect(ids(stripAgents([agent('a', 'running'), agent('b', 'waiting', { endedAt: '2026-11-24T12:00:00Z' }), agent('c', 'needs')], at, null))).toEqual(['a', 'b', 'c']);
  });
  it('keeps agents that stopped since your last message, and drops older ones', () => {
    const list = [agent('old', 'finished', { endedAt: '2026-11-24T12:05:00Z' }), agent('new', 'finished', { endedAt: '2026-11-24T12:11:00Z' }), agent('cut', 'stopped', { endedAt: '2026-11-24T12:12:00Z' }), agent('gone', 'ended', { endedAt: '2026-11-24T12:01:00Z' })];
    expect(ids(stripAgents(list, at, null))).toEqual(['new', 'cut']);
  });
  it('keeps the agent being viewed', () => {
    expect(ids(stripAgents([agent('old', 'finished', { endedAt: '2026-11-24T12:05:00Z' })], at, 'old'))).toEqual(['old']);
  });
  it('puts nested agents after their parent', () => {
    const list = [agent('p', 'running'), agent('q', 'running'), agent('kid', 'running', { parentId: 'p' }), agent('grandkid', 'running', { parentId: 'kid' })];
    expect(stripAgents(list, at, null).map((a) => [a.id, a.depth])).toEqual([['p', 0], ['kid', 1], ['grandkid', 2], ['q', 0]]);
  });
  it('shows a nested agent whose parent is no longer in the strip', () => {
    const list = [agent('p', 'finished', { endedAt: '2026-11-24T12:05:00Z' }), agent('kid', 'running', { parentId: 'p' })];
    expect(stripAgents(list, at, null).map((a) => [a.id, a.depth])).toEqual([['kid', 1]]);
  });
  it('is empty without agents', () => {
    expect(stripAgents([], at, null)).toEqual([]);
  });
});

describe('agentCounts', () => {
  it('counts agents by what they are doing', () => {
    expect(agentCounts([agent('a', 'running'), agent('b', 'running'), agent('c', 'needs'), agent('d', 'finished')])).toBe('4 agents · 2 running · 1 needs you · 1 finished');
    expect(agentCounts([agent('a', 'running')])).toBe('1 agent · 1 running');
    expect(agentCounts([agent('a', 'stopped'), agent('b', 'waiting'), agent('c', 'ended')])).toBe('3 agents · 1 waiting · 1 stopped · 1 ended');
  });
});

describe('elapsed', () => {
  it('runs until the agent stops', () => {
    const now = Date.parse('2026-11-24T12:02:14Z');
    expect(elapsed(agent('a', 'running'), now)).toBe('2m 14s');
    expect(elapsed(agent('a', 'finished', { endedAt: '2026-11-24T12:00:31Z' }), now)).toBe('31s');
    expect(elapsed(agent('a', 'finished', { endedAt: '2026-11-24T13:05:00Z' }), now)).toBe('1h 5m');
    expect(elapsed(agent('a', 'running', { startedAt: null }), now)).toBe('');
  });
});

const call = (id: string, name: string, input: object = {}) => JSON.stringify({ type: 'assistant', uuid: id, timestamp: 't', message: { content: [{ type: 'tool_use', id: `tu-${id}`, name, input }] } });
const thinking = (id: string) => JSON.stringify({ type: 'assistant', uuid: id, message: { content: [{ type: 'thinking', thinking: 'hm' }] } });
const items = (...lines: string[]) => {
  const p = new ConversationParser();
  p.push(lines);
  return p.all();
};

describe('agents in a turn', () => {
  it('stand between the steps around them', () => {
    const [turn] = toTurns(items(call('r', 'Read'), call('a', 'Agent'), call('b', 'Task'), call('s', 'Bash')));
    expect(turn!.parts.map((p) => [p.kind, p.kind === 'steps' ? p.items.length : p.tools.length])).toEqual([['steps', 1], ['agents', 2], ['steps', 1]]);
    expect(turn!.steps.map((s) => s.id)).toEqual(['r', 'a', 'b', 's']);
  });
  it('share a card when only thinking separates them', () => {
    const [turn] = toTurns(items(call('a', 'Agent'), thinking('t'), call('b', 'Agent')));
    expect(turn!.parts.map((p) => p.kind)).toEqual(['steps', 'agents']);
  });
  it('are not counted as steps', () => {
    expect(summarizeSteps(items(call('r', 'Read'), call('a', 'Agent')))).toBe('read 1 file');
  });
  it('match the agents that were started, or stand in for ones whose files are gone', () => {
    const tools = items(call('a', 'Agent', { description: 'Retry logic' }), call('gone', 'Agent', { description: 'Old work', subagent_type: 'Explore' })).filter((i) => i.kind === 'tool');
    expect(cardAgents(tools, [agent('a', 'running')], true)).toMatchObject([{ agent: { id: 'a' }, opens: true }, { agent: { name: 'Old work', type: 'Explore', status: 'running' }, opens: false }]);
    expect(cardAgents(tools, [], false)).toMatchObject([{ agent: { name: 'Retry logic', status: 'ended' } }, { agent: { status: 'ended' } }]);
  });
});

describe('agentsLabel', () => {
  it('puts what needs you first', () => {
    expect(agentsLabel({ working: 3, needsYou: 1 })).toBe('1 agent needs you');
    expect(agentsLabel({ working: 3, needsYou: 2 })).toBe('2 agents need you');
    expect(agentsLabel({ working: 3, needsYou: 0 })).toBe('3 agents working');
    expect(agentsLabel({ working: 1, needsYou: 0 })).toBe('1 agent working');
    expect(agentsLabel({ working: 0, needsYou: 0 })).toBeNull();
    expect(agentsLabel(null)).toBeNull();
  });
});

describe('asker', () => {
  const agent = { type: 'general-purpose', id: 'a', name: 'Retry logic', tool: { name: 'Bash', input: {} }, shown: null };
  it('names who is asking', () => {
    expect(asker(null)).toBe('Claude');
    expect(asker(agent)).toBe('Retry logic');
    expect(asker({ ...agent, id: null, name: null, tool: null })).toBe('A general-purpose agent');
    expect(asker({ ...agent, type: 'Explore', id: null, name: null, tool: null })).toBe('An Explore agent');
  });
});
