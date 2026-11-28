/**
 * Login rate limiting (Phase 3 split from routes.ts).
 *
 * Per-IP admission plus a failed-only global per-account bucket. The account
 * bucket is deliberately not consulted before hashing: a legitimate password
 * must be allowed through so a successful login can clear accumulated
 * failures. Failed attempts are counted after verification, and the 11th
 * failure is the 429.
 *
 * Password verification also has a per-account admission slot: one active
 * Argon verify per normalized account and four waiters. A distributed attacker
 * rotating source IPs cannot keep one account's hashing work running and
 * occupy the global Argon pool. Overflow is a retryable 503, not a hard lock,
 * so a correct password can still clear the failure bucket once admitted.
 */

interface Bucket {
  count: number;
  resetAt: number;
}

const loginBuckets = new Map<string, Bucket>();
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
export const LOGIN_MAX_PER_ACCOUNT = 10;
const LOGIN_MAX_PER_IP = 30;
/** Hard cap on the in-memory bucket map; oldest entry is evicted first. */
const LOGIN_MAX_BUCKETS = 10_000;

function normalizeAccount(account: string): string {
  return account.trim().toLowerCase() || "owner";
}

function accountKey(account: string): string {
  // Global by account, not by IP: a distributed attempt must not get a fresh
  // budget per source address.
  return `acct:${normalizeAccount(account)}`;
}

// ---------------------------------------------------------------------------
// Per-account password-verification admission
// ---------------------------------------------------------------------------

/** At most one Argon verify per account at a time, so one account cannot
 * occupy the global Argon pool with parallel guesses. Keep both limits small:
 * the account bucket (not this queue) is what stops sustained guessing. */
export const ACCOUNT_MAX_ACTIVE = 1;
export const ACCOUNT_MAX_QUEUE = 4;

/**
 * Retryable backpressure for a busy account. Routes surface this as 503 +
 * Retry-After, never as a credential failure or a hard lockout.
 */
export class LoginAccountBusyError extends Error {
  readonly code = "auth_busy";
  readonly statusCode = 503;

  constructor() {
    super("Too many concurrent login attempts for this account. Retry shortly.");
    this.name = "LoginAccountBusyError";
  }
}

interface AccountSlot {
  active: number;
  waiters: Array<() => void>;
}

/** Separate from the failure buckets: admission is not a failure signal. */
const accountSlots = new Map<string, AccountSlot>();

async function acquireAccountSlot(account: string): Promise<void> {
  const key = normalizeAccount(account);
  let slot = accountSlots.get(key);
  if (!slot) {
    slot = { active: 0, waiters: [] };
    accountSlots.set(key, slot);
  }
  if (slot.active < ACCOUNT_MAX_ACTIVE) {
    slot.active += 1;
    return;
  }
  if (slot.waiters.length >= ACCOUNT_MAX_QUEUE) {
    throw new LoginAccountBusyError();
  }
  // The releasing operation transfers its slot directly to this waiter, so
  // `active` intentionally stays unchanged.
  await new Promise<void>((resolve) => {
    slot.waiters.push(resolve);
  });
}

function releaseAccountSlot(account: string): void {
  const key = normalizeAccount(account);
  const slot = accountSlots.get(key);
  if (!slot) return;
  const next = slot.waiters.shift();
  if (next) {
    next();
    return;
  }
  slot.active = Math.max(0, slot.active - 1);
  if (slot.active === 0) accountSlots.delete(key);
}

/**
 * Run one password verification for an account. The slot is always released,
 * including when the operation throws (for example global Argon backpressure),
 * so a rejected attempt cannot wedge the account.
 */
export async function withLoginAccountSlot<T>(
  account: string,
  operation: () => Promise<T>,
): Promise<T> {
  await acquireAccountSlot(account);
  try {
    return await operation();
  } finally {
    releaseAccountSlot(account);
  }
}

function touchBucket(key: string, bucket: Bucket): void {
  // Map preserves insertion order; deleting and re-inserting makes this the
  // most-recently-used entry for strict LRU eviction.
  loginBuckets.delete(key);
  loginBuckets.set(key, bucket);
}

function pruneBuckets(now: number): void {
  for (const [key, bucket] of loginBuckets) {
    if (bucket.resetAt <= now) loginBuckets.delete(key);
  }
  // Evict the least-recently-used entries even if they have not expired.
  while (loginBuckets.size > LOGIN_MAX_BUCKETS) {
    const oldest = loginBuckets.keys().next().value;
    if (oldest === undefined) break;
    loginBuckets.delete(oldest);
  }
}

function hitIpBucket(ip: string, now: number): boolean {
  const key = `ip:${ip}`;
  const existing = loginBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    touchBucket(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    pruneBuckets(now);
    return true;
  }
  existing.count += 1;
  touchBucket(key, existing);
  pruneBuckets(now);
  return existing.count <= LOGIN_MAX_PER_IP;
}

/** Pre-hash per-IP admission. */
export function loginAllowed(ip: string): boolean {
  return hitIpBucket(ip, Date.now());
}

export function recordLoginFailure(account: string, now: number): number {
  const key = accountKey(account);
  const existing = loginBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    touchBucket(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    existing.count += 1;
    touchBucket(key, existing);
  }
  pruneBuckets(now);
  return loginBuckets.get(key)?.count ?? 0;
}

/**
 * Progressive delay for an account that already exceeded its failure budget.
 * This is a slowdown, not a pre-hash lock: the verify still runs, so a correct
 * password can always clear the bucket. A read never increments the counter.
 */
export function loginBackoffMs(account: string, now: number): number {
  pruneBuckets(now);
  const bucket = loginBuckets.get(accountKey(account));
  if (!bucket || bucket.count <= LOGIN_MAX_PER_ACCOUNT) return 0;
  return Math.min(500, (bucket.count - LOGIN_MAX_PER_ACCOUNT) * 100);
}

export function resetLoginFailures(account: string): void {
  loginBuckets.delete(accountKey(account));
}
