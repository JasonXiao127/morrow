/**
 * HTTP backup dry-run temp-apply wiring.
 *
 * `POST /api/backup/import?dryRun=1` verifies + diffs, then scratch-applies
 * the verified document to a throwaway `:memory:` DB. A correctly-signed
 * backup whose subtask references a missing task passes format/semantic
 * verification but is FK-doomed: the route must reject it with the existing
 * 400 `invalid_backup` problem shape and leave the live DB untouched,
 * instead of reporting a clean preview that only fails at live restore.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb } from "@morrow/db";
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
  type BackupPayload,
} from "../src/backup.js";

const PASSWORD = "correct-horse-battery-staple-dryrun-01";
const SETUP_TOKEN = "test-setup-token-dryrun-01";
const NOW = "2026-11-02T12:00:00.000Z";
const USER_ID = "01900000-0000-7000-8000-000000000001";
const LIST_ID = "01900000-0000-7000-8000-000000000002";
const TASK_ID = "01900000-0000-7000-8000-000000000003";
const SUBTASK_ID = "01900000-0000-7000-8000-000000000004";
const MISSING_TASK_ID = "01900000-0000-7000-8000-000000000099";

/** Sign raw bytes the way a crafted-but-correctly-signed backup arrives. */
function signRaw(
  data: BackupData,
  meta?: Pick<BackupPayload, "activityTotalAtExport" | "activityOldestSeq">,
): Uint8Array {
  const seqs: number[] = [];
  for (const row of data.activity ?? []) {
    const seq = row["seq"];
    if (typeof seq === "number") seqs.push(seq);
  }
  const payload: BackupPayload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: NOW,
    appVersion: BACKUP_APP_VERSION,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    ...(meta ?? {
      activityTotalAtExport: data.activity?.length ?? 0,
      activityOldestSeq: seqs.length > 0 ? Math.min(...seqs) : null,
    }),
    data,
  };
  const payloadBytes = serializeBackupPayload(payload);
  return serializeBackupDocument({ ...payload, sha256: sha256Hex(payloadBytes) });
}

function validData(): BackupData {
  return {
    lists: [
      {
        id: LIST_ID,
        user_id: USER_ID,
        name: "Inbox",
        color: null,
        icon: null,
        sort_key: "V00000000000000",
        is_inbox: 1,
        mode: "tasks",
        pinned: 1,
        pinned_order: null,
        header_note: null,
        header_note_collapsed: 0,
        caldav_slug: null,
        rev: 2,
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
        title: "Weekly report",
        status: "open",
        priority: 2,
        all_day: 0,
        timezone: "America/New_York",
        dtstart_local: "2026-11-02T09:00:00",
        rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO",
        recurrence_count: null,
        recurrence_until_utc: null,
        recurrence_until_date: null,
        remind_offset_minutes: null,
        wkst: null,
        occurrence_seq: 0,
        missed_count: 0,
        rev: 3,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ],
    subtasks: [
      {
        id: SUBTASK_ID,
        task_id: TASK_ID,
        user_id: USER_ID,
        title: "Proofread",
        done: 1,
        sort_key: "",
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ],
    taskCompletions: [],
    settings: {
      timezone: "America/New_York",
      theme: "dark",
      hermesMode: "off",
      weekStartsOn: 1,
      defaultRemindTime: "09:00",
    },
    activity: [],
  };
}

let dir = "";
let app: FastifyInstance;
let cookie = "";
const savedEnv: Record<string, string | undefined> = {};

function uploadDryRun(bytes: Uint8Array, authCookie?: string) {
  const boundary = "----morrow-backup-dryrun-test";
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
      ...(authCookie ? { cookie: authCookie } : {}),
      "content-type": `multipart/form-data; boundary=${boundary}`,
    },
    payload: body,
  });
}

async function liveTaskCount(): Promise<number> {
  const res = await app.inject({
    method: "GET",
    url: "/api/bootstrap",
    headers: { cookie },
  });
  expect(res.statusCode).toBe(200);
  return ((res.json() as { tasks: unknown[] }).tasks ?? []).length;
}

