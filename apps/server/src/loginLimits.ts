/**
 * Login rate limiting (Phase 3 split from routes.ts).
 *
 * Per-IP admission plus a failed-only global per-account bucket. The account
 * bucket is deliberately not consulted before hashing: a legitimate password
 * must be allowed through so a successful login can clear accumulated
 * failures. Failed attempts are counted after verification, and the 11th
 * failure is the 429.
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

export function resetLoginFailures(account: string): void {
  loginBuckets.delete(accountKey(account));
}
