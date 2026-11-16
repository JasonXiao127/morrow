import { describe, expect, it } from "vitest";
import {
  markQueryCacheRestored,
  waitForQueryCacheRestore,
} from "@/lib/query-persistence";

describe("query cache restore guard", () => {
  it("does not leave the router waiting after a restore signal", async () => {
    markQueryCacheRestored();
    await expect(waitForQueryCacheRestore(50)).resolves.toBeUndefined();
  });
});
