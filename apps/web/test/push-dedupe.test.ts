import { describe, expect, it, vi } from "vitest";
import {
  MAX_SEEN_DELIVERIES,
  dedupeKey,
  hasSeenDelivery,
  markDeliverySeen,
  normalizePushPayload,
  rememberDelivery,
  safeInAppPath,
  urlBase64ToUint8Array,
  type DedupeCacheLike,
} from "../src/lib/push-dedupe.js";

class FakeCache implements DedupeCacheLike {
  private readonly entries = new Map<string, unknown>();

  async match(key: string): Promise<unknown> {
    return this.entries.get(key);
  }

  async put(key: string, response: unknown): Promise<void> {
    this.entries.set(key, response);
  }

  async keys(): Promise<unknown[]> {
    return [...this.entries.keys()];
  }

  async delete(key: unknown): Promise<boolean> {
    return this.entries.delete(String(key));
  }

  size(): number {
    return this.entries.size;
  }
}

function factory(cache: FakeCache) {
  return async () => cache;
}

describe("service worker push dedupe", () => {
  it("shows a delivery once and suppresses the replay", async () => {
    const cache = new FakeCache();
    const deliveryId = "01900000-0000-7000-8000-0000000000aa";

    expect(await rememberDelivery(factory(cache), deliveryId)).toBe(true);
    expect(await rememberDelivery(factory(cache), deliveryId)).toBe(false);
    expect(cache.size()).toBe(1);
  });

  it("checks and records a delivery only when the show succeeds", async () => {
    const cache = new FakeCache();
    expect(await hasSeenDelivery(factory(cache), "delivery-late")).toBe(false);
    // A failed show leaves the id unrecorded, so a replay can try again.
    expect(await hasSeenDelivery(factory(cache), "delivery-late")).toBe(false);
    await markDeliverySeen(factory(cache), "delivery-late");
    expect(await hasSeenDelivery(factory(cache), "delivery-late")).toBe(true);
  });

  it("fails open when Cache Storage is unavailable", async () => {
    const result = await rememberDelivery(async () => {
      throw new Error("cache unavailable");
    }, "delivery-1");
    expect(result).toBe(true);
  });

  it("evicts the oldest ids beyond the cap", async () => {
    const cache = new FakeCache();
    for (let index = 0; index < MAX_SEEN_DELIVERIES + 5; index += 1) {
      expect(
        await rememberDelivery(factory(cache), `delivery-${index}`),
      ).toBe(true);
    }
    expect(cache.size()).toBe(MAX_SEEN_DELIVERIES);
    // Oldest ids were evicted, newest remain.
    expect(await cache.match(dedupeKey("delivery-0"))).toBeUndefined();
    expect(
      await cache.match(dedupeKey(`delivery-${MAX_SEEN_DELIVERIES + 4}`)),
    ).toBeDefined();
  });

  it("normalises the payload and keeps unsafe URLs out of notification data", () => {
    const payload = normalizePushPayload({
      title: "Milk",
      body: "Buy milk",
      url: "https://evil.example/steal",
      taskId: "task-1",
      deliveryId: "delivery-1",
      tag: "topic-1",
      badgeCount: 2.8,
      kind: "reminder",
    });
    expect(payload.url).toBe("/today");
    expect(payload.tag).toBe("topic-1");
    expect(payload.badgeCount).toBe(3);
    expect(payload.deliveryId).toBe("delivery-1");

    expect(normalizePushPayload({ url: "/api/secret" }).url).toBe("/today");
    expect(normalizePushPayload({ url: "/tasks/abc" }).url).toBe("/tasks/abc");
    // Any backslash is rejected: "/\evil.example" must not survive as a
    // navigation target (mirrors the pwa.ts MORROW_NAVIGATE guard).
    expect(normalizePushPayload({ url: "/\\evil.example" }).url).toBe("/today");
    expect(normalizePushPayload({ url: "/tasks\\abc" }).url).toBe("/today");
    // Control characters are stripped by URL parsers and can turn a leading
    // slash path into protocol-relative host syntax; reject them outright.
    for (const raw of [
      "/\t/evil.example",
      "/\n/evil.example",
      "/\r\n/evil.example",
      "/tasks/\u0000abc",
      "/tasks/\u001fabc",
      "/tasks/\u007fabc",
    ]) {
      expect(safeInAppPath(raw)).toBeNull();
      expect(normalizePushPayload({ url: raw }).url).toBe("/today");
    }
    expect(safeInAppPath("/tasks/abc")).toBe("/tasks/abc");
    expect(safeInAppPath("https://evil.example")).toBeNull();
    expect(safeInAppPath("//evil.example")).toBeNull();
  });

  it("rejects dot-segment bypasses of the API/events URL denylist", () => {
    for (const url of [
      "/x/../api/events",
      "/x/../api/tasks/task-1",
      "/foo/%2e%2e/api/events",
      "/foo/%2E%2E/api/secret",
      "/x/../events",
      "/x/../events?lastEventId=1",
      "/api",
      "/events/abc",
    ]) {
      expect(normalizePushPayload({ url }).url).toBe("/today");
    }
    expect(safeInAppPath("/x/../api/events")).toBe("/api/events");
    expect(safeInAppPath("/foo/%2e%2e/api/events")).toBe("/api/events");
    expect(normalizePushPayload({ url: "/tasks/../today" }).url).toBe("/today");
    expect(normalizePushPayload({ url: "/tasks/abc" }).url).toBe("/tasks/abc");
  });

  it("decodes the base64url VAPID key used by PushManager", () => {
    const bytes = urlBase64ToUint8Array("AQIDBA");
    expect([...bytes]).toEqual([1, 2, 3, 4]);
  });

  it("never suppresses a delivery without an id", async () => {
    const cache = new FakeCache();
    const cacheFactory = vi.fn(factory(cache));

    expect(await rememberDelivery(cacheFactory, "")).toBe(true);
    expect(cacheFactory).not.toHaveBeenCalled();
    expect(cache.size()).toBe(0);
  });

  it("encodes delivery ids into namespaced cache keys", () => {
    expect(dedupeKey("delivery/with space")).toBe(
      "/__push/delivery%2Fwith%20space",
    );
    expect(dedupeKey("a?b#c")).toBe("/__push/a%3Fb%23c");
  });

  it("supplies safe defaults for an empty payload", () => {
    expect(normalizePushPayload(undefined)).toEqual({
      title: "Morrow",
      body: "A reminder is due.",
      url: "/today",
      deliveryId: "",
      tag: "morrow-reminder",
    });
    expect(
      normalizePushPayload({ title: "   ", kind: "unsupported" }),
    ).toMatchObject({
      title: "Morrow",
      url: "/today",
    });
  });

  it("clamps oversized fields and rejects unsafe nav targets", () => {
    const long = "x".repeat(2_000);
    const payload = normalizePushPayload({
      title: long,
      body: long,
      taskId: long,
      deliveryId: "delivery-9",
      tag: " ",
      badgeCount: 0,
      kind: "digest",
      url: "//evil.example/phish",
    });

    expect(payload.title).toHaveLength(120);
    expect(payload.body).toHaveLength(800);
    expect(payload.taskId).toHaveLength(120);
    expect(payload.tag).toBe("morrow-digest");
    expect(payload.badgeCount).toBe(0);
    expect(payload.kind).toBe("digest");
    expect(payload.url).toBe("/today");
    expect(normalizePushPayload({ url: "/events?lastEventId=1" }).url).toBe(
      "/today",
    );
    expect(normalizePushPayload({ url: "/tasks/abc" }).url).toBe("/tasks/abc");
    expect(
      normalizePushPayload({ taskRev: 7, taskId: "task-1" }).taskRev,
    ).toBe(7);
  });

  it("decodes unpadded and url-safe base64 bytes", () => {
    expect([...urlBase64ToUint8Array("SGVsbG8")]).toEqual([
      ...new TextEncoder().encode("Hello"),
    ]);
    expect([...urlBase64ToUint8Array("-_8")]).toEqual([251, 255]);
  });

  it("accepts proposal pushes and keeps explicit tags and safe review urls", () => {
    const payload = normalizePushPayload({
      title: "Hermes proposal ready",
      body: "Review 2 changes",
      url: "/today?review=proposal-1",
      taskId: null,
      deliveryId: "proposal:proposal-1",
      tag: "server-topic",
      kind: "proposal",
    });
    expect(payload.kind).toBe("proposal");
    expect(payload.url).toBe("/today?review=proposal-1");
    expect(payload.deliveryId).toBe("proposal:proposal-1");
    // An explicit payload tag always wins over the kind default.
    expect(payload.tag).toBe("server-topic");
    // A null taskId (proposal payloads carry none) is dropped, not coerced.
    expect(payload.taskId).toBeUndefined();
    expect(payload.taskRev).toBeUndefined();
  });

  it("coalesces untagged proposals under one default tag, like digests", () => {
    expect(normalizePushPayload({ kind: "proposal" }).tag).toBe(
      "morrow-proposal",
    );
    expect(
      normalizePushPayload({
        kind: "proposal",
        deliveryId: "proposal:proposal-1",
        tag: " ",
      }).tag,
    ).toBe("morrow-proposal");
  });

  it("rejects unsafe proposal urls with the same guards as reminders", () => {
    for (const url of [
      "https://evil.example/steal",
      "//evil.example/phish",
      "/\\evil.example",
      "/today\\review",
      "/api/proposals",
      "/events?lastEventId=1",
    ]) {
      expect(normalizePushPayload({ kind: "proposal", url }).url).toBe(
        "/today",
      );
    }
  });

  it("coalesces untagged digests under one tag, singles under their delivery", () => {
    expect(
      normalizePushPayload({ kind: "digest", body: "3 due today" }).tag,
    ).toBe("morrow-digest");
    expect(
      normalizePushPayload({ kind: "digest", deliveryId: "d-1" }).tag,
    ).toBe("morrow-digest");
    expect(normalizePushPayload({ kind: "reminder" }).tag).toBe(
      "morrow-reminder",
    );
  });
});
