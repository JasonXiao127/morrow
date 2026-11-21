import { describe, expect, it } from "vitest";
import {
  initialSortKey,
  isSortKey,
  rebalanceSortKeys,
  sortKeyBetween,
} from "../src/index.js";

describe("sort key rebalance", () => {
  it("spreads 200 rows in strictly increasing order", () => {
    const keys = rebalanceSortKeys(200);
    expect(keys).toHaveLength(200);
    expect(new Set(keys).size).toBe(200);
    for (const key of keys) expect(isSortKey(key)).toBe(true);
    for (let i = 1; i < keys.length; i += 1) {
      expect(keys[i]! > keys[i - 1]!).toBe(true);
    }
    // Room remains for a further append after the spread.
    expect(() => sortKeyBetween(keys[keys.length - 1]!, null)).not.toThrow();
  });

  it("keeps an append-only list usable past 95 midpoints only after rebalance", () => {
    let key = initialSortKey();
    let splits = 0;
    while (splits < 200) {
      try {
        key = sortKeyBetween(key, null);
        splits += 1;
      } catch {
        break;
      }
    }
    expect(splits).toBeGreaterThan(80);
    expect(splits).toBeLessThan(200);
    const keys = rebalanceSortKeys(splits + 1);
    expect(() => sortKeyBetween(keys[keys.length - 1]!, null)).not.toThrow();
  });

  it("rejects invalid counts", () => {
    expect(() => rebalanceSortKeys(-1)).toThrow();
    expect(() => rebalanceSortKeys(1.5)).toThrow();
    expect(rebalanceSortKeys(0)).toEqual([]);
  });
});
