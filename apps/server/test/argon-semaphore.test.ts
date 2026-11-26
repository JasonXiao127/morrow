/**
 * Argon2 semaphore (Phase 1A-2).
 *
 * libuv already bounds native hashing to a few operations, but an unbounded
 * request queue can still pin memory and CPU. The server admits at most four
 * active hashes, queues at most eight, and rejects overflow fast with a
 * retryable `auth_busy` error.
 */
import { describe, expect, it } from "vitest";
import {
  argonSemaphoreStats,
  hashPassword,
  resetArgonSemaphoreStats,
} from "../src/auth.js";

describe("Argon2 semaphore", () => {
  it("caps active hashes at four and rejects overflow fast", async () => {
    resetArgonSemaphoreStats();
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, index) =>
        hashPassword(`semaphore-password-${index}`),
      ),
    );
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const busy = results.filter(
      (result) =>
        result.status === "rejected" &&
        (result.reason as { code?: string })?.code === "auth_busy",
    );
    expect(fulfilled).toHaveLength(12);
    expect(busy).toHaveLength(8);
    for (const result of busy) {
      expect((result as PromiseRejectedResult).reason.statusCode).toBe(503);
    }
    const stats = argonSemaphoreStats();
    expect(stats.maxActive).toBe(4);
    expect(stats.peakActive).toBeLessThanOrEqual(4);
    expect(stats.rejected).toBe(8);
    expect(stats.active).toBe(0);
    expect(stats.queued).toBe(0);
  }, 30_000);
});
