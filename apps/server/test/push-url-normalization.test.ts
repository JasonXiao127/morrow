/**
 * Server-side mirror hardening for web audit finding 12.
 *
 * Push payload URL validation checks the normalized pathname and returns a
 * normalized target, so dot-segment/encoded traversal cannot reach the API
 * or SSE event endpoints.
 */
import { describe, expect, it } from "vitest";
import { serializePushPayload } from "../src/push.js";

function serializedUrl(url: string): string {
  const payload = JSON.parse(
    serializePushPayload({
      title: "Mirror URL guard",
      body: "body",
      url,
      taskId: "task-1",
      deliveryId: "delivery-url",
      kind: "reminder",
    }),
  ) as { url: string };
  return payload.url;
}

describe("push payload URL guard normalization", () => {
  it("rejects dot-segment and encoded bypasses of the API/events denylist", () => {
    for (const url of [
      "/x/../api/events",
      "/x/../api/tasks/task-1",
      "/foo/%2e%2e/api/events",
      "/foo/%2E%2E/api/secret",
      "/x/../events",
      "/x/../events?lastEventId=1",
      "/api/secret",
      "/api/events?lastEventId=1",
      "/events?lastEventId=1",
      "/events/abc",
      "/api",
    ]) {
      expect(serializedUrl(url), url).toBe("/today");
    }
    expect(serializedUrl("/tasks/../today")).toBe("/today");
    expect(serializedUrl("/tasks/abc")).toBe("/tasks/abc");
  });
});
