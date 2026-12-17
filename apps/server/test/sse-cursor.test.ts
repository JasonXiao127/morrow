/**
 * SSE cursor integrity (Phase 3).
 *
 * - A future `Last-Event-ID` (reconnect after a restore to an older DB) must
 *   clamp to MAX(seq), not poison the stream forever.
 * - A malformed cursor fresh-connects at MAX(seq) and emits `resync`.
 * - A replay backlog longer than REPLAY_MAX emits one `resync`
 *   (`replay_truncated`) and continues live from MAX(seq) instead of silently
 *   skipping the middle of the backlog.
 * - Register-before-replay: rows published while a replay is in flight are
 *   buffered and flushed in seq order — strictly increasing, no dupes/gaps.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import {
  connectedSseClients,
  REPLAY_SCAN_CAP,
  resolveSseCursor,
  visibleBacklogExceedsReplayMax,
} from "../src/sse.js";

const PASSWORD = "correct-horse-battery-staple-sse-cursor-01";
const SETUP_TOKEN = "test-setup-token-sse-cursor-01";

let dir = "";
let app: FastifyInstance;
let baseUrl = "";
let cookie = "";
let ownerId = "";
const savedEnv: Record<string, string | undefined> = {};

interface Stream {
  text: () => string;
  waitFor: (needle: string, timeoutMs?: number) => Promise<string>;
  destroy: () => void;
}

function openStream(opts: { lastEventId?: string; query?: string } = {}): Stream {
  let buffer = "";
  const waiters = new Set<() => void>();
  const notify = () => {
    for (const waiter of [...waiters]) waiter();
  };
  const headers: Record<string, string> = {
    cookie,
    accept: "text/event-stream",
  };
  if (opts.lastEventId !== undefined) headers["last-event-id"] = opts.lastEventId;
  const request = http.get(
    `${baseUrl}/api/events${opts.query ?? ""}`,
    { headers },
    (response) => {
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        buffer += chunk;
        notify();
      });
    },
  );
  request.on("error", () => {
    // destroy() from test teardown is expected
  });
  const waitFor = (needle: string, timeoutMs = 5_000): Promise<string> => {
    if (buffer.includes(needle)) return Promise.resolve(buffer);
    return new Promise<string>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const check = () => {
        if (!buffer.includes(needle)) return;
        if (timer !== undefined) clearTimeout(timer);
        waiters.delete(check);
        resolve(buffer);
      };
      timer = setTimeout(() => {
        waiters.delete(check);
        reject(
          new Error(
            `stream did not receive ${needle}; got ${buffer.slice(0, 600)}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      waiters.add(check);
    });
  };
  return {
    text: () => buffer,
    waitFor,
    destroy: () => request.destroy(),
  };
}

function helloCursor(text: string): number {
  const m = /"cursor":(\d+)/.exec(text);
  expect(m, `no hello cursor in: ${text.slice(0, 300)}`).toBeTruthy();
  return Number(m![1]);
}

function activitySeqs(text: string): number[] {
  return [...text.matchAll(/"v":1,"id":"(\d+)"/g)].map((m) => Number(m[1]));
}

function maxSeq(): number {
  const row = getDb()
    .prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM activity")
    .get() as { m: number };
  return row.m;
}

/** Insert `n` activity rows visible to the owner (actor_id = owner). */
function seedActivity(n: number, prefix: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO activity
       (actor, actor_id, action, entity_type, entity_id, before_json, after_json, summary, created_at)
     VALUES ('owner', ?, 'task.create', 'task', ?, NULL, '{"rev":1}', ?, ?)`,
  );
  const tx = db.transaction(() => {
    for (let i = 0; i < n; i += 1) {
      stmt.run(ownerId, `${prefix}-${i}`, `seed ${prefix}-${i}`, now);
    }
  });
  tx();
}

/** Insert `n` activity rows invisible to the owner (other actor, unknown entity). */
function seedInvisible(n: number, prefix: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO activity
       (actor, actor_id, action, entity_type, entity_id, before_json, after_json, summary, created_at)
     VALUES ('user', 'someone-else', 'task.create', 'mystery', ?, NULL, NULL, ?, ?)`,
  );
  const tx = db.transaction(() => {
    for (let i = 0; i < n; i += 1) {
      stmt.run(`${prefix}-${i}`, `seed ${prefix}-${i}`, now);
    }
  });
  tx();
}

