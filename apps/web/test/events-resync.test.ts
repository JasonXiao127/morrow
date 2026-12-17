import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectActivityStream,
  isRelevantActivityEvent,
  parseResyncFrame,
  RESYNC_EVENT,
  onActivityResync,
  type ActivityResync,
} from "../src/lib/events.js";
import { queryClient } from "../src/lib/query.js";
import { fakeWindow } from "./helpers.js";

type Listener = (event: { data: string; lastEventId: string }) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  readyState = 1;
  onmessage: Listener | null = null;
  onerror: ((event: Event) => void) | null = null;
  onopen: (() => void) | null = null;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, data: string, lastEventId = ""): void {
    const event = { data, lastEventId };
    for (const listener of this.listeners.get(type) ?? []) listener(event);
    if (type === "message" && this.onmessage) this.onmessage(event);
  }

  close(): void {
    this.readyState = 2;
  }
}

const RESYNC_FRAME = JSON.stringify({
  v: 1,
  type: "resync",
  at: "2026-12-12T00:00:00.000Z",
  cursor: 42,
  reason: "replay_truncated",
});

beforeEach(() => {
  FakeEventSource.instances = [];
  const win = Object.assign(fakeWindow(), {
    EventSource: FakeEventSource,
    location: { origin: "http://localhost:3000" },
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal("EventSource", FakeEventSource);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isRelevantActivityEvent", () => {
  it("treats user timezone events as task-cache relevant", () => {
    expect(
      isRelevantActivityEvent({
        type: "user.timezone",
        entity: { kind: "user", id: "u1", rev: 0 },
      }),
    ).toBe(true);
    expect(
      isRelevantActivityEvent({
        type: "task.timezone.rebase",
        entity: { kind: "task", id: "t1", rev: 2 },
      }),
    ).toBe(true);
    expect(
      isRelevantActivityEvent({
        type: "session.revoked",
        entity: { kind: "session", id: "s1", rev: 0 },
      }),
    ).toBe(false);
  });
});

describe("parseResyncFrame", () => {
  it("parses a well-formed resync frame", () => {
    expect(parseResyncFrame(RESYNC_FRAME)).toEqual({
      v: 1,
      type: "resync",
      at: "2026-12-12T00:00:00.000Z",
      cursor: 42,
      reason: "replay_truncated",
    });
  });

  it("rejects malformed frames", () => {
    expect(parseResyncFrame("not json")).toBeNull();
    expect(parseResyncFrame(JSON.stringify({ v: 2, type: "resync", cursor: 1 }))).toBeNull();
    expect(parseResyncFrame(JSON.stringify({ v: 1, type: "resync", cursor: -1 }))).toBeNull();
    expect(parseResyncFrame(JSON.stringify({ v: 1, type: "resync", cursor: 1.5 }))).toBeNull();
    expect(parseResyncFrame(JSON.stringify({ v: 1, type: "hello", cursor: 1 }))).toBeNull();
  });
});

describe("connectActivityStream resync handling", () => {
  it("invalidates all queries, fires callbacks, and adopts the frame cursor", () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const onResync = vi.fn<(resync: ActivityResync) => void>();
    const windowResyncs: ActivityResync[] = [];
    const off = onActivityResync((resync) => windowResyncs.push(resync));

    const handle = connectActivityStream({ onResync });
    const source = FakeEventSource.instances[0]!;
    source.emit("resync", RESYNC_FRAME, "42");

    expect(onResync).toHaveBeenCalledTimes(1);
    expect(onResync.mock.calls[0]![0]).toMatchObject({
      cursor: 42,
      reason: "replay_truncated",
    });
    expect(windowResyncs).toHaveLength(1);
    expect(windowResyncs[0]!.cursor).toBe(42);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith();

    // Reconnect must send the healed cursor, not any poisoned prior value.
    handle.reconnect();
    const reopened = FakeEventSource.instances[1]!;
    expect(reopened.url).toContain("lastEventId=42");

    handle.close();
    off();
  });

  it("ignores malformed resync frames without invalidating", () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const onResync = vi.fn<(resync: ActivityResync) => void>();
    const handle = connectActivityStream({ onResync });
    const source = FakeEventSource.instances[0]!;
    source.emit("resync", "{broken", "42");
    expect(onResync).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    handle.close();
  });

  it("exports the morrow:resync event name", () => {
    expect(RESYNC_EVENT).toBe("morrow:resync");
  });
});
