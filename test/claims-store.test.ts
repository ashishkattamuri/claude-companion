import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimHistory, copyClaims, inheritClaims, readClaims, saveClaims, updateSessionClaims } from '../src/analyze/claims-store.js';
import { renderClaimsForContext, type Claim, type ClaimsOutput } from '../src/analyze/claims.js';
import type { LlmClient, LlmRequest } from '../src/analyze/llm.js';
import { updateNotes } from '../src/analyze/notes.js';
import { loadConfig, type Config } from '../src/config.js';
import { scan } from '../src/ingest/scanner.js';
import { branchContext } from '../src/main/branch.js';
import { openDb, type DB } from '../src/store/db.js';

class FakeLlm implements LlmClient {
  calls: LlmRequest<unknown>[] = [];
  constructor(private claims: ClaimsOutput[]) {}
  async complete<T>(req: LlmRequest<T>): Promise<T> {
    this.calls.push(req as LlmRequest<unknown>);
    if (req.purpose === 'notes') return { notes: '## Goal\nnotes' } as T;
    return req.schema.parse(this.claims.shift()) as T;
  }
}

let root: string;
let projectDir: string;
let db: DB;
let cfg: Config;
const SID = 's1';

const prompt = (uuid: string, ts: string, text: string) =>
  JSON.stringify({ type: 'user', uuid, sessionId: SID, timestamp: ts, cwd: '/work/app', message: { role: 'user', content: text } });
const write = (lines: string[]) => writeFileSync(join(projectDir, `${SID}.jsonl`), `${lines.join('\n')}\n`);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'companion-claims-'));
  projectDir = join(root, 'claude', 'projects', '-work-app');
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(root, 'config.toml'), `[sources]\nclaude_dir = "${join(root, 'claude')}"\n`);
  process.env.COMPANION_DB = join(root, 'data', 'db.sqlite');
  cfg = loadConfig(join(root, 'config.toml'));
  db = openDb(cfg.dbPath);
});

afterEach(() => {
  db.close();
  delete process.env.COMPANION_DB;
  rmSync(root, { recursive: true, force: true });
});

