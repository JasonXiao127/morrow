/**
 * Per-account login admission (Phase 3 H3).
 *
 * One Argon verify per normalized account may be active and four may wait.
 * Overflow is retryable 503 backpressure, not a hard lockout, and a rejected
 * verify must always release the account slot.
 */
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_MAX_QUEUE,
  loginBackoffMs,
  LOGIN_MAX_PER_ACCOUNT,
  recordLoginFailure,
  withLoginAccountSlot,
} from "../src/loginLimits.js";

const LOGIN_WINDOW_MS = 10 * 60 * 1000;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Let pending microtasks run without waiting on a real timer. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("withLoginAccountSlot", () => {
  it("admits one active operation per account", async () => {
    const account = "slot-one-active";
    const release = deferred();
    const firstStarted = deferred();
    let active = 0;
    let peak = 0;

    const first = withLoginAccountSlot(account, async () => {
      active += 1;
      peak = Math.max(peak, active);
      firstStarted.resolve();
      await release.promise;
      active -= 1;
    });
    await firstStarted.promise;

    let secondRan = false;
    const second = withLoginAccountSlot(account, async () => {
      active += 1;
      peak = Math.max(peak, active);
      secondRan = true;
      active -= 1;
    });

    await flush();
    expect(secondRan).toBe(false);
    expect(peak).toBe(1);

    release.resolve();
    await first;
    await second;
    expect(secondRan).toBe(true);
    expect(peak).toBe(1);
  });

  it("queues up to the limit and starts waiters in order after release", async () => {
    const account = "slot-queue";
    const release = deferred();
    const firstStarted = deferred();
    const order: string[] = [];
    const gates = Array.from({ length: ACCOUNT_MAX_QUEUE }, () => deferred());
    const operations: Array<Promise<void>> = [];

    operations.push(
      withLoginAccountSlot(account, async () => {
        order.push("active");
        firstStarted.resolve();
        await release.promise;
      }),
    );
    await firstStarted.promise;

    for (const [index, gate] of gates.entries()) {
      operations.push(
        withLoginAccountSlot(account, async () => {
          order.push(`queued-${index}`);
          await gate.promise;
        }),
      );
    }

    await flush();
    expect(order).toEqual(["active"]);

    release.resolve();
    for (const gate of gates) gate.resolve();
    await Promise.all(operations);
    expect(order).toEqual([
      "active",
      ...gates.map((_, index) => `queued-${index}`),
    ]);
  });

  it("rejects overflow fast with retryable auth_busy/503", async () => {
    const account = "slot-overflow";
    const release = deferred();
    const firstStarted = deferred();
    const gates = Array.from({ length: ACCOUNT_MAX_QUEUE }, () => deferred());
    const operations: Array<Promise<void>> = [];

    operations.push(
      withLoginAccountSlot(account, async () => {
        firstStarted.resolve();
        await release.promise;
      }),
    );
    await firstStarted.promise;

    for (const gate of gates) {
      operations.push(
        withLoginAccountSlot(account, async () => {
          await gate.promise;
        }),
      );
    }

    await expect(
      withLoginAccountSlot(account, async () => "overflow"),
    ).rejects.toMatchObject({
      code: "auth_busy",
      statusCode: 503,
    });

    release.resolve();
    for (const gate of gates) gate.resolve();
    await Promise.all(operations);
  });

  it("releases the slot when the operation rejects", async () => {
    const account = "slot-throws";

    await expect(
      withLoginAccountSlot(account, async () => {
        throw new Error("verify failed");
      }),
    ).rejects.toThrow("verify failed");

    await expect(
      withLoginAccountSlot(account, async () => "next"),
    ).resolves.toBe("next");
  });

  it("does not block a different account", async () => {
    const release = deferred();
    const firstStarted = deferred();

    const first = withLoginAccountSlot("slot-account-a", async () => {
      firstStarted.resolve();
      await release.promise;
      return "a";
    });
    await firstStarted.promise;

    await expect(
      withLoginAccountSlot("slot-account-b", async () => "b"),
    ).resolves.toBe("b");

    release.resolve();
    await expect(first).resolves.toBe("a");
  });

  it("normalizes account names for admission", async () => {
    const release = deferred();
    const firstStarted = deferred();

    const first = withLoginAccountSlot("  Owner@Example.com ", async () => {
      firstStarted.resolve();
      await release.promise;
    });
    await firstStarted.promise;

    let secondRan = false;
    const second = withLoginAccountSlot("owner@example.com", async () => {
      secondRan = true;
    });

    await flush();
    expect(secondRan).toBe(false);

    release.resolve();
    await first;
    await second;
    expect(secondRan).toBe(true);
  });
});

describe("loginBackoffMs", () => {
  it("stays at zero until the failure count exceeds the threshold", () => {
    const account = "backoff-ladder";
    const now = 1_000_000;
    expect(loginBackoffMs(account, now)).toBe(0);

    for (let i = 0; i < LOGIN_MAX_PER_ACCOUNT; i += 1) {
      expect(recordLoginFailure(account, now)).toBe(i + 1);
    }
    expect(loginBackoffMs(account, now)).toBe(0);

    expect(recordLoginFailure(account, now)).toBe(LOGIN_MAX_PER_ACCOUNT + 1);
    expect(loginBackoffMs(account, now)).toBe(100);
    expect(recordLoginFailure(account, now)).toBe(LOGIN_MAX_PER_ACCOUNT + 2);
    expect(loginBackoffMs(account, now)).toBe(200);

    for (let i = 0; i < 10; i += 1) recordLoginFailure(account, now);
    expect(loginBackoffMs(account, now)).toBe(500);
  });

  it("does not increment on read and prunes an expired bucket", () => {
    const account = "backoff-expired";
    const now = 2_000_000;
    for (let i = 0; i < LOGIN_MAX_PER_ACCOUNT + 1; i += 1) {
      recordLoginFailure(account, now);
    }
    expect(loginBackoffMs(account, now)).toBe(100);
    expect(loginBackoffMs(account, now)).toBe(100);
    expect(recordLoginFailure(account, now)).toBe(LOGIN_MAX_PER_ACCOUNT + 2);

    const afterWindow = now + LOGIN_WINDOW_MS + 1;
    expect(loginBackoffMs(account, afterWindow)).toBe(0);
    expect(loginBackoffMs(account, afterWindow)).toBe(0);
    expect(recordLoginFailure(account, afterWindow)).toBe(1);
  });
});
