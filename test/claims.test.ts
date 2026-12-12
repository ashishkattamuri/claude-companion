import { describe, expect, it } from 'vitest';
import {
  applyClaimsOutput,
  buildClaimsPrompt,
  parseClaimsOutput,
  renderClaimsForContext,
  updateClaims,
  type Claim,
  type ClaimsOutput,
} from '../src/analyze/claims.js';
import type { LlmClient, LlmRequest } from '../src/analyze/llm.js';

class FakeLlm implements LlmClient {
  calls: LlmRequest<unknown>[] = [];
  constructor(private replies: ClaimsOutput[]) {}
  async complete<T>(req: LlmRequest<T>): Promise<T> {
    this.calls.push(req as LlmRequest<unknown>);
    return req.schema.parse(this.replies.shift()) as T;
  }
}

const T1 = '2026-12-01T10:00:00.000Z';
const T2 = '2026-12-01T11:00:00.000Z';
const T3 = '2026-12-01T12:00:00.000Z';

describe('claim ledger', () => {
  it('adds new claims, then supersedes one with its replacement and keeps the evidence', async () => {
    const llm = new FakeLlm([
      {
        updates: [],
        newClaims: [
          { id: 'n1', text: 'Use Redis for the cache', reason: 'shared across workers', evidence: ['Use Redis for the cache'] },
          { id: 'n2', text: 'Cache TTL is 300s', reason: '', evidence: ['TTL 300s'] },
        ],
      },
      {
        updates: [
          { id: 'c1', verdict: 'superseded', supersededBy: 'n1', evidence: ['drop Redis, use an in-process LRU'] },
          { id: 'c2', verdict: 'confirmed', evidence: ['keep the 300s TTL'] },
        ],
        newClaims: [{ id: 'n1', text: 'Use an in-process LRU cache', reason: 'single worker now', evidence: ['drop Redis, use an in-process LRU'] }],
      },
    ]);

    let claims = await updateClaims([], '[USER] Use Redis for the cache, TTL 300s', llm, 'haiku', { now: T1 });
    expect(claims.map((c) => [c.id, c.status])).toEqual([
      ['c1', 'active'],
      ['c2', 'active'],
    ]);
    expect(llm.calls[0]!.purpose).toBe('claims');
    expect(llm.calls[0]!.model).toBe('haiku');
    expect(llm.calls[0]!.prompt).toContain('The ledger is empty.');

    claims = await updateClaims(claims, '[USER] drop Redis, use an in-process LRU; keep the 300s TTL', llm, 'haiku', { now: T2 });
    expect(llm.calls[1]!.prompt).toContain('c1 [active] Use Redis for the cache');
    const [redis, ttl, lru] = claims;
    expect(redis).toMatchObject({ status: 'superseded', supersededBy: 'c3', firstSeen: T1, lastUpdated: T2 });
    expect(redis!.evidence).toEqual(['Use Redis for the cache', 'drop Redis, use an in-process LRU']);
    expect(ttl).toMatchObject({ status: 'active', evidence: ['TTL 300s', 'keep the 300s TTL'] });
    expect(lru).toMatchObject({ id: 'c3', status: 'active', firstSeen: T2 });
  });

  it('follows a supersede chain and never revives a superseded claim', () => {
    let claims: Claim[] = applyClaimsOutput([], { updates: [], newClaims: [{ id: 'n1', text: 'Postgres', reason: '', evidence: [] }] }, T1);
    claims = applyClaimsOutput(claims, { updates: [{ id: 'c1', verdict: 'superseded', supersededBy: 'n1', evidence: [] }], newClaims: [{ id: 'n1', text: 'SQLite', reason: '', evidence: [] }] }, T2);
    claims = applyClaimsOutput(claims, { updates: [{ id: 'c2', verdict: 'superseded', supersededBy: 'n1', evidence: [] }, { id: 'c1', verdict: 'confirmed', evidence: ['x'] }], newClaims: [{ id: 'n1', text: 'DuckDB', reason: '', evidence: [] }] }, T3);
    expect(claims.map((c) => [c.id, c.text, c.status, c.supersededBy])).toEqual([
      ['c1', 'Postgres', 'superseded', 'c2'],
      ['c2', 'SQLite', 'superseded', 'c3'],
      ['c3', 'DuckDB', 'active', undefined],
    ]);
    expect(claims[0]!.lastUpdated).toBe(T2); // the confirm of a superseded claim was ignored
  });

  it('disputes, re-confirms, and keeps a claim whose replacement is unknown as disputed', () => {
    const base = applyClaimsOutput([], { updates: [], newClaims: [{ id: 'n1', text: 'A', reason: '', evidence: [] }, { id: 'n2', text: 'B', reason: '', evidence: [] }] }, T1);
    let claims = applyClaimsOutput(base, { updates: [{ id: 'c1', verdict: 'disputed', evidence: [] }, { id: 'c2', verdict: 'superseded', supersededBy: 'n9', evidence: [] }, { id: 'c9', verdict: 'disputed', evidence: [] }], newClaims: [] }, T2);
    expect(claims.map((c) => c.status)).toEqual(['disputed', 'disputed']);
    expect(base.map((c) => c.status)).toEqual(['active', 'active']); // input not mutated
    claims = applyClaimsOutput(claims, { updates: [{ id: 'c1', verdict: 'confirmed', evidence: [] }, { id: 'c2', verdict: 'superseded', evidence: ['dropped'] }], newClaims: [] }, T3);
    expect(claims.map((c) => [c.status, c.supersededBy])).toEqual([
      ['active', undefined],
      ['superseded', undefined], // withdrawn, no replacement
    ]);
  });

  it('renders active and disputed claims for a new session and leaves superseded ones out', () => {
    const claims: Claim[] = [
      { id: 'c1', text: 'Use Redis for the cache', reason: 'shared', status: 'superseded', supersededBy: 'c3', evidence: [], firstSeen: T1, lastUpdated: T2 },
      { id: 'c2', text: 'Cache TTL is 300s', reason: '', status: 'disputed', evidence: [], firstSeen: T1, lastUpdated: T2 },
      { id: 'c3', text: 'Use an in-process LRU cache', reason: 'single worker', status: 'active', evidence: [], firstSeen: T2, lastUpdated: T2 },
    ];
    const out = renderClaimsForContext(claims);
    expect(out).toContain('- Use an in-process LRU cache (why: single worker)');
    expect(out).toContain('- Cache TTL is 300s [DISPUTED]');
    expect(out).not.toContain('Redis');
    expect(renderClaimsForContext([claims[0]!])).toBe('');
    expect(buildClaimsPrompt(claims, 'x').prompt).not.toContain('Redis');
  });

  it('parses raw JSON from other backends, fenced or not', () => {
    const raw = 'Here you go:\n```json\n{"updates":[{"id":"c1","verdict":"confirmed","evidence":["ok"]}],"newClaims":[]}\n```';
    expect(parseClaimsOutput(raw).updates[0]!.verdict).toBe('confirmed');
    expect(parseClaimsOutput('{"newClaims":[{"id":"n1","text":"t","reason":"","evidence":[]}]}').updates).toEqual([]);
    expect(() => parseClaimsOutput('no json')).toThrow();
  });
});
