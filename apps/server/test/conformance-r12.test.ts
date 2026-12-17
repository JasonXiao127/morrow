/**
 * R12 conformance: idempotency ordering on create/snooze, member epoch
 * read-filter, backup dry/apply counts parity, push subscribe 503 parity.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb, getDb, openDatabase } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import {
  BACKUP_APP_VERSION,
  BACKUP_FORMAT,
  BACKUP_SCHEMA_VERSION,
  BACKUP_VERSION,
  serializeBackupDocument,
  serializeBackupPayload,
  sha256Hex,
  type BackupData,
  type BackupDocument,
  type BackupPayload,
} from "../src/backup.js";
import { restoreIntoDb } from "../src/restore.js";
import { resetPushConfigCache } from "../src/push.js";

const PASSWORD = "correct-horse-battery-staple-r12conf-01";
const MEMBER_PASSWORD = "member-password-member-password-r12-01";
const SETUP_TOKEN = "test-setup-token-r12conf-01";
const NOW = "2026-11-02T12:00:00.000Z";
const USER_ID = "01900000-0000-7000-8000-000000000001";
const LIST_ID = "01900000-0000-7000-8000-000000000002";
const TASK_ID = "01900000-0000-7000-8000-000000000003";

let dir = "";
let app: FastifyInstance;
let ownerCookie = "";
let memberCookie = "";
const savedEnv: Record<string, string | undefined> = {};

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  expect(first).toBeTruthy();
  return String(first).split(";")[0] as string;
}

async function api(
  method: string,
  url: string,
  opts: { cookie?: string; payload?: unknown; headers?: Record<string, string> } = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { cookie: opts.cookie ?? ownerCookie, ...(opts.headers ?? {}) },
    payload: opts.payload,
  });
}

function isoIn(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

function signRaw(data: BackupData): { bytes: Uint8Array; document: BackupDocument } {
  const seqs: number[] = [];
  for (const row of data.activity ?? []) {
    const seq = row["seq"];
    if (typeof seq === "number") seqs.push(seq);
  }
  const payload: BackupPayload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    activityTotalAtExport: data.activity?.length ?? 0,
    activityOldestSeq: seqs.length > 0 ? Math.min(...seqs) : null,
    exportedAt: NOW,
    appVersion: BACKUP_APP_VERSION,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    data,
  };
  const payloadBytes = serializeBackupPayload(payload);
  const document = { ...payload, sha256: sha256Hex(payloadBytes) };
  return { bytes: serializeBackupDocument(document), document };
}

function baseData(): BackupData {
  return {
    lists: [
      {
        id: LIST_ID,
        user_id: USER_ID,
        name: "Inbox",
        sort_key: "V00000000000000",
        is_inbox: 1,
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ],
    tasks: [
      {
        id: TASK_ID,
        user_id: USER_ID,
        list_id: LIST_ID,
        title: "Milk",
        notes: null,
        status: "open",
        priority: 0,
        all_day: 0,
        occurrence_seq: 0,
        recurrence_mode: "schedule",
        clamp_policy: "skip",
        missed_count: 0,
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ],
    taskCompletions: [],
    settings: { timezone: "UTC" },
    activity: [],
  };
}

function richData(): BackupData {
  return {
    ...baseData(),
    listMembers: [],
    tags: [],
    dailyNotes: [
      {
        user_id: USER_ID,
        date: "2026-12-06",
        content: "Morning pages",
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
      },
    ],
    taskTags: [],
    subtasks: [],
    taskRecurrenceExceptions: [
      {
        id: "01900000-0000-7000-8000-0000000000e1",
        task_id: TASK_ID,
        user_id: USER_ID,
        recurrence_id: "2026-11-03T09:00:00.000Z",
        caldav_href: "exc.ics",
        patch_json: "{}",
        status: "cancelled",
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ],
    conversations: [
      {
        id: "01900000-0000-7000-8000-0000000000c1",
        user_id: USER_ID,
        opencode_session_id: null,
        title: "Legacy chat",
        status: "active",
        last_message_at: null,
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ],
  };
}

async function uploadDryRun(bytes: Uint8Array) {
  const boundary = "----morrow-r12conf-test";
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="backup"; filename="backup.json"\r\nContent-Type: application/json\r\n\r\n`,
    ),
    Buffer.from(bytes),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return app.inject({
    method: "POST",
    url: "/api/backup/import?dryRun=1",
    headers: {
      cookie: ownerCookie,
      "content-type": `multipart/form-data; boundary=${boundary}`,
    },
    payload: body,
  });
}

beforeAll(async () => {
  for (const k of [
    "DATABASE_PATH",
    "SETUP_TOKEN",
    "APP_URL",
    "SECRETS_DIR",
    "BACKUP_DIR",
    "MCP_TENANCY",
    "VAPID_PUBLIC_KEY",
    "VAPID_PRIVATE_KEY",
    "PUSH_ALLOW_ANY_PUBLIC_ENDPOINT",
  ]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-r12conf-"));
  process.env["DATABASE_PATH"] = join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = join(dir, "secrets");
  process.env["BACKUP_DIR"] = join(dir, "backups");
  process.env["MCP_TENANCY"] = "per_user";
  delete process.env["VAPID_PUBLIC_KEY"];
  delete process.env["VAPID_PRIVATE_KEY"];
  process.env["PUSH_ALLOW_ANY_PUBLIC_ENDPOINT"] = "1";
  resetConfigCache();
  resetPushConfigCache();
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
  resetPushConfigCache();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("FIX1 create idempotency ordering", () => {
  it("full table: keyed client-id replay, conflict, format-first, controls", async () => {
    const id = newId();
    const key = "r12-create-key-1";
    const first = await api("POST", "/api/tasks", {
      payload: { id, title: "Alpha" },
      headers: { "idempotency-key": key },
    });
    expect(first.statusCode).toBe(201);

    const same = await api("POST", "/api/tasks", {
      payload: { id, title: "Alpha" },
      headers: { "idempotency-key": key },
    });
    expect(same.statusCode).toBe(200);
    expect((same.json() as { title?: string }).title).toBe("Alpha");

    const diff = await api("POST", "/api/tasks", {
      payload: { id, title: "Beta" },
      headers: { "idempotency-key": key },
    });
    expect(diff.statusCode).toBe(409);
    expect((diff.json() as { code?: string }).code).toBe("idempotency_conflict");

    const tooLong = await api("POST", "/api/tasks", {
      payload: { id, title: "Alpha" },
      headers: { "idempotency-key": "k".repeat(129) },
    });
    expect(tooLong.statusCode).toBe(400);
    expect((tooLong.json() as { code?: string }).code).toBe(
      "invalid_idempotency_key",
    );

    const noKey = await api("POST", "/api/tasks", {
      payload: { id, title: "Beta" },
    });
    expect(noKey.statusCode).toBe(200);
    expect((noKey.json() as { title?: string }).title).toBe("Alpha");

    // Controls: no-id same-key diff -> 409; new task 129-char -> 400.
    const noIdKey = "r12-create-key-noid";
    const n1 = await api("POST", "/api/tasks", {
      payload: { title: "NoIdAlpha" },
      headers: { "idempotency-key": noIdKey },
    });
    expect(n1.statusCode).toBe(201);
    const n2 = await api("POST", "/api/tasks", {
      payload: { title: "NoIdBeta" },
      headers: { "idempotency-key": noIdKey },
    });
    expect(n2.statusCode).toBe(409);
    expect((n2.json() as { code?: string }).code).toBe("idempotency_conflict");
    const n3 = await api("POST", "/api/tasks", {
      payload: { title: "TooLongNew" },
      headers: { "idempotency-key": "k".repeat(129) },
    });
    expect(n3.statusCode).toBe(400);
    expect((n3.json() as { code?: string }).code).toBe(
      "invalid_idempotency_key",
    );
  });

  it("existing id without prior key record: keyed same-payload replay 200 and records key", async () => {
    const id = newId();
    const first = await api("POST", "/api/tasks", {
      payload: { id, title: "Gamma" },
    });
    expect(first.statusCode).toBe(201);
    const key = "r12-create-key-late";
    const replay = await api("POST", "/api/tasks", {
      payload: { id, title: "Gamma" },
      headers: { "idempotency-key": key },
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { title?: string }).title).toBe("Gamma");
    // Key now recorded against the Gamma payload: diff under same key conflicts.
    const diff = await api("POST", "/api/tasks", {
      payload: { id, title: "Delta" },
      headers: { "idempotency-key": key },
    });
    expect(diff.statusCode).toBe(409);
    expect((diff.json() as { code?: string }).code).toBe("idempotency_conflict");
  });
});

describe("FIX1 snooze/complete idempotency ordering", () => {
  it("snooze done+129char -> 400; valid-key done snooze -> 409 task_not_open; complete done+129 -> 400", async () => {
    const id = newId();
    await api("POST", "/api/tasks", { payload: { id, title: "DoneSoon" } });
    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(done.statusCode).toBe(200);

    const snoozeLong = await api("POST", `/api/tasks/${id}/snooze`, {
      payload: { until: isoIn(3_600_000) },
      headers: { "idempotency-key": "k".repeat(129) },
    });
    expect(snoozeLong.statusCode).toBe(400);
    expect((snoozeLong.json() as { code?: string }).code).toBe(
      "invalid_idempotency_key",
    );

    const snoozeDone = await api("POST", `/api/tasks/${id}/snooze`, {
      payload: { until: isoIn(3_600_000) },
      headers: {
        "idempotency-key": "r12-snooze-done-1",
        "if-match": '"rev-2"',
      },
    });
    expect(snoozeDone.statusCode).toBe(409);
    expect((snoozeDone.json() as { code?: string }).code).toBe("task_not_open");

    const completeLong = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "idempotency-key": "k".repeat(129) },
    });
    expect(completeLong.statusCode).toBe(400);
    expect((completeLong.json() as { code?: string }).code).toBe(
      "invalid_idempotency_key",
    );
  });

  it("snooze open same-key diff until -> 409 idempotency_conflict (unchanged)", async () => {
    const id = newId();
    await api("POST", "/api/tasks", { payload: { id, title: "SnoozeTarget" } });
    const key = "r12-snooze-open-1";
    const first = await api("POST", `/api/tasks/${id}/snooze`, {
      payload: { until: isoIn(3_600_000) },
      headers: { "idempotency-key": key, "if-match": '"rev-1"' },
    });
    expect(first.statusCode).toBe(200);
    const second = await api("POST", `/api/tasks/${id}/snooze`, {
      payload: { until: isoIn(7_200_000) },
      headers: { "idempotency-key": key, "if-match": '"rev-2"' },
    });
    expect(second.statusCode).toBe(409);
    expect((second.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
  });
});

describe("FIX2 member epoch read-filter", () => {
  it("owner sees epoch keys; member settings+bootstrap lack them; bootstrap workspaceEpoch stays; writes unchanged", async () => {
    const db = getDb();
    const now = new Date().toISOString();
    const put = db.prepare(
      `INSERT INTO settings (key, value, rev, updated_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, rev = rev + 1`,
    );
    put.run("workspace.epoch", JSON.stringify(7), now);
    put.run("caldav.syncEpoch", JSON.stringify(3), now);
    put.run("theme", JSON.stringify("dark"), now);

    const ownerSettings = await api("GET", "/api/settings");
    expect(ownerSettings.statusCode).toBe(200);
    const ownerBody = ownerSettings.json() as { settings: Record<string, unknown> };
    expect(ownerBody.settings["workspace.epoch"]).toBeDefined();
    expect(ownerBody.settings["caldav.syncEpoch"]).toBeDefined();

    const memberSettings = await api("GET", "/api/settings", {
      cookie: memberCookie,
    });
    expect(memberSettings.statusCode).toBe(200);
    const memberBody = memberSettings.json() as { settings: Record<string, unknown> };
    expect(memberBody.settings["workspace.epoch"]).toBeUndefined();
    expect(memberBody.settings["caldav.syncEpoch"]).toBeUndefined();
    expect(memberBody.settings["theme"]).toBe("dark");

    const memberBootstrapRes = await api("GET", "/api/bootstrap", {
      cookie: memberCookie,
    });
    expect(memberBootstrapRes.statusCode).toBe(200);
    const memberBoot = memberBootstrapRes.json() as {
      settings: Record<string, unknown>;
      workspaceEpoch?: unknown;
    };
    expect(memberBoot.settings["workspace.epoch"]).toBeUndefined();
    expect(memberBoot.settings["caldav.syncEpoch"]).toBeUndefined();
    expect(typeof memberBoot.workspaceEpoch).toBe("number");

    const themePatch = await api("PATCH", "/api/settings", {
      cookie: memberCookie,
      payload: { theme: "light" },
    });
    expect(themePatch.statusCode).toBe(200);

    const hermesPatch = await api("PATCH", "/api/settings", {
      cookie: memberCookie,
      payload: { hermesMode: "direct_llm" },
    });
    expect(hermesPatch.statusCode).toBe(403);
    expect((hermesPatch.json() as { code?: string }).code).toBe("owner_only");
  });
});

describe("FIX3 backup dry/apply counts parity", () => {
  it("rich doc: dry counts == restoreIntoDb counts incl dailyNotes/exceptions/conversations", async () => {
    const { bytes, document } = signRaw(richData());
    const dry = await uploadDryRun(bytes);
    expect(dry.statusCode).toBe(200);
    const dryCounts = (dry.json() as { counts: Record<string, number> }).counts;

    const mem = openDatabase({ path: ":memory:" });
    try {
      const applied = restoreIntoDb(
        mem.sqlite as never,
        document,
      );
      expect(applied.counts).toEqual(dryCounts);
      expect(dryCounts["dailyNotes"]).toBe(1);
      expect(dryCounts["taskRecurrenceExceptions"]).toBe(1);
      expect(dryCounts["conversations"]).toBe(1);
      // Restore data unchanged: rows actually landed.
      expect(
        mem.sqlite
          .prepare("SELECT COUNT(*) AS n FROM daily_notes")
          .get(),
      ).toEqual({ n: 1 });
      expect(
        mem.sqlite
          .prepare("SELECT COUNT(*) AS n FROM task_recurrence_exceptions")
          .get(),
      ).toEqual({ n: 1 });
      expect(
        mem.sqlite
          .prepare("SELECT COUNT(*) AS n FROM agent_conversations")
          .get(),
      ).toEqual({ n: 1 });
    } finally {
      mem.close();
    }
  });

  it("minimal doc: dry counts == apply counts; optional keys absent in both", async () => {
    const { bytes, document } = signRaw(baseData());
    const dry = await uploadDryRun(bytes);
    expect(dry.statusCode).toBe(200);
    const dryCounts = (dry.json() as { counts: Record<string, number> }).counts;

    const mem = openDatabase({ path: ":memory:" });
    try {
      const applied = restoreIntoDb(mem.sqlite as never, document);
      expect(applied.counts).toEqual(dryCounts);
      expect("conversations" in dryCounts).toBe(false);
      expect("dailyNotes" in dryCounts).toBe(false);
      expect("taskRecurrenceExceptions" in dryCounts).toBe(false);
      expect("conversations" in applied.counts).toBe(false);
    } finally {
      mem.close();
    }
  });
});

describe("FIX4 push subscribe 503 parity", () => {
  const subscription = {
    subscription: {
      endpoint: "https://fcm.googleapis.com/fcm/send/r12conf-endpoint",
      keys: { p256dh: "test-p256dh", auth: "test-auth" },
    },
  };

  it("unconfigured: POST subscriptions -> 503 push_not_configured, no row", async () => {
    resetPushConfigCache();
    const before = (
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM push_subscriptions")
        .get() as { n: number }
    ).n;
    const res = await api("POST", "/api/push/subscriptions", {
      payload: subscription,
    });
    expect(res.statusCode).toBe(503);
    expect((res.json() as { code?: string }).code).toBe("push_not_configured");
    const after = (
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM push_subscriptions")
        .get() as { n: number }
    ).n;
    expect(after).toBe(before);

    const vapid = await api("GET", "/api/push/vapid-public-key");
    expect(vapid.statusCode).toBe(503);
    expect((vapid.json() as { code?: string }).code).toBe(
      "push_not_configured",
    );
  });

  it("configured: POST subscriptions -> 200 unchanged", async () => {
    process.env["VAPID_PUBLIC_KEY"] = "test-public-key-r12conf";
    process.env["VAPID_PRIVATE_KEY"] = "test-private-key-r12conf";
    resetPushConfigCache();
    try {
      const res = await api("POST", "/api/push/subscriptions", {
        payload: subscription,
      });
      expect(res.statusCode).toBe(200);
      const row = getDb()
        .prepare("SELECT vapid_key_id FROM push_subscriptions WHERE endpoint_hash IS NOT NULL ORDER BY created_at DESC LIMIT 1")
        .get() as { vapid_key_id: string | null } | undefined;
      expect(row?.vapid_key_id).toBeTruthy();
    } finally {
      delete process.env["VAPID_PUBLIC_KEY"];
      delete process.env["VAPID_PRIVATE_KEY"];
      resetPushConfigCache();
    }
  });

describe("audit snooze replay and push endpoint reclaim", () => {
  it("replays a successful snooze idempotency key after its until passes", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Snooze replay" },
    });
    expect(created.statusCode).toBe(201);
    const until = isoIn(250);
    const headers = {
      "idempotency-key": "r12-snooze-replay-expiry-1",
      "if-match": '"rev-1"',
    };
    const first = await api("POST", `/api/tasks/${id}/snooze`, {
      payload: { until },
      headers,
    });
    expect(first.statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 350));
    const retry = await api("POST", `/api/tasks/${id}/snooze`, {
      payload: { until },
      headers,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect((retry.json() as { id?: string }).id).toBe(id);
  });

  it("allows a member to claim an endpoint after the owner unsubscribes", async () => {
    process.env["VAPID_PUBLIC_KEY"] = "test-public-key-r12reclaim";
    process.env["VAPID_PRIVATE_KEY"] = "test-private-key-r12reclaim";
    resetPushConfigCache();
    const payload = {
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/r12-reclaim-endpoint",
        keys: { p256dh: "p256dh-reclaim", auth: "auth-reclaim" },
      },
    };
    try {
      const ownerSub = await api("POST", "/api/push/subscriptions", {
        payload,
      });
      expect(ownerSub.statusCode).toBe(200);
      const unsub = await api("DELETE", "/api/push/subscriptions", {
        payload: {
          endpoint: payload.subscription.endpoint,
        },
      });
      expect(unsub.statusCode).toBe(200);
      const memberSub = await api("POST", "/api/push/subscriptions", {
        cookie: memberCookie,
        payload,
      });
      expect(memberSub.statusCode).toBe(200);
      const row = getDb()
        .prepare(
          `SELECT user_id, enabled, deleted_at FROM push_subscriptions
            WHERE endpoint = ?`,
        )
        .get(payload.subscription.endpoint) as {
        user_id: string;
        enabled: number;
        deleted_at: string | null;
      };
      expect(row).toMatchObject({ enabled: 1, deleted_at: null });
      const member = getDb()
        .prepare("SELECT id FROM users WHERE username = 'member'")
        .get() as { id: string };
      expect(row.user_id).toBe(member.id);
    } finally {
      delete process.env["VAPID_PUBLIC_KEY"];
      delete process.env["VAPID_PRIVATE_KEY"];
      resetPushConfigCache();
    }
  });
});
});