describe('claim ledger storage', () => {
  it('reads only new activity, keeps superseded claims with their history, and never hands them on', async () => {
    const llm = new FakeLlm([
      { updates: [], newClaims: [{ id: 'n1', text: 'Use Redis for the cache', reason: 'shared', evidence: ['Use Redis for the cache'] }] },
      {
        updates: [{ id: 'c1', verdict: 'superseded', supersededBy: 'n1', evidence: ['drop Redis, use an LRU'] }],
        newClaims: [{ id: 'n1', text: 'Use an in-process LRU', reason: 'one worker', evidence: ['drop Redis, use an LRU'] }],
      },
    ]);
    const first = prompt('u1', '2026-10-15T10:00:00Z', 'Use Redis for the cache');
    write([first]);
    scan(db, cfg);
    expect(await updateSessionClaims(db, cfg, llm, SID)).toBe(1);
    expect(await updateSessionClaims(db, cfg, llm, SID)).toBe(0);
    expect(readClaims(db, SID).map((c) => [c.id, c.status])).toEqual([['c1', 'active']]);

    write([first, prompt('u2', '2026-10-15T10:05:00Z', 'drop Redis, use an LRU')]);
    scan(db, cfg);
    expect(await updateSessionClaims(db, cfg, llm, SID)).toBe(1);
    const second = llm.calls[1]!.prompt;
    expect(second).toContain('c1 [active] Use Redis for the cache');
    expect(second.slice(second.indexOf('<new_activity>'))).not.toContain('Use Redis for the cache');

    const claims = readClaims(db, SID);
    expect(claims[0]).toMatchObject({ id: 'c1', status: 'superseded', supersededBy: 'c2', evidence: ['Use Redis for the cache', 'drop Redis, use an LRU'] });
    expect(claims[1]).toMatchObject({ id: 'c2', status: 'active', reason: 'one worker' });
    expect(claimHistory(db, SID, 'c1').map((e) => [e.status, e.supersededBy, e.evidence])).toEqual([
      ['active', null, ['Use Redis for the cache']],
      ['superseded', 'c2', ['drop Redis, use an LRU']],
    ]);

    // Hand-off context and the notes prompt see the ledger, without the reversed decision.
    const ledger = renderClaimsForContext(claims);
    const ctx = branchContext({ parentTitle: 'Cache', parentId: SID, kind: 'handoff', notes: 'notes', claims: ledger, recent: '', pins: [] });
    expect(ctx).toContain('<decision_ledger>');
    expect(ctx).toContain('Use an in-process LRU');
    expect(ctx).not.toContain('Redis');
    await updateNotes(db, cfg, llm, SID, { ledger });
    expect(llm.calls.at(-1)!.prompt).toContain('<decision_ledger>\nDecision ledger');
  });

  it('round-trips a ledger, copies it to a restarted chat, and goes with the session', () => {
    write([prompt('u1', '2026-10-15T10:00:00Z', 'hi')]);
    scan(db, cfg);
    db.prepare(`INSERT INTO sessions(id, title) SELECT 's2', title FROM sessions WHERE id = ?`).run(SID);
    const claims: Claim[] = [
      { id: 'c1', text: 'A', reason: '', status: 'superseded', supersededBy: 'c2', evidence: ['q1'], firstSeen: 't1', lastUpdated: 't2' },
      { id: 'c2', text: 'B', reason: 'r', status: 'disputed', evidence: [], firstSeen: 't2', lastUpdated: 't2' },
    ];
    saveClaims(db, SID, claims, '2026-10-15T10:00:00Z', 'haiku');
    expect(readClaims(db, SID)).toEqual(claims);
    copyClaims(db, SID, 's2');
    expect(readClaims(db, 's2')).toEqual(claims);
    expect(claimHistory(db, 's2', 'c1')).toHaveLength(1);
    db.prepare(`DELETE FROM sessions WHERE id = ?`).run(SID);
    expect(readClaims(db, SID)).toEqual([]);
    expect(claimHistory(db, SID, 'c1')).toEqual([]);
  });

  it('gives a branched chat only the parent\'s current decisions', () => {
    write([prompt('u1', '2026-10-15T10:00:00Z', 'hi')]);
    scan(db, cfg);
    db.prepare(`INSERT INTO sessions(id, title) SELECT 's3', title FROM sessions WHERE id = ?`).run(SID);
    const claims: Claim[] = [
      { id: 'c1', text: 'Use Redis', reason: '', status: 'superseded', supersededBy: 'c2', evidence: ['q1'], firstSeen: 't1', lastUpdated: 't2' },
      { id: 'c2', text: 'Use Postgres', reason: 'ops', status: 'active', evidence: ['q2'], firstSeen: 't2', lastUpdated: 't2' },
      { id: 'c3', text: 'UTC ms', reason: '', status: 'disputed', evidence: [], firstSeen: 't2', lastUpdated: 't2' },
    ];
    saveClaims(db, SID, claims, '2026-10-15T10:00:00Z', 'haiku');
    inheritClaims(db, SID, 's3', 't9');
    expect(readClaims(db, 's3')).toEqual([claims[1], claims[2]]);
    expect(claimHistory(db, 's3', 'c2')).toHaveLength(1);
    expect(readClaims(db, SID)).toEqual(claims);
  });

  it('a branched chat takes the parent\'s current decisions on its first ledger update', async () => {
    write([prompt('u1', '2026-10-15T10:00:00Z', 'Carry on with the migration')]);
    scan(db, cfg);
    db.prepare(`INSERT INTO sessions(id, title) VALUES ('p0', 'parent')`).run();
    db.prepare(`INSERT INTO session_links(child_id, parent_id, title, kind, created_at) VALUES (?, 'p0', 'migration', 'branch', 't')`).run(SID);
    saveClaims(db, 'p0', [
      { id: 'c1', text: 'Use Redis', reason: '', status: 'superseded', supersededBy: 'c2', evidence: [], firstSeen: 't1', lastUpdated: 't2' },
      { id: 'c2', text: 'Use Postgres', reason: 'ops', status: 'active', evidence: [], firstSeen: 't2', lastUpdated: 't2' },
    ], 't2', 'haiku');
    const llm = new FakeLlm([{ updates: [], newClaims: [] }]);
    await updateSessionClaims(db, cfg, llm, SID);
    expect(readClaims(db, SID).map((c) => c.text)).toEqual(['Use Postgres']);
    expect(llm.calls[0]!.prompt).toContain('Use Postgres');
  });
});
