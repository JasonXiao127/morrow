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
});
