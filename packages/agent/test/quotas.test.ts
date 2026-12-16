import { describe, expect, it } from "vitest";
import { QuotaTracker } from "../src/quotas.js";

describe("write token bucket", () => {
  it("allows a burst of ten and refills one token every 20 seconds", () => {
    const quotas = new QuotaTracker();
    const start = 1_000_000;
    for (let i = 0; i < 10; i += 1) {
      quotas.checkWrite("token:a", start + i);
    }
    expect(() => quotas.checkWrite("token:a", start + 10)).toThrow(
      /refill 1\/20s/i,
    );
    expect(() => quotas.checkWrite("token:a", start + 20_000)).not.toThrow();
    expect(() => quotas.checkWrite("token:a", start + 20_000)).toThrow();
  });

  it("reserves batches all-or-nothing without consuming on failure", () => {
    const quotas = new QuotaTracker();
    const start = 1_000_000;
    expect(quotas.tryReserveWrites("token:b", 5, start)).toBe(true);
    expect(quotas.tryReserveWrites("token:b", 5, start)).toBe(true);
    // Bucket empty: a further reservation fails and consumes nothing, so
    // the single refilled token is still there 20 seconds later.
    expect(quotas.tryReserveWrites("token:b", 1, start)).toBe(false);
    // 60s later exactly 3 tokens have refilled: reserving 4 fails cleanly,
    // reserving 3 then succeeds.
    expect(quotas.tryReserveWrites("token:b", 4, start + 60_000)).toBe(false);
    expect(quotas.tryReserveWrites("token:b", 3, start + 60_000)).toBe(true);
    expect(() => quotas.checkWrite("token:b", start + 60_000)).toThrow(
      /refill 1\/20s/i,
    );
  });
});