async function settle(): Promise<void> {
  await vi.waitFor(
    () => expect(connectedSseClients()).toBe(0),
    { timeout: 5_000 },
  );
}

beforeAll(async () => {
  for (const key of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-sse-cursor-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://127.0.0.1:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  resetConfigCache();
  closeDb();
  app = await buildApp();
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  const body = setup.json() as { user: { id: string } };
  ownerId = body.user.id;
  const setCookie = setup.headers["set-cookie"];
  const first = Array.isArray(setCookie) ? setCookie[0] : String(setCookie);
  cookie = String(first).split(";")[0] as string;
  baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
});

afterAll(async () => {
  try {
    await app.close();
  } catch {
    // ignore
  }
  closeDb();
  resetConfigCache();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("resolveSseCursor (pure clamp rules)", () => {
  it("fresh-connects at maxSeq when absent or empty", () => {
    expect(resolveSseCursor(undefined, 42)).toEqual({ cursor: 42, replay: false });
    expect(resolveSseCursor("", 42)).toEqual({ cursor: 42, replay: false });
    expect(resolveSseCursor("  ", 0)).toEqual({ cursor: 0, replay: false });
  });

  it("malformed (non-numeric) fresh-connects with resync", () => {
    expect(resolveSseCursor("abc", 42)).toEqual({
      cursor: 42,
      replay: false,
      resync: "malformed_cursor",
    });
  });

  it("truncates fractional cursors toward zero (parseInt behaviour)", () => {
    expect(resolveSseCursor("12.9", 42)).toEqual({ cursor: 12, replay: true });
  });

  it("clamps negative cursors to 0 and replays", () => {
    expect(resolveSseCursor("-5", 42)).toEqual({ cursor: 0, replay: true });
  });

  it("clamps future and unsafe-huge cursors to maxSeq with resync", () => {
    expect(resolveSseCursor("999999", 42)).toEqual({
      cursor: 42,
      replay: false,
      resync: "cursor_clamped",
    });
    expect(resolveSseCursor("99999999999999999999", 42)).toEqual({
      cursor: 42,
      replay: false,
      resync: "cursor_clamped",
    });
    expect(resolveSseCursor("999999999999999999999999999999", 42).cursor).toBe(42);
  });

  it("passes in-range cursors through for replay, no resync", () => {
    expect(resolveSseCursor("42", 42)).toEqual({ cursor: 42, replay: true });
    expect(resolveSseCursor("0", 42)).toEqual({ cursor: 0, replay: true });
  });
});

describe("SSE cursor integrity over HTTP", () => {
  it("future Last-Event-ID clamps to MAX(seq), resyncs, and live rows still arrive", async () => {
    seedActivity(3, "future-seed");
    const expected = maxSeq();
    const stream = openStream({ lastEventId: "999999" });
    try {
      const text = await stream.waitFor("event: resync");
      expect(helloCursor(text)).toBe(expected);
      expect(text).toContain('"type":"resync"');
      expect(text).toContain('"reason":"cursor_clamped"');
      expect(text).toContain(`"cursor":${expected}`);

      // The poisoned-cursor defect: without the clamp this publish is
      // skipped forever (seq <= lastSeq) and only a page reload heals.
      const id = newId();
      const created = await app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: { cookie },
        payload: { id, title: "After clamp" },
      });
      expect(created.statusCode).toBe(201);
      await stream.waitFor(id);
    } finally {
      stream.destroy();
    }
    await settle();
  });

  it("malformed Last-Event-ID fresh-connects at MAX(seq) with resync", async () => {
    const expected = maxSeq();
    const stream = openStream({ query: "?lastEventId=not-a-number" });
    try {
      const text = await stream.waitFor("event: resync");
      expect(helloCursor(text)).toBe(expected);
      expect(text).toContain('"reason":"malformed_cursor"');
      expect(activitySeqs(stream.text())).toEqual([]);
    } finally {
      stream.destroy();
    }
    await settle();
  });

  it("fractional cursor replays from the truncated position", async () => {
    seedActivity(3, "frac-seed");
    const top = maxSeq();
    const stream = openStream({ lastEventId: `${top - 3}.9` });
    try {
      await stream.waitFor("frac-seed-2");
      const text = stream.text();
      expect(text).not.toContain('"reason":"resync"');
      // "12.9" truncates to 12: exactly the three newest rows replay.
      expect(activitySeqs(text)).toEqual([top - 2, top - 1, top]);
    } finally {
      stream.destroy();
    }
    await settle();
  });

  it("negative cursor clamps to 0 and replays visible history", async () => {
    const top = maxSeq();
    const stream = openStream({ lastEventId: "-5" });
    try {
      await stream.waitFor("event: hello");
      // The newest replayed row arriving means the ordered replay finished.
      await stream.waitFor(`"v":1,"id":"${top}"`);
      const seqs = activitySeqs(stream.text());
      expect(seqs.length).toBeGreaterThan(0);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(new Set(seqs).size).toBe(seqs.length);
      expect(stream.text()).not.toContain('"reason":"resync"');
    } finally {
      stream.destroy();
    }
    await settle();
  });

  it("publishes during a large replay arrive strictly ordered with no dupes (register-before-replay)", async () => {
    seedActivity(2_000, "hammer-seed");
    const stream = openStream({ lastEventId: "0" });
    try {
      await stream.waitFor("event: hello");
      const ids: string[] = [];
      const creates = Array.from({ length: 15 }, async () => {
        const id = newId();
        ids.push(id);
        const res = await app.inject({
          method: "POST",
          url: "/api/tasks",
          headers: { cookie },
          payload: { id, title: `Hammer ${id}` },
        });
        expect(res.statusCode).toBe(201);
      });
      await Promise.all(creates);
      for (const id of ids) {
        await stream.waitFor(id);
      }
      await stream.waitFor("hammer-seed-1999");
      const text = stream.text();
      const seqs = activitySeqs(text);
      // Strictly increasing ⇒ replayed rows were not overtaken by live rows
      // and buffered publishes flushed in order without duplicates.
      for (let i = 1; i < seqs.length; i += 1) {
        expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
      }
      const seeded = [...text.matchAll(/"id":"hammer-seed-(\d+)"/g)].length;
      expect(seeded).toBe(2_000);
      expect(text).not.toContain('"reason":"resync"');
    } finally {
      stream.destroy();
    }
    await settle();
  });

  it("backlog longer than REPLAY_MAX resyncs once and continues live from MAX(seq)", async () => {
    // Push the visible (actor = owner) backlog past 5000.
    const visible = (): number =>
      (getDb()
        .prepare("SELECT COUNT(*) AS n FROM activity WHERE actor_id = ?")
        .get(ownerId) as { n: number }).n;
    let guard = 0;
    while (visible() <= 5_050 && guard < 10) {
      seedActivity(1_000, `trunc-seed-${guard}`);
      guard += 1;
    }
    expect(visible()).toBeGreaterThan(5_000);
    const expected = maxSeq();
    const stream = openStream({ lastEventId: "0" });
    try {
      const text = await stream.waitFor('"reason":"replay_truncated"');
      expect(helloCursor(text)).toBe(expected);
      // No replayed activity frames: the truncated middle is healed by the
      // client's bootstrap refetch, not by 5000 doomed frames + a live jump.
      expect(activitySeqs(stream.text())).toEqual([]);
      expect(text).toContain("event: resync");

      const id = newId();
      const created = await app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: { cookie },
        payload: { id, title: "After truncation" },
      });
      expect(created.statusCode).toBe(201);
      await stream.waitFor(id);
      const seqs = activitySeqs(stream.text());
      expect(seqs.length).toBe(1);
    } finally {
      stream.destroy();
    }
    await settle();
  });

  it("scan cap treats an invisible-heavy backlog as exceeding replay max", async () => {
    const startSeq = maxSeq();
    seedInvisible(30, "invisible-seed");
    // Injected small cap: scanning past 10 raw rows reports exceeded even
    // though none of the 30 seeded rows is visible to the owner.
    expect(
      visibleBacklogExceedsReplayMax(startSeq, ownerId, { scanCap: 10 }),
    ).toBe(true);
    // Exactness below the cap is unchanged: the same range fully scanned
    // counts zero visible rows and does not exceed.
    expect(
      visibleBacklogExceedsReplayMax(startSeq, ownerId, { scanCap: 100 }),
    ).toBe(false);
    expect(REPLAY_SCAN_CAP).toBe(25_000);
  });
});
