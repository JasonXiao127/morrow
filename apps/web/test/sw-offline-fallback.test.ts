import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The service worker cannot be imported in Vitest (Workbox globals), so pin
 * the offline contracts at source level: one-shot sync wake-up is
 * page-mediated, navigations fall back instead of erroring, and the
 * /api + /caldav denylist stays intact.
 */
const source = readFileSync(
  fileURLToPath(new URL("../src/sw.ts", import.meta.url)),
  "utf8",
);

describe("service worker offline hardening", () => {
  it("wakes clients from the morrow-outbox sync handler without replaying itself", () => {
    expect(source).toContain('"sync"');
    expect(source).toContain('event.tag !== "morrow-outbox"');
    expect(source).toContain('client.postMessage({ type: "morrow:outbox-sync" })');
    // Page-mediated only: the worker never imports the outbox or its database.
    expect(source).not.toContain('getDb(');
    expect(source).not.toContain('from "./lib/outbox"');
  });

  it("serves a fallback document on navigation precache miss", () => {
    expect(source).toContain("setCatchHandler");
    expect(source).toContain("matchPrecache");
    expect(source).toContain("You're offline — reopen Morrow when connected");
    expect(source).toContain('request.mode !== "navigate"');
  });

  it("keeps the /api and /caldav navigation denylist", () => {
    expect(source).toContain("/^\\/api\\//");
    expect(source).toContain("/^\\/caldav(?:\\/|$)/");
    expect(source).toContain("new NetworkOnly()");
  });
});
