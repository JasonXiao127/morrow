import type { BetterDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import {
  asIso,
  DEFAULT_LEASE_MS,
  MAX_CLAIM_PER_TICK,
  resolveNow,
  type ClaimedDelivery,
  type ClaimOptions,
} from "./schedulerCore.js";

// ---------------------------------------------------------------------------
// Lease / claim
// ---------------------------------------------------------------------------

/** Take or renew the single-writer scheduler lease. */
export function acquireSchedulerLease(
  db: BetterDb,
  owner: string,
  now: Date = new Date(),
  leaseMs = DEFAULT_LEASE_MS,
): boolean {
  const nowIso = asIso(now);
  const until = asIso(new Date(now.getTime() + leaseMs));
  const info = db
    .prepare(
      `INSERT INTO scheduler_state (id, lease_owner, lease_until, last_tick_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         lease_owner = excluded.lease_owner,
         lease_until = excluded.lease_until,
         last_tick_at = excluded.last_tick_at
       WHERE scheduler_state.lease_until IS NULL
          OR scheduler_state.lease_until <= ?
          OR scheduler_state.lease_owner = ?`,
    )
    .run(owner, until, nowIso, nowIso, owner);
  return info.changes > 0;
}

/**
 * Extend an already-held scheduler lease. The `lease_owner = ?` guard makes
 * renewal an ownership check too: a worker that lost the lease to another
 * owner cannot take it back by heartbeating.
 */
export function renewSchedulerLease(
  db: BetterDb,
  owner: string,
  now: Date = new Date(),
  leaseMs = DEFAULT_LEASE_MS,
): boolean {
  const nowIso = asIso(now);
  const until = asIso(new Date(now.getTime() + leaseMs));
  const info = db
    .prepare(
      `UPDATE scheduler_state
       SET lease_until = ?, last_tick_at = ?
       WHERE id = 1 AND lease_owner = ?`,
    )
    .run(until, nowIso, owner);
  return info.changes === 1;
}

/**
 * Extend the claim leases for the tokens this tick still owns. Only rows
 * still in `sending` with a matching claim_token are touched, so a token that
 * was already reclaimed/cleared can never be refreshed.
 */
export function renewDeliveryClaims(
  db: BetterDb,
  claimTokens: string[],
  now: Date = new Date(),
  leaseMs = DEFAULT_LEASE_MS,
): number {
  const tokens = claimTokens.filter((token) => token.length > 0);
  if (tokens.length === 0) return 0;
  const effectiveLeaseMs = Math.max(1_000, leaseMs);
  const leaseUntil = asIso(new Date(now.getTime() + effectiveLeaseMs));
  const placeholders = tokens.map(() => "?").join(", ");
  const info = db
    .prepare(
      `UPDATE deliveries
       SET lease_until = ?
       WHERE status = 'sending'
         AND deleted_at IS NULL
         AND claim_token IN (${placeholders})`,
    )
    .run(leaseUntil, ...tokens);
  return info.changes;
}

export function releaseSchedulerLease(
  db: BetterDb,
  owner: string,
): void {
  try {
    db.prepare(
      `UPDATE scheduler_state
       SET lease_owner = NULL, lease_until = NULL
       WHERE id = 1 AND lease_owner = ?`,
    ).run(owner);
  } catch {
    // best effort during shutdown
  }
}

/**
 * Phase 2: reclaim stale `sending` rows, then claim up to 50 due rows.
 * `attempts` is incremented at claim time, so a crash still counts as a try
 * and cannot loop forever.
 */
export function claimDeliveries(
  db: BetterDb,
  options: ClaimOptions = {},
): ClaimedDelivery[] {
  const now = resolveNow(options.now);
  const nowIso = asIso(now);
  const limit = Math.max(1, Math.min(500, options.limit ?? MAX_CLAIM_PER_TICK));
  const leaseMs = Math.max(1_000, options.leaseMs ?? DEFAULT_LEASE_MS);
  const leaseUntil = asIso(new Date(now.getTime() + leaseMs));

  const run = db.transaction(() => {
    // Reclaim expired leases. The old claim_token is cleared, so the previous
    // worker's markSent() guard fails even if it is still alive.
    db.prepare(
      `UPDATE deliveries
       SET status = 'retry',
           claim_token = NULL,
           lease_until = NULL,
           last_error = COALESCE(last_error, 'stale sending lease reclaimed'),
           updated_at = ?
       WHERE status = 'sending'
         AND (lease_until IS NULL OR lease_until < ?)`,
    ).run(nowIso, nowIso);

    // Dead-letter anything that already exhausted its attempts instead of
    // handing it to a sender forever.
    db.prepare(
      `UPDATE deliveries
       SET status = 'dead',
           claim_token = NULL,
           lease_until = NULL,
           last_error = COALESCE(last_error, 'five failed attempts'),
           updated_at = ?
       WHERE status IN ('pending', 'retry')
         AND attempts >= 5`,
    ).run(nowIso);

    const due = db
      .prepare(
        `SELECT id FROM deliveries
         WHERE status IN ('pending', 'retry')
           AND deleted_at IS NULL
           AND attempts < 5
           AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY COALESCE(next_attempt_at, created_at) ASC
         LIMIT ?`,
      )
      .all(nowIso, limit) as Array<{ id: string }>;

    const update = db.prepare(
      `UPDATE deliveries
       SET status = 'sending',
           claim_token = ?,
           lease_until = ?,
           attempts = attempts + 1,
           updated_at = ?
       WHERE id = ?
         AND status IN ('pending', 'retry')
         AND attempts < 5`,
    );

    const claimed: ClaimedDelivery[] = [];
    for (const row of due) {
      const token = newId();
      const info = update.run(token, leaseUntil, nowIso, row.id);
      if (info.changes === 0) continue;
      const claimedRow = db
        .prepare("SELECT * FROM deliveries WHERE id = ?")
        .get(row.id) as ClaimedDelivery | undefined;
      if (claimedRow) claimed.push(claimedRow);
    }
    return claimed;
  });

  return run.immediate();
}

/**
 * Mark a delivery sent ONLY while this worker still owns the claim. Returns
 * false for a stale/reclaimed token — the losing worker must not flip state.
 */
export function markSent(
  db: BetterDb,
  deliveryId: string,
  claimToken: string,
  now: Date = new Date(),
): boolean {
  const info = db
    .prepare(
      `UPDATE deliveries
       SET status = 'sent',
           sent_at = ?,
           lease_until = NULL,
           claim_token = NULL,
           last_status = COALESCE(last_status, 'sent'),
           last_error = NULL,
           updated_at = ?,
           rev = rev + 1
       WHERE id = ? AND claim_token = ? AND status = 'sending'`,
    )
    .run(asIso(now), asIso(now), deliveryId, claimToken);
  return info.changes === 1;
}
