import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ConversationItem } from '../src/shared/api.js';
import { redrawDue } from '../src/main/session.js';
import { SessionChannel } from '../src/main/session.js';

let root: string;
let agents: string;
let channel: SessionChannel | null = null;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'companion-channel-'));
  agents = join(root, 'projects', '-repo', 's1', 'subagents');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(root, 'projects', '-repo', 's1.jsonl'), '');
});
afterEach(() => {
  channel?.dispose();
  channel = null;
  rmSync(root, { recursive: true, force: true });
});

const rec = (type: string, content: unknown, extra: object = {}) =>
  `${JSON.stringify({ type, uuid: `${type}-${Math.random()}`, timestamp: new Date().toISOString(), isSidechain: true, message: { role: type, content }, ...extra })}\n`;
const addAgent = (id: string, description: string) => {
  writeFileSync(join(agents, `agent-${id}.jsonl`), rec('user', `Task for ${description}`));
  writeFileSync(join(agents, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description, toolUseId: `tu-${id}` }));
};
const open = () =>
  (channel = new SessionChannel(
    's1',
    { projectsDir: join(root, 'projects'), claudeDir: root, claudeBin: 'false', env: () => ({}) },
    { cwd: '/repo', title: 't', mode: 'history' },
  ));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

it("has the session's agents in its state", () => {
  addAgent('a', 'Retry logic');
  expect(open().state.agents).toMatchObject([{ id: 'a', name: 'Retry logic', status: 'ended' }]);
});

it('has no agents for an ordinary session', () => {
  expect(open().state.agents).toEqual([]);
});

it("reports an open agent's new items until it is closed", async () => {
  addAgent('a', 'Retry logic');
  const ch = open();
  const got: [string, ConversationItem[]][] = [];
  ch.on('agentItems', (id: string, items: ConversationItem[]) => got.push([id, items]));
  expect(ch.openAgent('a').map((i) => i.kind)).toEqual(['user']);
  appendFileSync(join(agents, 'agent-a.jsonl'), rec('assistant', [{ type: 'text', text: 'On it' }]));
  await sleep(700);
  expect(got).toMatchObject([['a', [{ kind: 'assistant', text: 'On it' }]]]);
  ch.closeAgent('a');
  appendFileSync(join(agents, 'agent-a.jsonl'), rec('assistant', [{ type: 'text', text: 'More' }]));
  await sleep(1300);
  expect(got).toHaveLength(1);
});

it('asks for a readable dialog once, when one stays unreadable', () => {
  const w = { since: null as number | null, asked: false };
  expect(redrawDue(w, false, 0)).toBe(false);
  expect(redrawDue(w, true, 1000)).toBe(false);
  expect(redrawDue(w, true, 1400)).toBe(false);
  expect(redrawDue(w, true, 1900)).toBe(true);
  expect(redrawDue(w, true, 5000)).toBe(false);
  expect(redrawDue(w, false, 6000)).toBe(false);
  expect(redrawDue(w, true, 7000)).toBe(false);
  expect(redrawDue(w, true, 8000)).toBe(true);
});

it('takes an unfinished agent for over when its plain-terminal session restarted since (I3)', () => {
  addAgent('a', 'Retry logic');
  mkdirSync(join(root, 'sessions'), { recursive: true });
  writeFileSync(join(root, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, status: 'busy', startedAt: Date.now() + 5000 }));
  channel = new SessionChannel(
    's1',
    { projectsDir: join(root, 'projects'), claudeDir: root, claudeBin: 'false', env: () => ({}) },
    { cwd: '/repo', title: 't', mode: 'mirror', mirrorPid: process.pid },
  );
  expect(channel.state.agents).toMatchObject([{ status: 'ended' }]);
});
