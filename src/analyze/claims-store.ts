import type { Config } from '../config.js';
import type { DB } from '../store/db.js';
import { getSession } from '../store/queries.js';
import { type Claim, type ClaimStatus, updateClaims } from './claims.js';
import { chunkLines, renderMessage } from './digest.js';
import type { LlmClient } from './llm.js';
import { messagesAfter } from './notes.js';

/** Persistence for the claim ledger (see claims.ts): current claims plus every status change. */

interface ClaimRow {
  claim_id: string;
  text: string;
  reason: string;
  status: ClaimStatus;
  superseded_by: string | null;
  evidence_json: string;
  first_seen: string;
  last_updated: string;
}

export function readClaims(db: DB, sessionId: string): Claim[] {
  return db
    .prepare<[string], ClaimRow>(`SELECT * FROM session_claims WHERE session_id = ? ORDER BY CAST(substr(claim_id, 2) AS INTEGER)`)
    .all(sessionId)
    .map((r) => ({
      id: r.claim_id,
      text: r.text,
      reason: r.reason,
      status: r.status,
      ...(r.superseded_by ? { supersededBy: r.superseded_by } : {}),
      evidence: JSON.parse(r.evidence_json) as string[],
      firstSeen: r.first_seen,
      lastUpdated: r.last_updated,
    }));
}

export interface ClaimEvent {
  claimId: string;
  status: ClaimStatus;
  supersededBy: string | null;
  evidence: string[];
  ts: string;
}

/** Every status a claim has had, oldest first. */
export function claimHistory(db: DB, sessionId: string, claimId: string): ClaimEvent[] {
  return db
    .prepare<[string, string], { claim_id: string; status: ClaimStatus; superseded_by: string | null; evidence_json: string; ts: string }>(
      `SELECT claim_id, status, superseded_by, evidence_json, ts FROM claim_events WHERE session_id = ? AND claim_id = ? ORDER BY id`,
    )
    .all(sessionId, claimId)
    .map((r) => ({ claimId: r.claim_id, status: r.status, supersededBy: r.superseded_by, evidence: JSON.parse(r.evidence_json) as string[], ts: r.ts }));
}

export function claimsCoverUntil(db: DB, sessionId: string): string {
  return (
    db.prepare<[string], { covers_until: string }>(`SELECT covers_until FROM session_claims_state WHERE session_id = ?`).get(sessionId)
      ?.covers_until ?? ''
  );
}

/**
 * Saves a ledger. Claims are never deleted; a change of status (or a new claim) is recorded as an
 * event with the evidence added alongside it.
 */
export function saveClaims(db: DB, sessionId: string, claims: Claim[], coversUntil: string, model: string | null): void {
  const prev = new Map(readClaims(db, sessionId).map((c) => [c.id, c]));
  const upsert = db.prepare(
    `INSERT INTO session_claims(session_id, claim_id, text, reason, status, superseded_by, evidence_json, first_seen, last_updated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id, claim_id) DO UPDATE SET text = excluded.text, reason = excluded.reason, status = excluded.status,
       superseded_by = excluded.superseded_by, evidence_json = excluded.evidence_json, last_updated = excluded.last_updated`,
  );
  const event = db.prepare(
    `INSERT INTO claim_events(session_id, claim_id, status, superseded_by, evidence_json, ts) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    for (const c of claims) {
      const before = prev.get(c.id);
      upsert.run(sessionId, c.id, c.text, c.reason, c.status, c.supersededBy ?? null, JSON.stringify(c.evidence), c.firstSeen, c.lastUpdated);
      if (!before || before.status !== c.status || before.supersededBy !== c.supersededBy) {
        const added = c.evidence.filter((q) => !before?.evidence.includes(q));
        event.run(sessionId, c.id, c.status, c.supersededBy ?? null, JSON.stringify(added), c.lastUpdated);
      }
    }
    db.prepare(
      `INSERT INTO session_claims_state(session_id, covers_until, model, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET covers_until = excluded.covers_until, model = excluded.model, updated_at = excluded.updated_at`,
    ).run(sessionId, coversUntil, model, new Date().toISOString());
  })();
}

/** Brings a session's ledger up to date with what it hasn't read yet. Returns the model calls made. */
export async function updateSessionClaims(
  db: DB,
  cfg: Config,
  llm: LlmClient,
  sessionId: string,
  opts: { chunkChars?: number } = {},
): Promise<number> {
  if (!getSession(db, sessionId)) return 0;
  inheritFromParentOnce(db, sessionId);
  const delta = messagesAfter(db, sessionId, claimsCoverUntil(db, sessionId));
  if (!delta.some((m) => m.kind === 'prompt' || m.kind === 'text')) return 0;
  let claims = readClaims(db, sessionId);
  let calls = 0;
  for (const chunk of chunkLines(delta.map(renderMessage), opts.chunkChars ?? 40_000)) {
    claims = await updateClaims(claims, chunk, llm, cfg.models.notes);
    calls++;
  }
  saveClaims(db, sessionId, claims, delta.at(-1)!.ts, cfg.models.notes);
  return calls;
}

/** Gives a restarted chat its predecessor's ledger, history included. */
export function copyClaims(db: DB, fromId: string, toId: string): void {
  db.transaction(() => {
    db.prepare(
      `INSERT OR REPLACE INTO session_claims SELECT ?, claim_id, text, reason, status, superseded_by, evidence_json, first_seen, last_updated
       FROM session_claims WHERE session_id = ?`,
    ).run(toId, fromId);
    db.prepare(
      `INSERT INTO claim_events(session_id, claim_id, status, superseded_by, evidence_json, ts)
       SELECT ?, claim_id, status, superseded_by, evidence_json, ts FROM claim_events WHERE session_id = ? ORDER BY id`,
    ).run(toId, fromId);
    db.prepare(
      `INSERT OR REPLACE INTO session_claims_state SELECT ?, covers_until, model, updated_at FROM session_claims_state WHERE session_id = ?`,
    ).run(toId, fromId);
  })();
}

/**
 * Starts a branched or handed-off chat with its parent's current decisions (active and disputed),
 * so the new chat can confirm, dispute or supersede them. Superseded claims stay with the parent.
 * The new chat's own messages are read from the start, so no read position is copied.
 */
export function inheritClaims(db: DB, fromId: string, toId: string, now = new Date().toISOString()): void {
  db.transaction(() => {
    db.prepare(
      `INSERT OR REPLACE INTO session_claims SELECT ?, claim_id, text, reason, status, superseded_by, evidence_json, first_seen, last_updated
       FROM session_claims WHERE session_id = ? AND status != 'superseded'`,
    ).run(toId, fromId);
    db.prepare(
      `INSERT INTO claim_events(session_id, claim_id, status, superseded_by, evidence_json, ts)
       SELECT ?, claim_id, status, superseded_by, evidence_json, ? FROM session_claims WHERE session_id = ? AND status != 'superseded'`,
    ).run(toId, now, fromId);
  })();
}

/**
 * A branched or handed-off chat has no row in sessions until its transcript is first scanned, so it
 * takes its parent's current decisions on its first ledger update instead of when it is opened.
 */
function inheritFromParentOnce(db: DB, sessionId: string): void {
  const started = db.prepare(`SELECT 1 FROM session_claims_state WHERE session_id = ?`).get(sessionId);
  if (started || readClaims(db, sessionId).length) return;
  const link = db
    .prepare<[string], { parent_id: string }>(`SELECT parent_id FROM session_links WHERE child_id = ? AND kind IN ('branch', 'handoff')`)
    .get(sessionId);
  if (link) inheritClaims(db, link.parent_id, sessionId);
}
