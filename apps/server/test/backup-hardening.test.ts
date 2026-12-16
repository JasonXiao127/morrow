/**
 * Backup hardening (D1/D2/D4/D5/D6 + D3 message):
 *
 *  - D1/D6/D2: lenient export canonicalizes closed-enum columns, invalid
 *    timezone/due instants, and oversized strings so the exported document
 *    strict-imports (dry + apply into a fresh DB) instead of failing at
 *    re-import. Valid values stay byte-identical.
 *  - D4: strict import rejects integers outside the safe-int/int64 range
 *    on BOTH dry-run and apply (shared semantic gate), DB unchanged.
 *  - D5: a configured-but-invalid BACKUP_AGE_RECIPIENT warns at boot
 *    (never fail-fast) and makes export/run a typed 503 — never a generic
 *    500, never a plaintext fallback.
 *  - D3: the FK-check fatal message carries a remediation hint.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { generateX25519Identity, identityToRecipient } from "age-encryption";
import { closeDb, getDb, openDatabase } from "@morrow/db";
import {
  BACKUP_JSON_LIMITS,
  BackupEncryptionUnavailableError,
  BackupVerificationError,
  ageRecipientBootWarning,
  buildBackupBytes,
  createBackupDocument,
  importBackup,
  isValidAgeRecipient,
  serializeBackupDocument,
  serializeBackupPayload,
  sha256Hex,
  verifyBackupBytes,
  verifyUploadBackup,
  type BackupData,
  type BackupDb,
  type BackupPayload,
} from "../src/backup.js";

const NOW = "2026-11-02T12:00:00.000Z";
const USER_ID = "01900000-0000-7000-8000-000000000001";
const LIST_ID = "01900000-0000-7000-8000-000000000002";
const TASK_ID = "01900000-0000-7000-8000-000000000003";
const EXC_ID = "01900000-0000-7000-8000-000000000004";
const SUBTASK_ID = "01900000-0000-7000-8000-000000000005";
const BOGUS_RECIPIENT =
  "age1bogusxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

function validData(): BackupData {
  return {
    lists: [
      {
        id: LIST_ID,
        user_id: USER_ID,
        name: "Inbox",
        sort_key: "V00000000000000",
        is_inbox: 1,
        mode: "tasks",
        pinned: 0,
        pinned_order: null,
        header_note: null,
        header_note_collapsed: 0,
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
        title: "Weekly report",
        status: "open",
        priority: 0,
        all_day: 0,
        timezone: "America/New_York",
        due_at: "2026-11-03T14:00:00.000Z",
        due_date: "2026-11-03",
        rrule: null,
        recurrence_mode: "schedule",
        clamp_policy: "skip",
        occurrence_seq: 0,
        missed_count: 0,
        rev: 1,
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
        done: 0,
        sort_key: "",
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ],
    taskCompletions: [],
    taskRecurrenceExceptions: [
      {
        id: EXC_ID,
        task_id: TASK_ID,
        user_id: USER_ID,
        recurrence_id: "2026-11-02",
        caldav_href: "exc.ics",
        ical_sequence: 0,
        patch_json: "{}",
        status: "open",
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ],
    settings: {},
    activity: [],
  } as unknown as BackupData;
}

function signRaw(data: BackupData): Uint8Array {
  const payload: BackupPayload = {
    format: "morrow.backup" as never,
    version: 1 as never,
    exportedAt: NOW,
    appVersion: "1.1.0",
    schemaVersion: 3,
    data,
  };
  const payloadBytes = serializeBackupPayload(payload);
  return serializeBackupDocument({
    ...payload,
    sha256: sha256Hex(payloadBytes),
  });
}

function memDb() {
  const { sqlite, close } = openDatabase({ path: ":memory:" });
  return { db: sqlite as unknown as BackupDb, sqlite, close };
}

describe("D1 export enum canonicalization", () => {
  it("maps bogus enum values to schema defaults and re-imports cleanly", async () => {
    const data = validData();
    data.tasks[0]!.status = "bogusstatus";
    data.tasks[0]!.recurrence_mode = "bogusmode";
    data.tasks[0]!.clamp_policy = "bogusclamp";
    data.lists[0]!.mode = "bogusmode";
    data.taskRecurrenceExceptions![0]!.status = "bogus";

    const created = createBackupDocument(data, { exportedAt: NOW });
    const task = created.document.data.tasks[0]!;
    expect(task.status).toBe("open");
    expect(task.recurrence_mode).toBe("schedule");
    expect(task.clamp_policy).toBe("skip");
    expect(created.document.data.lists[0]!.mode).toBe("tasks");
    expect(created.document.data.taskRecurrenceExceptions![0]!.status).toBeNull();

    // Exported doc verifies and strict-imports (dry + apply) into a fresh DB.
    expect(verifyBackupBytes(created.bytes).ok).toBe(true);
    const dry = await importBackup(created.bytes, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    const target = memDb();
    try {
      await importBackup(created.bytes, { db: target.db, dryRun: false });
      expect(
        target.sqlite
          .prepare(
            "SELECT status, recurrence_mode, clamp_policy FROM tasks WHERE id = ?",
          )
          .get(TASK_ID),
      ).toEqual({ status: "open", recurrence_mode: "schedule", clamp_policy: "skip" });
      expect(
        target.sqlite.prepare("SELECT mode FROM lists WHERE id = ?").get(LIST_ID),
      ).toEqual({ mode: "tasks" });
      expect(
        target.sqlite
          .prepare("SELECT status FROM task_recurrence_exceptions WHERE id = ?")
          .get(EXC_ID),
      ).toEqual({ status: null });
    } finally {
      target.close();
    }
  });

  it("keeps valid enum values byte-identical", () => {
    const data = validData();
    data.tasks[0]!.status = "done";
    data.tasks[0]!.recurrence_mode = "completion";
    data.tasks[0]!.clamp_policy = "last-day";
    data.lists[0]!.mode = "checklist";
    data.taskRecurrenceExceptions![0]!.status = "cancelled";
    data.taskCompletions = [
      {
        id: "01900000-0000-7000-8000-000000000006",
        task_id: TASK_ID,
        occurrence_key: "2026-11-02",
        status: "bogus",
        source: "bogus",
        rev: 1,
        created_at: NOW,
        deleted_at: null,
      },
    ];

    const created = createBackupDocument(data, { exportedAt: NOW });
    const task = created.document.data.tasks[0]!;
    expect(task.status).toBe("done");
    expect(task.recurrence_mode).toBe("completion");
    expect(task.clamp_policy).toBe("last-day");
    expect(created.document.data.lists[0]!.mode).toBe("checklist");
    expect(created.document.data.taskRecurrenceExceptions![0]!.status).toBe(
      "cancelled",
    );
    // Completion enums canonicalize too (same CHECK-gated invariant).
    expect(created.document.data.taskCompletions[0]!.status).toBe("completed");
    expect(created.document.data.taskCompletions[0]!.source).toBe("user");
    expect(verifyBackupBytes(created.bytes).ok).toBe(true);
  });
});

describe("D6 export timezone/due-instant canonicalization", () => {
  it("nulls invalid timezone and unparseable due_at/due_date; roundtrips", async () => {
    const data = validData();
    data.tasks[0]!.timezone = "Not/AZone";
    data.tasks[0]!.due_at = "gibberish-date";
    data.tasks[0]!.due_date = "not-a-date";

    const created = createBackupDocument(data, { exportedAt: NOW });
    const task = created.document.data.tasks[0]!;
    expect(task.timezone).toBeNull();
    expect(task.due_at).toBeNull();
    expect(task.due_date).toBeNull();

    expect(verifyBackupBytes(created.bytes).ok).toBe(true);
    const target = memDb();
    try {
      await importBackup(created.bytes, { db: target.db, dryRun: false });
      expect(
        target.sqlite
          .prepare("SELECT timezone, due_at, due_date FROM tasks WHERE id = ?")
          .get(TASK_ID),
      ).toEqual({ timezone: null, due_at: null, due_date: null });
    } finally {
      target.close();
    }
  });

  it("keeps valid timezone/due_at/due_date untouched", () => {
    const created = createBackupDocument(validData(), { exportedAt: NOW });
    const task = created.document.data.tasks[0]!;
    expect(task.timezone).toBe("America/New_York");
    expect(task.due_at).toBe("2026-11-03T14:00:00.000Z");
    expect(task.due_date).toBe("2026-11-03");
  });
});

describe("D2 export string truncation to the import cap", () => {
  it("truncates oversized strings generically so re-import passes", async () => {
    const limit = BACKUP_JSON_LIMITS.maxStringChars;
    const data = validData();
    data.tasks[0]!.title = "x".repeat(1_100_010);
    data.tasks[0]!.notes = "n".repeat(limit + 5);
    data.subtasks![0]!.title = "s".repeat(limit + 5);
    data.lists[0]!.header_note = "h".repeat(limit + 5);

    const created = createBackupDocument(data, { exportedAt: NOW });
    expect((created.document.data.tasks[0]!.title as string).length).toBe(limit);
    expect((created.document.data.tasks[0]!.notes as string).length).toBe(limit);
    expect((created.document.data.subtasks![0]!.title as string).length).toBe(limit);
    expect((created.document.data.lists[0]!.header_note as string).length).toBe(limit);

    // The import cap no longer rejects the exported bytes, dry or apply.
    expect(verifyBackupBytes(created.bytes).ok).toBe(true);
    const dry = await importBackup(created.bytes, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    const target = memDb();
    try {
      await importBackup(created.bytes, { db: target.db, dryRun: false });
      const row = target.sqlite
        .prepare("SELECT length(title) AS n FROM tasks WHERE id = ?")
        .get(TASK_ID) as { n: number };
      expect(row.n).toBe(limit);
    } finally {
      target.close();
    }
  });
});

describe("D4 import integer bounds (safe integer / int64)", () => {
  it("rejects huge signed missed_count/occurrence_seq on dry AND apply, DB unchanged", async () => {
    for (const column of ["missed_count", "occurrence_seq"] as const) {
      const data = validData();
      (data.tasks[0] as Record<string, unknown>)[column] =
        9999999999999999999;
      const bytes = signRaw(data);

      const verified = verifyBackupBytes(bytes);
      expect(verified.ok).toBe(false);
      expect(verified.errors.join("; ")).toMatch(/safe integer/);
      expect(verified.errors.join("; ")).toContain(`tasks.${column}`);

      await expect(importBackup(bytes, { dryRun: true })).rejects.toThrow(
        BackupVerificationError,
      );
      await expect(importBackup(bytes, { dryRun: true })).rejects.toThrow(
        /safe integer/,
      );

      const target = memDb();
      try {
        await expect(
          importBackup(bytes, { db: target.db, dryRun: false }),
        ).rejects.toThrow(/safe integer/);
        expect(
          target.sqlite.prepare("SELECT COUNT(*) AS n FROM tasks").get(),
        ).toEqual({ n: 0 });
      } finally {
        target.close();
      }
    }
  });

  it("accepts legitimate large safe integers", async () => {
    const data = validData();
    data.tasks[0]!.occurrence_seq = Number.MAX_SAFE_INTEGER;
    const bytes = signRaw(data);
    expect(verifyBackupBytes(bytes).ok).toBe(true);
    const target = memDb();
    try {
      await importBackup(bytes, { db: target.db, dryRun: false });
      const row = target.sqlite
        .prepare(
          "SELECT occurrence_seq, typeof(occurrence_seq) AS t FROM tasks WHERE id = ?",
        )
        .get(TASK_ID) as { occurrence_seq: number; t: string };
      expect(row).toEqual({
        occurrence_seq: Number.MAX_SAFE_INTEGER,
        t: "integer",
      });
    } finally {
      target.close();
    }
  });

  it("export clamps unsafe integers instead of exporting an unimportable doc", () => {
    const data = validData();
    data.tasks[0]!.missed_count = 9999999999999999999;
    const created = createBackupDocument(data, { exportedAt: NOW });
    expect(created.document.data.tasks[0]!.missed_count).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(verifyBackupBytes(created.bytes).ok).toBe(true);
  });
});

describe("D5 age recipient validation + typed export error", () => {
  const savedRecipient = process.env["BACKUP_AGE_RECIPIENT"];
  let validRecipient = "";

  beforeAll(async () => {
    const identity = await generateX25519Identity();
    validRecipient = await identityToRecipient(identity);
  });

  afterEach(() => {
    if (savedRecipient === undefined) delete process.env["BACKUP_AGE_RECIPIENT"];
    else process.env["BACKUP_AGE_RECIPIENT"] = savedRecipient;
  });

  it("validates recipients via the age library parse path", () => {
    expect(isValidAgeRecipient(BOGUS_RECIPIENT)).toBe(false);
    expect(isValidAgeRecipient(validRecipient)).toBe(true);
    expect(isValidAgeRecipient("")).toBe(false);
    expect(isValidAgeRecipient(null)).toBe(false);
    expect(isValidAgeRecipient(undefined)).toBe(false);
  });

  it("boot warning names BACKUP_AGE_RECIPIENT invalid, redacted to 12 chars", async () => {
    const { backupAgeRecipientBootWarning } = await import("../src/index.js");
    delete process.env["BACKUP_AGE_RECIPIENT"];
    expect(backupAgeRecipientBootWarning()).toBeNull();
    expect(ageRecipientBootWarning()).toBeNull();

    process.env["BACKUP_AGE_RECIPIENT"] = BOGUS_RECIPIENT;
    const warning = backupAgeRecipientBootWarning();
    expect(warning).toContain("BACKUP_AGE_RECIPIENT is invalid");
    expect(warning).toContain(BOGUS_RECIPIENT.slice(0, 12));
    expect(warning).not.toContain(BOGUS_RECIPIENT.slice(12));
    expect(ageRecipientBootWarning(BOGUS_RECIPIENT)).toBe(warning);

    process.env["BACKUP_AGE_RECIPIENT"] = validRecipient;
    expect(backupAgeRecipientBootWarning()).toBeNull();
  });

  it("buildBackupBytes with invalid recipient throws typed 503, not generic 500", async () => {
    const source = memDb();
    try {
      const err = await buildBackupBytes(source.db, {
        exportedAt: NOW,
        ageRecipient: BOGUS_RECIPIENT,
      }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(BackupEncryptionUnavailableError);
      const typed = err as BackupEncryptionUnavailableError;
      expect(typed.code).toBe("backup_encryption_unavailable");
      expect(typed.statusCode).toBe(503);
      expect(typed.message).toContain("BACKUP_AGE_RECIPIENT");
    } finally {
      source.close();
    }
  });

  it("buildBackupBytes with valid recipient still encrypts (.json.age)", async () => {
    const source = memDb();
    try {
      const built = await buildBackupBytes(source.db, {
        exportedAt: NOW,
        ageRecipient: validRecipient,
      });
      expect(built.encrypted).toBe(true);
      expect(built.name.endsWith(".json.age")).toBe(true);
      expect(
        new TextDecoder().decode(built.bytes.slice(0, 32)),
      ).toContain("age-encryption.org");
    } finally {
      source.close();
    }
  });
});

describe("D3 FK-check fatal message remediation hint", () => {
  it("names restore/sqlite3 repair and the corrupt-FK-graph refusal", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-fk-msg-"));
    const dbPath = path.join(dir, "morrow.db");
    const first = openDatabase({ path: dbPath });
    try {
      first.sqlite.exec("PRAGMA foreign_keys = OFF");
      first.sqlite
        .prepare(
          `INSERT INTO lists (id, user_id, name, created_at, updated_at)
           VALUES ('list-x', 'missing-user', 'X', ?, ?)`,
        )
        .run(NOW, NOW);
    } finally {
      first.close();
    }
    try {
      expect(() => openDatabase({ path: dbPath })).toThrow(
        /corrupt foreign-key graph/,
      );
      expect(() => openDatabase({ path: dbPath })).toThrow(
        /Restore from a backup/,
      );
      expect(() => openDatabase({ path: dbPath })).toThrow(/sqlite3/);
      expect(() => openDatabase({ path: dbPath })).toThrow(
        /foreign_key_check/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// HTTP surface: export/run with invalid vs valid vs unset recipient.
// ---------------------------------------------------------------------------
const PASSWORD = "backup-hardening-password-123";
const SETUP_TOKEN = "backup-hardening-setup-token";

let app: FastifyInstance;
let cookie = "";
let routeDir = "";
let validRecipient = "";
const savedEnv = new Map<string, string | undefined>();
const ROUTE_ENV_KEYS = [
  "NODE_ENV",
  "APP_URL",
  "DATABASE_PATH",
  "SECRETS_DIR",
  "BACKUP_DIR",
  "SETUP_TOKEN",
  "SETUP_MODE",
  "MCP_ENABLED",
  "BACKUP_AGE_RECIPIENT",
] as const;

async function api(method: "GET" | "POST", url: string, payload?: unknown) {
  const response = await app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload }),
  });
  return {
    statusCode: response.statusCode,
    headers: response.headers as Record<string, string | string[] | undefined>,
    raw: response.rawPayload,
    json: () => JSON.parse(response.rawPayload.toString()) as Record<string, unknown>,
  };
}

describe("D5 routes: invalid recipient -> typed 503 (never 500/plaintext)", () => {
  beforeAll(async () => {
    for (const key of ROUTE_ENV_KEYS) savedEnv.set(key, process.env[key]);
    routeDir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-hardening-"));
    process.env["NODE_ENV"] = "development";
    process.env["APP_URL"] = "http://127.0.0.1:4618";
    process.env["DATABASE_PATH"] = path.join(routeDir, "morrow.db");
    process.env["SECRETS_DIR"] = path.join(routeDir, "secrets");
    process.env["BACKUP_DIR"] = path.join(routeDir, "backups");
    process.env["SETUP_TOKEN"] = SETUP_TOKEN;
    process.env["SETUP_MODE"] = "token";
    process.env["MCP_ENABLED"] = "false";
    delete process.env["BACKUP_AGE_RECIPIENT"];
    fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
    const { resetConfigCache } = await import("../src/config.js");
    resetConfigCache();
    closeDb();
    const { buildApp } = await import("../src/index.js");
    app = await buildApp();
    const setup = await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
    });
    expect(setup.statusCode).toBe(201);
    cookie = String(setup.headers["set-cookie"]).split(";")[0]!;
    const stepUp = await api("POST", "/api/auth/password", {
      password: PASSWORD,
    });
    expect(stepUp.statusCode).toBe(200);

    const identity = await generateX25519Identity();
    validRecipient = await identityToRecipient(identity);
  });

  afterAll(async () => {
    await app?.close();
    closeDb();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (routeDir) fs.rmSync(routeDir, { recursive: true, force: true });
  });

  it("GET /api/backup/export -> 503 backup_encryption_unavailable with bogus recipient", async () => {
    process.env["BACKUP_AGE_RECIPIENT"] = BOGUS_RECIPIENT;
    const res = await api("GET", "/api/backup/export");
    expect(res.statusCode).toBe(503);
    expect(String(res.headers["content-type"])).toContain(
      "application/problem+json",
    );
    const body = res.json();
    expect(body["code"]).toBe("backup_encryption_unavailable");
    expect(String(body["detail"])).toContain("BACKUP_AGE_RECIPIENT");
    // Never a plaintext fallback body.
    expect(res.raw.toString("utf8", 0, 21)).not.toContain("morrow.backup");
  });

  it("POST /api/backup/run -> 503 typed, and writes no ledger row/file", async () => {
    process.env["BACKUP_AGE_RECIPIENT"] = BOGUS_RECIPIENT;
    const beforeRuns = (
      getDb().prepare("SELECT COUNT(*) AS n FROM backup_runs").get() as {
        n: number;
      }
    ).n;
    const res = await api("POST", "/api/backup/run");
    expect(res.statusCode).toBe(503);
    expect(res.json()["code"]).toBe("backup_encryption_unavailable");
    const afterRuns = (
      getDb().prepare("SELECT COUNT(*) AS n FROM backup_runs").get() as {
        n: number;
      }
    ).n;
    expect(afterRuns).toBe(beforeRuns);
  });

  it("valid recipient -> 200 age envelope with x-backup-age", async () => {
    process.env["BACKUP_AGE_RECIPIENT"] = validRecipient;
    const res = await api("GET", "/api/backup/export");
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-backup-age"]).toBe("age");
    expect(res.raw.toString("utf8", 0, 21)).toContain("age-encryption.org");
  });

  it("unset recipient -> unchanged plain 200 export", async () => {
    delete process.env["BACKUP_AGE_RECIPIENT"];
    const res = await api("GET", "/api/backup/export");
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-backup-age"]).toBeUndefined();
    expect(String(res.headers["content-type"])).toContain("application/json");
    const document = verifyUploadBackup(res.raw);
    expect(document.format).toBe("morrow.backup");
  });
});
