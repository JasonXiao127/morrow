/**
 * External notification channels: schema-backed CRUD/masking/per-user
 * isolation, URL guard/SSRF rules, ntfy + webhook adapters (payloads, auth,
 * privacy mode, redirect refusal, status classification), scheduler
 * delivery/quiet-hours/retry/dead/send-time access recheck, digest and
 * Hermes dispatch, and JSON backup exclusion.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb, openDatabase, type MorrowDatabase } from "@morrow/db";
import { newId } from "@morrow/shared";
import { BACKUP_EXCLUDED_TABLES } from "../src/backupFormat.js";
import { readBackupDataFromDb } from "../src/backupDb.js";
import { resetConfigCache } from "../src/config.js";
import { cancelPendingDeliveriesForTask } from "../src/deliveries.js";
import { maybeSendDigests } from "../src/digests.js";
import { notifyProposalCreated } from "../src/hermesNotify.js";
import { buildApp } from "../src/index.js";
import {
  sendDirectNotificationTargets,
  sendNotificationToTarget,
  sendClaimedDeliveriesUnified,
  validateNotificationConfig,
  type NotificationEvent,
  type NotificationHttpRequest,
  type NotificationResolvedTarget,
  type NotificationTargetRecord,
  type NotificationHttpTransport,
} from "../src/notifications.js";
import {
  createNotificationTarget,
  deleteNotificationTarget,
  getNotificationTargetRow,
  listNotificationTargets,
  maskNotificationTarget,
  updateNotificationTarget,
} from "../src/notificationTargets.js";
import {
  claimDeliveries,
  enqueueDueWork,
  runSchedulerTick,
} from "../src/scheduler.js";
import type { PushConfig } from "../src/push.js";

const OWNER_ID = "01900000-0000-7000-8000-000000000101";
const MEMBER_ID = "01900000-0000-7000-8000-000000000102";
const FIXED_NOW = new Date("2026-11-08T12:00:00.000Z");
const NOW_ISO = FIXED_NOW.toISOString();
const APP_URL = "https://morrow.example.com";
const VAPID_OFF: PushConfig = {
  enabled: false,
  publicKey: null,
  privateKey: null,
  subject: "mailto:test@example.com",
};
const PUBLIC_URL_OPTS = {
  allowHttp: true,
  allowPrivate: true,
  resolveHost: async () => ["93.184.216.34"],
};

interface RecordedCall {
  request: NotificationHttpRequest;
  resolved: NotificationResolvedTarget;
}

function recordingTransport(
  response:
    | { statusCode: number; headers?: Record<string, string> }
    | ((request: NotificationHttpRequest) => Promise<{ statusCode: number }>) = {
    statusCode: 200,
  },
): { calls: RecordedCall[]; transport: NotificationHttpTransport } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    transport: async (request, resolved) => {
      calls.push({
        request: {
          ...request,
          headers: { ...request.headers },
          body: request.body,
        },
        resolved: { ...resolved },
      });
      if (typeof response === "function") return await response(request);
      return {
        statusCode: response.statusCode,
        headers: response.headers,
      };
    },
  };
}

function memDb(): MorrowDatabase {
  const database = openDatabase({ path: ":memory:" });
  const now = "2026-01-01T00:00:00.000Z";
  const addUser = (
    id: string,
    username: string,
    role: "owner" | "member",
    timezone = "UTC",
  ) =>
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
         VALUES (?, ?, 'not-a-real-hash', ?, ?, ?, ?)`,
      )
      .run(id, username, role, timezone, now, now);
  addUser(OWNER_ID, "owner", "owner");
  addUser(MEMBER_ID, "member", "member");
  return database;
}

function targetRow(
  database: MorrowDatabase,
  userId: string,
  id: string,
): NotificationTargetRecord {
  const row = getNotificationTargetRow(database.sqlite, userId, id);
  if (!row) throw new Error("target row missing");
  return row;
}

function makeTarget(
  database: MorrowDatabase,
  opts: {
    userId?: string;
    kind?: "ntfy" | "webhook";
    config?: Record<string, unknown>;
    secret?: string | null;
    privacyMode?: boolean;
    enabled?: boolean;
    label?: string;
  } = {},
): NotificationTargetRecord {
  const kind = opts.kind ?? "ntfy";
  const config =
    opts.config ??
    (kind === "ntfy"
      ? { baseUrl: "https://ntfy.example.com", topic: "morrow-test", priority: 3 }
      : { url: "https://hooks.example.com/morrow", authMode: "hmac" });
  const created = createNotificationTarget(
    database.sqlite,
    opts.userId ?? OWNER_ID,
    {
      kind,
      label: opts.label ?? "Test target",
      enabled: opts.enabled ?? true,
      privacyMode: opts.privacyMode ?? false,
      config,
      ...(opts.secret !== undefined ? { secret: opts.secret } : {}),
    },
    { now: FIXED_NOW, urlOpts: PUBLIC_URL_OPTS },
  );
  return targetRow(database, opts.userId ?? OWNER_ID, created.id);
}

function reminderEvent(overrides: Partial<NotificationEvent> = {}): NotificationEvent {
  return {
    kind: "reminder",
    title: "Buy milk",
    body: "Reminder due now",
    url: "/tasks/task-1",
    priority: 2,
    tag: "batch-tag",
    deliveryId: "delivery-1",
    taskId: "task-1",
    ...overrides,
  };
}

function insertTask(
  database: MorrowDatabase,
  opts: {
    id?: string;
    userId?: string;
    listId?: string | null;
    title?: string;
    priority?: number;
    allDay?: boolean;
    timezone?: string | null;
    dueAt?: string | null;
    dueDate?: string | null;
    status?: string;
  } = {},
): string {
  const id = opts.id ?? newId();
  const now = "2026-01-01T00:00:00.000Z";
  database.sqlite
    .prepare(
      `INSERT INTO tasks
         (id, user_id, list_id, title, status, priority, all_day, timezone,
          due_at, due_date, recurrence_mode, clamp_policy, missed_count,
          occurrence_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'schedule', 'skip', 0, 0, ?, ?)`,
    )
    .run(
      id,
      opts.userId ?? OWNER_ID,
      opts.listId ?? null,
      opts.title ?? "Test reminder",
      opts.status ?? "open",
      opts.priority ?? 1,
      opts.allDay ? 1 : 0,
      opts.timezone === undefined ? "UTC" : opts.timezone,
      opts.dueAt ?? null,
      opts.dueDate ?? null,
      now,
      now,
    );
  return id;
}

function addProposal(
  database: MorrowDatabase,
  id: string,
  userId: string,
  status: string,
): void {
  database.sqlite
    .prepare(
      `INSERT INTO proposals
         (id, user_id, conversation_id, summary, operations_json, base_rev,
          payload_hash, expires_at, status, applied_rev, applied_activity_id,
          rev, created_at, updated_at, deleted_at)
       VALUES (?, ?, NULL, 'Summary', '[]', NULL, 'hash-test',
               '2026-11-09T12:00:00.000Z', ?, NULL, NULL, 1, ?, ?, NULL)`,
    )
    .run(id, userId, status, NOW_ISO, NOW_ISO);
}

function setSettingRow(
  database: MorrowDatabase,
  key: string,
  value: unknown,
): void {
  database.sqlite
    .prepare(
      `INSERT INTO settings (key, value, rev, updated_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value,
         rev = settings.rev + 1, updated_at = excluded.updated_at, deleted_at = NULL`,
    )
    .run(key, JSON.stringify(value), NOW_ISO);
}

const savedEnv: Record<string, string | undefined> = {};

function saveAndDeleteEnv(keys: string[]): void {
  for (const key of keys) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    delete process.env[key];
  }
}

function restoreEnv(): void {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const key of Object.keys(savedEnv)) delete savedEnv[key];
}

// ---------------------------------------------------------------------------
// Direct adapter tests
// ---------------------------------------------------------------------------

describe("notification adapters", () => {
  const databases: MorrowDatabase[] = [];
  const setup = (): MorrowDatabase => {
    const database = memDb();
    databases.push(database);
    return database;
  };
  afterEach(() => {
    while (databases.length > 0) databases.pop()?.close();
  });

  it("URL guard rejects http/private by default, allows opt-ins, always blocks metadata", () => {
    expect(() =>
      validateNotificationConfig(
        "ntfy",
        { baseUrl: "http://example.com", topic: "t1" },
        { allowHttp: false, allowPrivate: false },
      ),
    ).toThrow(/NOTIFY_ALLOW_HTTP=1/);
    expect(() =>
      validateNotificationConfig(
        "ntfy",
        { baseUrl: "http://example.com", topic: "t1" },
        { allowHttp: true, allowPrivate: false },
      ),
    ).not.toThrow();
    expect(() =>
      validateNotificationConfig(
        "webhook",
        { url: "https://192.168.1.20:8080/hook" },
        { allowHttp: true, allowPrivate: false },
      ),
    ).toThrow(/NOTIFY_ALLOW_PRIVATE=1/);
    expect(() =>
      validateNotificationConfig(
        "webhook",
        { url: "https://192.168.1.20:8080/hook" },
        { allowHttp: true, allowPrivate: true },
      ),
    ).not.toThrow();
    expect(() =>
      validateNotificationConfig(
        "webhook",
        { url: "http://ntfy:80/hook" },
        { allowHttp: true, allowPrivate: true },
      ),
    ).not.toThrow();
    for (const url of [
      "https://169.254.169.254/latest/meta-data",
      "http://169.254.169.254/latest/meta-data",
      "http://metadata.google.internal/",
      "https://192.0.0.192/",
    ]) {
      expect(
        () =>
          validateNotificationConfig(
            "webhook",
            { url },
            { allowHttp: true, allowPrivate: true },
          ),
        url,
      ).toThrow();
    }
  });

  it("ntfy sends JSON publish with bearer token, priority mapping and click URL", async () => {
    const database = setup();
    const target = makeTarget(database, {
      kind: "ntfy",
      config: {
        baseUrl: "https://ntfy.example.com",
        topic: "morrow-alerts",
        priority: 4,
      },
      secret: "ntfy-token-secret",
    });
    const { calls, transport } = recordingTransport({ statusCode: 200 });
    const result = await sendNotificationToTarget(
      database.sqlite,
      target,
      reminderEvent(),
      {
        now: FIXED_NOW,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport,
      },
    );
    expect(result).toMatchObject({ status: "sent", statusCode: 200 });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.request.url.toString()).toBe("https://ntfy.example.com/");
    expect(call.request.headers["authorization"]).toBe(
      "Bearer ntfy-token-secret",
    );
    expect(call.resolved.address).toBe("93.184.216.34");
    const payload = JSON.parse(call.request.body) as Record<string, unknown>;
    expect(payload).toMatchObject({
      topic: "morrow-alerts",
      title: "Buy milk",
      message: "Reminder due now",
      priority: 4,
      markdown: false,
      click: `${APP_URL}/tasks/task-1`,
      tags: ["batch-tag"],
    });
    const updated = targetRow(database, OWNER_ID, target.id);
    expect(updated.fail_count).toBe(0);
    expect(updated.last_status).toBe("sent");
    expect(updated.last_success_at).toBe(NOW_ISO);
    expect(updated.last_error).toBeNull();
    expect(JSON.stringify(maskNotificationTarget(updated))).not.toContain(
      "ntfy-token-secret",
    );
  });

  it("ntfy privacy mode replaces title/body/click; priority maps from event when config omits it", async () => {
    const database = setup();
    const target = makeTarget(database, {
      kind: "ntfy",
      config: { baseUrl: "https://ntfy.example.com", topic: "public-topic" },
      privacyMode: true,
    });
    const { calls, transport } = recordingTransport({ statusCode: 200 });
    await sendNotificationToTarget(
      database.sqlite,
      target,
      reminderEvent({ title: "SECRET-TITLE", body: "SECRET-BODY", priority: 3 }),
      { now: FIXED_NOW, appUrl: APP_URL, urlOpts: PUBLIC_URL_OPTS, transport },
    );
    const payload = JSON.parse(calls[0]!.request.body) as Record<string, unknown>;
    expect(payload).toMatchObject({
      title: "Reminder due in Morrow",
      message: "Open Morrow to see the details.",
      click: `${APP_URL}/today`,
      priority: 5,
      markdown: false,
    });
    expect(calls[0]!.request.body).not.toContain("SECRET-");
    expect(calls[0]!.request.headers["authorization"]).toBeUndefined();
  });

  it("classifies ntfy 204 sent, 429 retry, 403 dead and records health", async () => {
    const database = setup();
    const target = makeTarget(database, { kind: "ntfy" });
    for (const [statusCode, expected] of [
      [204, "sent"],
      [429, "retry"],
      [403, "dead"],
    ] as const) {
      const { transport } = recordingTransport({ statusCode });
      const result = await sendNotificationToTarget(
        database.sqlite,
        target,
        reminderEvent(),
        { now: FIXED_NOW, appUrl: APP_URL, urlOpts: PUBLIC_URL_OPTS, transport },
      );
      expect(result.status, String(statusCode)).toBe(expected);
      expect(result.statusCode).toBe(statusCode);
    }
    const updated = targetRow(database, OWNER_ID, target.id);
    expect(updated.fail_count).toBe(2);
    expect(updated.last_status).toBe("403");
    expect(updated.last_error).toContain("403");
  });

  it("webhook signs generic JSON with HMAC-SHA256 and never exposes the secret", async () => {
    const database = setup();
    const secret = "webhook-hmac-secret";
    const target = makeTarget(database, {
      kind: "webhook",
      config: {
        url: "https://hooks.example.com/morrow?channel=1",
        authMode: "hmac",
      },
      secret,
    });
    const { calls, transport } = recordingTransport({ statusCode: 201 });
    const result = await sendNotificationToTarget(
      database.sqlite,
      target,
      reminderEvent({ kind: "digest", title: "Digest", body: "Body" }),
      { now: FIXED_NOW, appUrl: APP_URL, urlOpts: PUBLIC_URL_OPTS, transport },
    );
    expect(result).toMatchObject({ status: "sent", statusCode: 201 });
    const call = calls[0]!;
    expect(call.request.url.toString()).toBe(
      "https://hooks.example.com/morrow?channel=1",
    );
    expect(call.request.headers["authorization"]).toBeUndefined();
    const expected = `sha256=${crypto
      .createHmac("sha256", secret)
      .update(call.request.body, "utf8")
      .digest("hex")}`;
    expect(call.request.headers["x-morrow-signature"]).toBe(expected);
    const payload = JSON.parse(call.request.body) as Record<string, unknown>;
    expect(payload).toEqual({
      event: "digest",
      title: "Digest",
      body: "Body",
      url: `${APP_URL}/tasks/task-1`,
      priority: 2,
      tag: "batch-tag",
      deliveryId: "delivery-1",
      taskId: "task-1",
      sentAt: NOW_ISO,
    });
    expect(call.request.body).not.toContain(secret);
  });

  it("webhook bearer auth, privacy mode, and classification", async () => {
    const database = setup();
    const target = makeTarget(database, {
      kind: "webhook",
      config: { url: "https://hooks.example.com/morrow", authMode: "bearer" },
      secret: "bearer-token-secret",
      privacyMode: true,
    });
    const { calls, transport } = recordingTransport({ statusCode: 429 });
    const result = await sendNotificationToTarget(
      database.sqlite,
      target,
      reminderEvent({ title: "SECRET-TITLE", body: "SECRET-BODY" }),
      { now: FIXED_NOW, appUrl: APP_URL, urlOpts: PUBLIC_URL_OPTS, transport },
    );
    expect(result).toMatchObject({ status: "retry", statusCode: 429 });
    const call = calls[0]!;
    expect(call.request.headers["authorization"]).toBe(
      "Bearer bearer-token-secret",
    );
    expect(call.request.headers["x-morrow-signature"]).toBeUndefined();
    const payload = JSON.parse(call.request.body) as Record<string, unknown>;
    expect(payload["title"]).toBe("Reminder due in Morrow");
    expect(payload["body"]).toBe("Open Morrow to see the details.");
    expect(payload["url"]).toBe(`${APP_URL}/today`);
    expect(payload["taskId"]).toBeNull();
    expect(call.request.body).not.toContain("SECRET-");
    expect(call.request.body).not.toContain("bearer-token-secret");

    const deleted = targetRow(database, OWNER_ID, target.id);
    expect(deleted.fail_count).toBe(1);
    expect(deleted.last_error).toContain("429");
  });

  it("webhook refuses redirects on the default pinned transport", async () => {
    const database = setup();
    let secondHits = 0;
    const server = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/second" });
        res.end();
        return;
      }
      if (req.url === "/second") secondHits += 1;
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    try {
      const target = makeTarget(database, {
        kind: "webhook",
        config: {
          url: `http://127.0.0.1:${address.port}/redirect`,
          authMode: "none",
        },
      });
      const result = await sendNotificationToTarget(
        database.sqlite,
        target,
        reminderEvent(),
        {
          now: FIXED_NOW,
          appUrl: APP_URL,
          urlOpts: { allowHttp: true, allowPrivate: true },
        },
      );
      expect(result).toMatchObject({ status: "dead", statusCode: 302 });
      expect(secondHits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("auto-disables a target after 10 consecutive failures and resets on success", async () => {
    const database = setup();
    const target = makeTarget(database, { kind: "ntfy" });
    let lastResult;
    for (let i = 0; i < 10; i += 1) {
      const { transport } = recordingTransport({ statusCode: 400 });
      lastResult = await sendNotificationToTarget(
        database.sqlite,
        target,
        reminderEvent(),
        { now: FIXED_NOW, appUrl: APP_URL, urlOpts: PUBLIC_URL_OPTS, transport },
      );
    }
    expect(lastResult?.disabled).toBe(true);
    const row = targetRow(database, OWNER_ID, target.id);
    expect(row.enabled).toBe(0);
    expect(row.fail_count).toBe(10);
    // A successful resend for an enabled target resets fail_count.
    const fresh = makeTarget(database, { kind: "ntfy", label: "Fresh" });
    await sendNotificationToTarget(
      database.sqlite,
      fresh,
      reminderEvent(),
      {
        now: FIXED_NOW,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport: recordingTransport({ statusCode: 200 }).transport,
      },
    );
    await sendNotificationToTarget(
      database.sqlite,
      targetRow(database, OWNER_ID, fresh.id),
      reminderEvent(),
      {
        now: FIXED_NOW,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport: recordingTransport({ statusCode: 200 }).transport,
      },
    );
    expect(targetRow(database, OWNER_ID, fresh.id).fail_count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Scheduler / digests / Hermes / backup integration (in-memory)
// ---------------------------------------------------------------------------

describe("notification dispatch integration", () => {
  const databases: MorrowDatabase[] = [];
  const setup = (): MorrowDatabase => {
    const database = memDb();
    databases.push(database);
    return database;
  };
  afterEach(() => {
    while (databases.length > 0) databases.pop()?.close();
  });

  it("reminder enqueues ntfy and webhook rows and dispatches them with no webpush subscription", async () => {
    const database = setup();
    const ntfy = makeTarget(database, { kind: "ntfy" });
    const webhook = makeTarget(database, {
      kind: "webhook",
      config: { url: "https://hooks.example.com/morrow", authMode: "none" },
      secret: "unused",
    });
    const taskId = insertTask(database, {
      title: "External reminder",
      dueAt: "2026-11-02T11:59:00.000Z",
    });
    const now = new Date("2026-11-02T12:00:00.000Z");
    const enqueued = enqueueDueWork(database.sqlite, { now });
    expect(enqueued.deliveriesInserted).toBe(2);
    const rows = database.sqlite
      .prepare(
        `SELECT channel, subscription_id, status, last_error FROM deliveries
          WHERE task_id = ? ORDER BY channel`,
      )
      .all(taskId) as Array<{
      channel: string;
      subscription_id: string;
      status: string;
      last_error: string | null;
    }>;
    expect(rows).toEqual([
      {
        channel: "ntfy",
        subscription_id: ntfy.id,
        status: "pending",
        last_error: null,
      },
      {
        channel: "webhook",
        subscription_id: webhook.id,
        status: "pending",
        last_error: null,
      },
    ]);
    const { calls, transport } = recordingTransport({ statusCode: 200 });
    const tick = await runSchedulerTick(database.sqlite, {
      now,
      skipLease: true,
      send: true,
      digests: false,
      notificationOptions: {
        now,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport,
      },
    });
    expect(tick.sent).toBe(2);
    expect(calls).toHaveLength(2);
    const after = database.sqlite
      .prepare(
        `SELECT channel, status, attempts, sent_at FROM deliveries
          WHERE task_id = ? ORDER BY channel`,
      )
      .all(taskId) as Array<{
      channel: string;
      status: string;
      attempts: number;
      sent_at: string | null;
    }>;
    expect(after.map((row) => [row.channel, row.status, row.attempts])).toEqual(
      [
        ["ntfy", "sent", 1],
        ["webhook", "sent", 1],
      ],
    );
    expect(after.every((row) => row.sent_at !== null)).toBe(true);
  });

  it("respects quiet hours using the external recipient's timezone", async () => {
    const database = setup();
    database.sqlite
      .prepare("UPDATE users SET timezone = 'America/New_York' WHERE id = ?")
      .run(OWNER_ID);
    makeTarget(database, { kind: "ntfy" });
    setSettingRow(database, "quietHours", {
      enabled: true,
      start: "22:00",
      end: "07:00",
    });
    const taskId = insertTask(database, {
      title: "Quiet external reminder",
      dueAt: "2026-11-02T02:59:00.000Z",
    });
    const quietNow = new Date("2026-11-02T03:00:00.000Z"); // 22:00 EST
    enqueueDueWork(database.sqlite, { now: quietNow });
    const row = database.sqlite
      .prepare(
        "SELECT next_attempt_at FROM deliveries WHERE task_id = ? AND channel = 'ntfy'",
      )
      .get(taskId) as { next_attempt_at: string };
    expect(row.next_attempt_at).toBe("2026-11-02T12:00:00.000Z"); // 07:00 EST
    const { calls, transport } = recordingTransport({ statusCode: 200 });
    const quietTick = await runSchedulerTick(database.sqlite, {
      now: quietNow,
      skipLease: true,
      send: true,
      digests: false,
      notificationOptions: {
        now: quietNow,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport,
      },
    });
    expect(quietTick.claimed).toBe(0);
    expect(calls).toHaveLength(0);
    const laterNow = new Date("2026-11-02T12:00:00.000Z");
    const sentTick = await runSchedulerTick(database.sqlite, {
      now: laterNow,
      skipLease: true,
      send: true,
      digests: false,
      notificationOptions: {
        now: laterNow,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport,
      },
    });
    expect(sentTick.sent).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it("backoff on 500 retry then success; 400 dead-letters and increments fail_count", async () => {
    const database = setup();
    const target = makeTarget(database, { kind: "ntfy" });
    const now = new Date("2026-11-02T12:00:00.000Z");
    const taskId = insertTask(database, {
      title: "Retry external",
      dueAt: "2026-11-02T11:59:00.000Z",
    });
    enqueueDueWork(database.sqlite, { now });
    const failed = recordingTransport({ statusCode: 500 });
    const first = await runSchedulerTick(database.sqlite, {
      now,
      skipLease: true,
      send: true,
      digests: false,
      notificationOptions: {
        now,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport: failed.transport,
      },
    });
    expect(first.retried).toBe(1);
    const retryRow = database.sqlite
      .prepare(
        `SELECT status, attempts, next_attempt_at, last_status FROM deliveries
          WHERE task_id = ? AND subscription_id = ?`,
      )
      .get(taskId, target.id) as {
      status: string;
      attempts: number;
      next_attempt_at: string;
      last_status: string;
    };
    expect(retryRow).toMatchObject({
      status: "retry",
      attempts: 1,
      next_attempt_at: "2026-11-02T12:00:30.000Z",
      last_status: "500",
    });
    const afterFail = targetRow(database, OWNER_ID, target.id);
    expect(afterFail.fail_count).toBe(1);
    expect(afterFail.last_error).toContain("500");
    const later = new Date("2026-11-02T12:00:31.000Z");
    const ok = recordingTransport({ statusCode: 200 });
    const second = await runSchedulerTick(database.sqlite, {
      now: later,
      skipLease: true,
      send: true,
      digests: false,
      notificationOptions: {
        now: later,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport: ok.transport,
      },
    });
    expect(second.sent).toBe(1);
    expect(targetRow(database, OWNER_ID, target.id).fail_count).toBe(0);
    expect(targetRow(database, OWNER_ID, target.id).last_status).toBe("sent");

    // 400 is permanent: dead-letter + fail_count (isolated database so only
    // this task/target pair is involved).
    const deadDb = setup();
    const target2 = makeTarget(deadDb, {
      kind: "webhook",
      label: "400 target",
      config: { url: "https://hooks.example.com/400", authMode: "none" },
    });
    const task2 = insertTask(deadDb, {
      title: "Dead external",
      dueAt: "2026-11-02T11:59:00.000Z",
    });
    const later2 = new Date("2026-11-02T12:00:32.000Z");
    enqueueDueWork(deadDb.sqlite, { now: later2 });
    const dead = recordingTransport({ statusCode: 400 });
    await runSchedulerTick(deadDb.sqlite, {
      now: later2,
      skipLease: true,
      send: true,
      digests: false,
      notificationOptions: {
        now: later2,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport: dead.transport,
      },
    });
    const deadRow = deadDb.sqlite
      .prepare(
        `SELECT status, last_status, last_error FROM deliveries
          WHERE task_id = ? AND subscription_id = ?`,
      )
      .get(task2, target2.id) as {
      status: string;
      last_status: string;
      last_error: string;
    };
    expect(deadRow.status).toBe("dead");
    expect(deadRow.last_status).toBe("400");
    expect(targetRow(deadDb, OWNER_ID, target2.id).fail_count).toBe(1);
  });

  it("send-time access recheck skips a moved task's former recipient external target", async () => {
    const database = setup();
    const sharedListId = newId();
    const privateListId = newId();
    const now = new Date("2026-11-02T12:00:00.000Z");
    for (const [id, userId, name] of [
      [sharedListId, OWNER_ID, "Shared"],
      [privateListId, OWNER_ID, "Private"],
    ] as const) {
      database.sqlite
        .prepare(
          `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, created_at, updated_at)
           VALUES (?, ?, ?, '', 0, ?, ?)`,
        )
        .run(id, userId, name, now.toISOString(), now.toISOString());
    }
    database.sqlite
      .prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(sharedListId, MEMBER_ID, now.toISOString());
    const ownerTarget = makeTarget(database, {
      kind: "ntfy",
      label: "Owner",
      config: { baseUrl: "https://ntfy.example.com", topic: "owner-topic" },
    });
    const memberTarget = makeTarget(database, {
      userId: MEMBER_ID,
      kind: "webhook",
      label: "Member",
      config: { url: "https://hooks.example.com/member", authMode: "none" },
    });
    const taskId = insertTask(database, {
      title: "Shared external",
      listId: sharedListId,
      dueAt: "2026-11-02T11:59:00.000Z",
    });
    enqueueDueWork(database.sqlite, { now });
    const rows = database.sqlite
      .prepare(
        `SELECT channel, subscription_id FROM deliveries WHERE task_id = ?`,
      )
      .all(taskId) as Array<{ channel: string; subscription_id: string }>;
    expect(rows).toHaveLength(2);
    const claimed = claimDeliveries(database.sqlite, { now });
    expect(claimed).toHaveLength(2);
    // Move the task to the owner's private list AFTER claim, before send.
    database.sqlite
      .prepare("UPDATE tasks SET list_id = ? WHERE id = ?")
      .run(privateListId, taskId);
    const { calls, transport } = recordingTransport({ statusCode: 200 });
    const results = await sendClaimedDeliveriesUnified(
      database.sqlite,
      claimed,
      {
        now,
        notification: {
          now,
          appUrl: APP_URL,
          urlOpts: PUBLIC_URL_OPTS,
          transport,
        },
      },
    );
    expect(results.find((r) => r.id && r.status === "skipped")).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.request.url.toString()).toBe("https://ntfy.example.com/");
    const memberRow = database.sqlite
      .prepare(
        `SELECT status, last_error FROM deliveries
          WHERE task_id = ? AND subscription_id = ?`,
      )
      .get(taskId, memberTarget.id) as {
      status: string;
      last_error: string;
    };
    expect(memberRow).toMatchObject({
      status: "skipped",
      last_error: "recipient no longer has task access",
    });
    expect(ownerTarget.id).toBeTruthy();
  });

  it("cancels pending external deliveries for lost list access and revives them on re-share", async () => {
    const database = setup();
    const sharedListId = newId();
    const now = new Date("2026-11-02T12:00:00.000Z");
    database.sqlite
      .prepare(
        `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, created_at, updated_at)
         VALUES (?, ?, 'Shared', '', 0, ?, ?)`,
      )
      .run(sharedListId, OWNER_ID, now.toISOString(), now.toISOString());
    database.sqlite
      .prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(sharedListId, MEMBER_ID, now.toISOString());
    const ownerTarget = makeTarget(database, { kind: "ntfy", label: "Owner" });
    const memberTarget = makeTarget(database, {
      userId: MEMBER_ID,
      kind: "webhook",
      label: "Member",
      config: { url: "https://hooks.example.com/member", authMode: "none" },
    });
    const taskId = insertTask(database, {
      title: "Revocable external",
      listId: sharedListId,
      dueAt: "2026-11-02T11:59:00.000Z",
    });
    enqueueDueWork(database.sqlite, { now });
    expect(
      (
        database.sqlite
          .prepare("SELECT COUNT(*) AS n FROM deliveries WHERE task_id = ?")
          .get(taskId) as { n: number }
      ).n,
    ).toBe(2);
    database.sqlite
      .prepare("DELETE FROM list_members WHERE list_id = ? AND user_id = ?")
      .run(sharedListId, MEMBER_ID);
    expect(cancelPendingDeliveriesForTask(database.sqlite, taskId, now)).toBe(1);
    const rows = database.sqlite
      .prepare(
        `SELECT subscription_id, status, last_error FROM deliveries
          WHERE task_id = ? ORDER BY subscription_id`,
      )
      .all(taskId) as Array<{
      subscription_id: string;
      status: string;
      last_error: string | null;
    }>;
    const memberRow = rows.find((row) => row.subscription_id === memberTarget.id);
    const ownerRow = rows.find((row) => row.subscription_id === ownerTarget.id);
    expect(memberRow).toMatchObject({
      status: "skipped",
      last_error: "recipient no longer has task access",
    });
    expect(ownerRow?.status).toBe("pending");
    // Re-share: the next enqueue revives the lost-access-skipped external row.
    database.sqlite
      .prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(sharedListId, MEMBER_ID, now.toISOString());
    const again = enqueueDueWork(database.sqlite, { now });
    expect(again.deliveriesInserted).toBe(1);
    expect(
      database.sqlite
        .prepare(
          "SELECT status FROM deliveries WHERE task_id = ? AND subscription_id = ?",
        )
        .get(taskId, memberTarget.id),
    ).toEqual({ status: "pending" });
  });

  it("digests dispatch to enabled external targets and stay silent when disabled", async () => {
    const database = setup();
    const target = makeTarget(database, { kind: "ntfy" });
    insertTask(database, {
      title: "Digest external task",
      allDay: true,
      dueDate: "2026-11-08",
      dueAt: null,
    });
    setSettingRow(database, "digest", {
      morning: { enabled: true, time: "00:00" },
      weekly: { enabled: false, day: 1, time: "08:00" },
    });
    const now = new Date("2026-11-08T09:00:00.000Z");
    const { calls, transport } = recordingTransport({ statusCode: 200 });
    const result = await maybeSendDigests(database.sqlite, now, {
      now,
      config: VAPID_OFF,
      notification: {
        now,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport,
      },
    });
    expect(result.morning).toBe(true);
    expect(result.channels).toMatchObject({ webpush: 0, external: 1 });
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(calls[0]!.request.body) as Record<string, unknown>;
    expect(payload["title"]).toBe("Morning brief");
    expect(String(payload["message"])).toContain("Digest external task");
    expect(calls[0]!.request.headers["authorization"]).toBeUndefined();
    expect(target.id).toBeTruthy();
    // Same period is marked; no second send.
    const repeat = await maybeSendDigests(database.sqlite, now, {
      now,
      config: VAPID_OFF,
      notification: { now, appUrl: APP_URL, urlOpts: PUBLIC_URL_OPTS, transport },
    });
    expect(repeat.morning).toBe(false);
    expect(calls).toHaveLength(1);

    const disabledDb = setup();
    const disabled = makeTarget(disabledDb, { kind: "ntfy", enabled: false });
    insertTask(disabledDb, {
      title: "Disabled target digest",
      allDay: true,
      dueDate: "2026-11-08",
      dueAt: null,
    });
    setSettingRow(disabledDb, "digest", {
      morning: { enabled: true, time: "00:00" },
      weekly: { enabled: false, day: 1, time: "08:00" },
    });
    const silent = recordingTransport({ statusCode: 200 });
    const disabledResult = await maybeSendDigests(disabledDb.sqlite, now, {
      now,
      config: VAPID_OFF,
      notification: {
        now,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport: silent.transport,
      },
    });
    expect(disabledResult.morning).toBe(false);
    expect(silent.calls).toHaveLength(0);
    expect(disabled.id).toBeTruthy();

    const quietDb = setup();
    makeTarget(quietDb, { kind: "ntfy" });
    insertTask(quietDb, {
      title: "Quiet digest",
      allDay: true,
      dueDate: "2026-11-08",
      dueAt: null,
    });
    setSettingRow(quietDb, "digest", {
      morning: { enabled: true, time: "00:00" },
      weekly: { enabled: false, day: 1, time: "08:00" },
    });
    setSettingRow(quietDb, "quietHours", {
      enabled: true,
      start: "08:00",
      end: "10:00",
    });
    const quiet = recordingTransport({ statusCode: 200 });
    const quietResult = await maybeSendDigests(quietDb.sqlite, now, {
      now,
      config: VAPID_OFF,
      notification: {
        now,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport: quiet.transport,
      },
    });
    expect(quietResult).toEqual({
      morning: false,
      weekly: false,
      channels: { webpush: 0, external: 0 },
    });
    expect(quiet.calls).toHaveLength(0);
  });

  it("Hermes proposal notifications reach external targets, respect privacy/quiet/setting/status", async () => {
    const database = setup();
    makeTarget(database, {
      kind: "webhook",
      privacyMode: true,
      config: { url: "https://hooks.example.com/hermes", authMode: "hmac" },
      secret: "hermes-secret",
    });
    addProposal(database, "proposal-1", OWNER_ID, "pending");
    const { calls, transport } = recordingTransport({ statusCode: 200 });
    const result = await notifyProposalCreated(database.sqlite, "proposal-1", {
      now: FIXED_NOW,
      config: VAPID_OFF,
      notification: {
        now: FIXED_NOW,
        appUrl: APP_URL,
        urlOpts: PUBLIC_URL_OPTS,
        transport,
      },
    });
    expect(result).toMatchObject({ sent: 1, failed: 0, skipped: false });
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(calls[0]!.request.body) as Record<string, unknown>;
    expect(payload).toMatchObject({
      event: "proposal",
      title: "Hermes proposal waiting",
      body: "Open Morrow to review it.",
      url: `${APP_URL}/today`,
      taskId: null,
      deliveryId: "proposal:proposal-1",
    });

    // Quiet hours silence both channels before any transport call.
    setSettingRow(database, "quietHours", {
      enabled: true,
      start: "11:00",
      end: "13:00",
    });
    const quiet = recordingTransport({ statusCode: 200 });
    const quietResult = await notifyProposalCreated(
      database.sqlite,
      "proposal-1",
      {
        now: FIXED_NOW,
        config: VAPID_OFF,
        notification: {
          now: FIXED_NOW,
          appUrl: APP_URL,
          urlOpts: PUBLIC_URL_OPTS,
          transport: quiet.transport,
        },
      },
    );
    expect(quietResult.skippedReason).toBe("quiet_hours");
    expect(quiet.calls).toHaveLength(0);
    database.sqlite
      .prepare("DELETE FROM settings WHERE key = 'quietHours'")
      .run();

    // Setting off and non-pending proposals stay silent.
    setSettingRow(database, "hermesNotifyProposals", false);
    const off = recordingTransport({ statusCode: 200 });
    const offResult = await notifyProposalCreated(
      database.sqlite,
      "proposal-1",
      {
        now: FIXED_NOW,
        config: VAPID_OFF,
        notification: { now: FIXED_NOW, appUrl: APP_URL, urlOpts: PUBLIC_URL_OPTS, transport: off.transport },
      },
    );
    expect(offResult.skippedReason).toBe("notifications_disabled");
    expect(off.calls).toHaveLength(0);
    database.sqlite
      .prepare("DELETE FROM settings WHERE key = 'hermesNotifyProposals'")
      .run();
    addProposal(database, "proposal-applied", OWNER_ID, "applied");
    const applied = recordingTransport({ statusCode: 200 });
    const appliedResult = await notifyProposalCreated(
      database.sqlite,
      "proposal-applied",
      {
        now: FIXED_NOW,
        config: VAPID_OFF,
        notification: {
          now: FIXED_NOW,
          appUrl: APP_URL,
          urlOpts: PUBLIC_URL_OPTS,
          transport: applied.transport,
        },
      },
    );
    expect(appliedResult.skippedReason).toBe("not_pending");
    expect(applied.calls).toHaveLength(0);
  });

  it("direct sends return skipped cleanly when a user has no targets and never throw", async () => {
    const database = setup();
    const result = await sendDirectNotificationTargets(
      database.sqlite,
      OWNER_ID,
      reminderEvent(),
      { now: FIXED_NOW, appUrl: APP_URL, urlOpts: PUBLIC_URL_OPTS },
    );
    expect(result).toEqual({ sent: 0, failed: 0, disabled: 0, skipped: true });
  });

  it("JSON backup export excludes notification_targets and secrets", () => {
    const database = setup();
    const secret = "BACKUP-EXCLUDED-SECRET-987";
    const target = makeTarget(database, {
      kind: "webhook",
      label: "Backup excluded target",
      config: { url: "https://hooks.example.com/backup-excluded", authMode: "hmac" },
      secret,
    });
    expect(BACKUP_EXCLUDED_TABLES).toContain("notification_targets");
    const exported = JSON.stringify(
      readBackupDataFromDb(database.sqlite as never),
    );
    expect(exported).not.toContain("notification_targets");
    expect(exported).not.toContain(secret);
    expect(exported).not.toContain(target.id);
    expect(exported).not.toContain("hooks.example.com/backup-excluded");
  });
});

// ---------------------------------------------------------------------------
// REST API integration (real Fastify app)
// ---------------------------------------------------------------------------

describe("notification target routes", () => {
  const PASSWORD = "owner-notification-password-01";
  const MEMBER_PASSWORD = "member-notification-password-01";
  const SETUP_TOKEN = "notification-setup-token-01";
  let dir = "";
  let app: FastifyInstance;
  let ownerCookie = "";
  let memberCookie = "";

  function cookieOf(res: { headers: Record<string, unknown> }): string {
    const raw = res.headers["set-cookie"];
    const first = Array.isArray(raw) ? raw[0] : raw;
    expect(first).toBeTruthy();
    return String(first).split(";")[0] as string;
  }

  async function api(
    method: string,
    url: string,
    opts: {
      cookie?: string;
      payload?: unknown;
      headers?: Record<string, string>;
    } = {},
  ) {
    return app.inject({
      method: method as "GET",
      url,
      headers: { cookie: opts.cookie ?? ownerCookie, ...(opts.headers ?? {}) },
      payload: opts.payload,
    });
  }

  beforeAll(async () => {
    saveAndDeleteEnv([
      "DATABASE_PATH",
      "SETUP_TOKEN",
      "APP_URL",
      "SECRETS_DIR",
      "NOTIFY_ALLOW_HTTP",
      "NOTIFY_ALLOW_PRIVATE",
      "COOKIE_SECURE",
    ]);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-notification-targets-"));
    process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
    process.env["SETUP_TOKEN"] = SETUP_TOKEN;
    process.env["APP_URL"] = "http://localhost:3000";
    process.env["SECRETS_DIR"] = path.join(dir, "secrets");
    fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
    resetConfigCache();
    closeDb();
    app = await buildApp();
    const setup = await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
    });
    expect(setup.statusCode).toBe(201);
    ownerCookie = cookieOf(setup);
    const stepUp = await api("POST", "/api/auth/password", {
      payload: { password: PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const member = await api("POST", "/api/users", {
      payload: { username: "member", password: MEMBER_PASSWORD, timezone: "UTC" },
    });
    expect(member.statusCode).toBe(201);
    const login = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "member", password: MEMBER_PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    memberCookie = cookieOf(login);
  });

  afterAll(async () => {
    try {
      await app.close();
    } catch {
      // ignore
    }
    closeDb();
    resetConfigCache();
    restoreEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  afterEach(() => {
    delete process.env["NOTIFY_ALLOW_HTTP"];
    delete process.env["NOTIFY_ALLOW_PRIVATE"];
  });

  it("CRUD masks secrets, isolates accounts, and enforces optimistic rev", async () => {
    const empty = await api("GET", "/api/notification-targets");
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({
      targets: [],
      capabilities: { allowHttp: false, allowPrivate: false },
    });

    const secret = "SECRET-NTFY-TOKEN-123";
    const created = await api("POST", "/api/notification-targets", {
      payload: {
        kind: "ntfy",
        label: "Phone alerts",
        config: { baseUrl: "https://ntfy.sh", topic: "morrow-owner", priority: 3 },
        secret,
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain(secret);
    const target = (created.json() as { target: Record<string, unknown> }).target;
    expect(target).toMatchObject({
      kind: "ntfy",
      label: "Phone alerts",
      enabled: true,
      privacyMode: false,
      hasSecret: true,
      failCount: 0,
      lastError: null,
      lastSuccessAt: null,
      config: { baseUrl: "https://ntfy.sh", topic: "morrow-owner", priority: 3 },
    });
    expect(target).not.toHaveProperty("secretValue");
    expect(target).not.toHaveProperty("secret_value");
    const id = String(target["id"]);

    // Stored secret exists in the DB but never leaves the API.
    const stored = getDb()
      .prepare("SELECT secret_value FROM notification_targets WHERE id = ?")
      .get(id) as { secret_value: string };
    expect(stored.secret_value).toBe(secret);

    const listed = await api("GET", "/api/notification-targets");
    expect(listed.body).not.toContain(secret);
    expect(
      (listed.json() as { targets: Array<{ id: string }> }).targets.map(
        (row) => row.id,
      ),
    ).toEqual([id]);

    // PATCH without a secret preserves the stored secret; meta fields update.
    const patched = await api("PATCH", `/api/notification-targets/${id}`, {
      payload: { label: "Renamed", privacyMode: true, enabled: false, rev: 1 },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.body).not.toContain(secret);
    expect((patched.json() as { target: Record<string, unknown> }).target).toMatchObject({
      label: "Renamed",
      privacyMode: true,
      enabled: false,
      hasSecret: true,
      rev: 2,
    });
    const stale = await api("PATCH", `/api/notification-targets/${id}`, {
      payload: { label: "Stale", rev: 1 },
    });
    expect(stale.statusCode).toBe(412);

    // Explicit clearSecret clears it.
    const cleared = await api("PATCH", `/api/notification-targets/${id}`, {
      payload: { clearSecret: true },
    });
    expect(cleared.statusCode).toBe(200);
    expect(
      (cleared.json() as { target: Record<string, unknown> }).target["hasSecret"],
    ).toBe(false);
    expect(cleared.body).not.toContain(secret);

    // Another account cannot see or mutate the owner's target.
    const memberList = await api("GET", "/api/notification-targets", {
      cookie: memberCookie,
    });
    expect((memberList.json() as { targets: unknown[] }).targets).toEqual([]);
    for (const [method, url, payload] of [
      ["PATCH", `/api/notification-targets/${id}`, { label: "Hijack" }],
      ["DELETE", `/api/notification-targets/${id}`, undefined],
      ["POST", `/api/notification-targets/${id}/test`, undefined],
    ] as const) {
      const res = await api(method, url, {
        cookie: memberCookie,
        ...(payload ? { payload } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    const memberCreated = await api("POST", "/api/notification-targets", {
      cookie: memberCookie,
      payload: {
        kind: "webhook",
        label: "Member hook",
        config: { url: "https://hooks.example.com/member", authMode: "none" },
      },
    });
    expect(memberCreated.statusCode).toBe(201);
    const ownerList = await api("GET", "/api/notification-targets");
    expect(
      (ownerList.json() as { targets: Array<{ id: string }> }).targets.map(
        (row) => row.id,
      ),
    ).toEqual([id]);

    // Deleting soft-deletes and removes it from the listing.
    const removed = await api("DELETE", `/api/notification-targets/${id}`);
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ deleted: true, id });
    const afterDelete = await api("GET", "/api/notification-targets");
    expect(
      (afterDelete.json() as { targets: Array<{ id: string }> }).targets.map(
        (row) => row.id,
      ),
    ).not.toContain(id);
    expect(
      await api("DELETE", `/api/notification-targets/${id}`),
    ).toMatchObject({ statusCode: 404 });
  });

  it("enforces URL guard flags and always blocks metadata", async () => {
    const deniedHttp = await api("POST", "/api/notification-targets", {
      payload: {
        kind: "ntfy",
        label: "LAN",
        config: { baseUrl: "http://192.168.1.50:2586", topic: "lan-test" },
      },
    });
    expect(deniedHttp.statusCode).toBe(400);
    expect((deniedHttp.json() as { code?: string }).code).toBe(
      "notification_url_invalid_protocol",
    );
    expect(deniedHttp.body).toContain("NOTIFY_ALLOW_HTTP=1");

    process.env["NOTIFY_ALLOW_HTTP"] = "true"; // only exact "1" counts
    const notExact = await api("POST", "/api/notification-targets", {
      payload: {
        kind: "ntfy",
        label: "LAN",
        config: { baseUrl: "http://192.168.1.50:2586", topic: "lan-test" },
      },
    });
    expect(notExact.statusCode).toBe(400);
    process.env["NOTIFY_ALLOW_HTTP"] = "1";
    const deniedPrivate = await api("POST", "/api/notification-targets", {
      payload: {
        kind: "ntfy",
        label: "LAN",
        config: { baseUrl: "http://192.168.1.50:2586", topic: "lan-test" },
      },
    });
    expect(deniedPrivate.statusCode).toBe(400);
    expect((deniedPrivate.json() as { code?: string }).code).toBe(
      "notification_url_private_address",
    );
    expect(deniedPrivate.body).toContain("NOTIFY_ALLOW_PRIVATE=1");
    process.env["NOTIFY_ALLOW_PRIVATE"] = "1";
    const allowedLan = await api("POST", "/api/notification-targets", {
      payload: {
        kind: "ntfy",
        label: "LAN",
        config: { baseUrl: "http://192.168.1.50:2586", topic: "lan-test" },
      },
    });
    expect(allowedLan.statusCode).toBe(201);
    const metadata = await api("POST", "/api/notification-targets", {
      payload: {
        kind: "webhook",
        label: "Metadata",
        config: {
          url: "http://169.254.169.254/latest/meta-data",
          authMode: "none",
        },
      },
    });
    expect(metadata.statusCode).toBe(400);
    expect((metadata.json() as { code?: string }).code).toBe(
      "notification_url_blocked_metadata_url",
    );
    const badAuthMode = await api("POST", "/api/notification-targets", {
      payload: {
        kind: "webhook",
        label: "Bad auth",
        config: { url: "https://hooks.example.com/hook", authMode: "magic" },
      },
    });
    expect(badAuthMode.statusCode).toBe(400);
    const bearerNoSecret = await api("POST", "/api/notification-targets", {
      payload: {
        kind: "webhook",
        label: "No secret",
        config: { url: "https://hooks.example.com/hook", authMode: "bearer" },
      },
    });
    expect(bearerNoSecret.statusCode).toBe(201);
    expect(
      (
        bearerNoSecret.json() as {
          target: { hasSecret: boolean };
        }
      ).target.hasSecret,
    ).toBe(false);
  });

  it("test send posts a signed webhook and records health without leaking secrets", async () => {
    const received: Array<{
      method?: string;
      url?: string;
      headers: http.IncomingHttpHeaders;
      body: string;
    }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(204);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const secret = "route-hmac-secret";
    process.env["NOTIFY_ALLOW_HTTP"] = "1";
    process.env["NOTIFY_ALLOW_PRIVATE"] = "1";
    try {
      const created = await api("POST", "/api/notification-targets", {
        payload: {
          kind: "webhook",
          label: "Local hook",
          config: {
            url: `http://127.0.0.1:${address.port}/hook?x=1`,
            authMode: "hmac",
          },
          secret,
        },
      });
      expect(created.statusCode).toBe(201);
      const id = (created.json() as { target: { id: string } }).target.id;
      const tested = await api("POST", `/api/notification-targets/${id}/test`);
      expect(tested.statusCode).toBe(200);
      expect(tested.body).not.toContain(secret);
      const body = tested.json() as {
        ok: boolean;
        status: string;
        statusCode?: number;
        target: Record<string, unknown>;
      };
      expect(body).toMatchObject({
        ok: true,
        status: "sent",
        statusCode: 204,
      });
      expect(body.target["failCount"]).toBe(0);
      expect(body.target["lastStatus"]).toBe("sent");
      expect(typeof body.target["lastSuccessAt"]).toBe("string");
      expect(received).toHaveLength(1);
      const call = received[0]!;
      expect(call.method).toBe("POST");
      expect(call.url).toBe("/hook?x=1");
      const expected = `sha256=${crypto
        .createHmac("sha256", secret)
        .update(call.body, "utf8")
        .digest("hex")}`;
      expect(call.headers["x-morrow-signature"]).toBe(expected);
      const payload = JSON.parse(call.body) as Record<string, unknown>;
      expect(payload).toMatchObject({
        event: "test",
        title: "Morrow test notification",
        url: "http://localhost:3000/today",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