beforeAll(async () => {
  for (const k of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-dryrun-"));
  process.env["DATABASE_PATH"] = join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = join(dir, "secrets");
  resetConfigCache();
  closeDb();
  app = await buildApp();

  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  cookie = String(setup.headers["set-cookie"]).split(";")[0] as string;

  const stepUp = await app.inject({
    method: "POST",
    url: "/api/auth/password",
    headers: { cookie },
    payload: { password: PASSWORD },
  });
  expect(stepUp.statusCode).toBe(200);
});

afterAll(async () => {
  try {
    await app.close();
  } catch {
    // ignore
  }
  closeDb();
  resetConfigCache();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("POST /api/backup/import?dryRun=1 scratch apply", () => {
  it("accepts a valid signed backup and keeps the diff response shape", async () => {
    const res = await uploadDryRun(signRaw(validData()), cookie);
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      dryRun: boolean;
      sha256: string;
      counts: Record<string, number>;
      diff: unknown;
    };
    expect(body.dryRun).toBe(true);
    expect(body.sha256).toMatch(/^[0-9a-f]{64}$/);
    // Old-format document (no truncation metadata): unknown completeness,
    // reported as not truncated with no warnings.
    expect((body as { activityTruncated?: unknown }).activityTruncated).toBe(
      false,
    );
    expect((body as { warnings?: unknown }).warnings).toEqual([]);
    expect(body.counts["tasks"]).toBe(1);
    expect(body.counts["subtasks"]).toBe(1);
    expect(body.diff).toBeTruthy();
    // Dry-run never mutates the live DB (scratch apply is :memory: only).
    expect(await liveTaskCount()).toBe(0);
  });

  it("rejects an FK-bogus subtask with 400 invalid_backup and does not touch live data", async () => {
    const data = validData();
    data.subtasks![0]!["task_id"] = MISSING_TASK_ID;
    const before = await liveTaskCount();

    const res = await uploadDryRun(signRaw(data), cookie);
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code?: string; detail?: string };
    expect(body.code).toBe("invalid_backup");
    expect(body.detail ?? "").toMatch(/foreign key/i);
    expect(await liveTaskCount()).toBe(before);
  });

  it("surfaces the activity-truncation warning when signed metadata proves a cut", async () => {
    const data = validData();
    data.activity = [
      {
        seq: 6,
        action: "task.create",
        entity_type: "task",
        entity_id: TASK_ID,
        summary: "created",
        created_at: NOW,
      },
      {
        seq: 7,
        action: "task.update",
        entity_type: "task",
        entity_id: TASK_ID,
        summary: "renamed",
        created_at: NOW,
      },
    ];
    const res = await uploadDryRun(
      signRaw(data, { activityTotalAtExport: 5005, activityOldestSeq: 6 }),
      cookie,
    );
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      activityTruncated?: unknown;
      warnings?: unknown;
      counts: Record<string, number>;
    };
    expect(body.activityTruncated).toBe(true);
    expect(body.warnings).toHaveLength(1);
    expect(String((body.warnings as string[])[0])).toMatch(
      /activity_truncated:.*2 of 5005.*oldest retained seq 6/,
    );
    // Counts shape is unchanged: retained rows, not the source total.
    expect(body.counts["activity"]).toBe(2);
  });

  it("reports no truncation warning for a metadata-complete document", async () => {
    const data = validData();
    data.activity = [
      {
        seq: 6,
        action: "task.create",
        entity_type: "task",
        entity_id: TASK_ID,
        summary: "created",
        created_at: NOW,
      },
    ];
    const res = await uploadDryRun(
      signRaw(data, { activityTotalAtExport: 1, activityOldestSeq: 6 }),
      cookie,
    );
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      activityTruncated?: unknown;
      warnings?: unknown;
      counts: Record<string, number>;
    };
    expect(body.activityTruncated).toBe(false);
    expect(body.warnings).toEqual([]);
    expect(body.counts["activity"]).toBe(1);
  });

  it("rejects a signed negative ical_sequence with 400 invalid_backup", async () => {
    const data = validData();
    data.tasks[0]!["ical_sequence"] = -5;
    const before = await liveTaskCount();

    const res = await uploadDryRun(signRaw(data), cookie);
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code?: string; detail?: string };
    expect(body.code).toBe("invalid_backup");
    expect(body.detail ?? "").toMatch(/ical_sequence/);
    expect(await liveTaskCount()).toBe(before);
  });

  it("gates before scratch apply: unauthenticated uploads get 401", async () => {
    const data = validData();
    data.subtasks![0]!["task_id"] = MISSING_TASK_ID;
    const res = await uploadDryRun(signRaw(data));
    expect(res.statusCode).toBe(401);
  });
});
