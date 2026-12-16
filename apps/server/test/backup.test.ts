import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDatabase } from "@morrow/db";
import {
  BACKUP_ACTIVITY_LIMIT,
  BACKUP_APP_VERSION,
  BACKUP_FORMAT,
  BACKUP_MAX_BYTES,
  BACKUP_SCHEMA_VERSION,
  BACKUP_SETTINGS_ALLOWLIST,
  BACKUP_TABLE_ALLOWLIST,
  BACKUP_VERSION,
  BackupVerificationError,
  assertBackupDirOutsideSecrets,
  backupActivityTruncation,
  backupActivityWarnings,
  buildBackupBytes,
  createBackupDocument,
  decodeAndVerifyBackup,
  exportBackup,
  importBackup,
  listBackupRuns,
  parseJsonWithLimits,
  pruneBackups,
  readBackupDataFromDb,
  resolveBackupMaxBytes,
  runBackupNow,
  selectBackupsToRetain,
  serializeBackupPayload,
  serializeBackupDocument,
  sha256Hex,
  verifyBackupBytes,
  verifyUploadBackup,
  type BackupData,
  type BackupDb,
  type BackupPayload,
} from "../src/backup.js";
import { restoreIntoDb } from "../src/restore.js";
import { SEED_NOW, SEED_USER_ID, seedSecretsDb } from "./helpers.js";

const NOW = "2026-11-02T12:00:00.000Z";
const USER_ID = "01900000-0000-7000-8000-000000000001";

function sampleData(): BackupData {
  return {
    lists: [
      {
        id: "01900000-0000-7000-8000-000000000002",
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
        id: "01900000-0000-7000-8000-000000000003",
        user_id: USER_ID,
        list_id: "01900000-0000-7000-8000-000000000002",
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
    settings: {
      timezone: "America/New_York",
      // Deliberately present to prove the allowlist drops secrets.
      vapidPrivateKey: "super-secret-private-key",
    },
    conversations: [],
    activity: [],
  };
}

function readDocument(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(bytes));
}

describe("backup format", () => {
  it("includes the CalDAV identity columns in the task allowlist", () => {
    expect(BACKUP_TABLE_ALLOWLIST.tasks).toEqual(
      expect.arrayContaining(["ical_uid", "caldav_href"]),
    );
    const data = sampleData();
    data.tasks[0]!["ical_uid"] = "backup-uid@example.test";
    data.tasks[0]!["caldav_href"] = "backup-uid.ics";
    const { bytes } = createBackupDocument(data, { exportedAt: NOW });
    const parsed = readDocument(bytes) as {
      data: { tasks: Array<Record<string, unknown>> };
    };
    expect(parsed.data.tasks[0]?.["ical_uid"]).toBe("backup-uid@example.test");
    expect(parsed.data.tasks[0]?.["caldav_href"]).toBe("backup-uid.ics");
  });

  it("creates the §3 envelope and a verifiable exact-byte hash", () => {
    const { document, bytes } = createBackupDocument(sampleData(), {
      exportedAt: NOW,
    });

    expect(document.format).toBe(BACKUP_FORMAT);
    expect(document.version).toBe(BACKUP_VERSION);
    expect(document.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(document.appVersion).toBe(BACKUP_APP_VERSION);
    expect(document.exportedAt).toBe(NOW);
    expect(document.sha256).toMatch(/^[0-9a-f]{64}$/);

    const parsed = readDocument(bytes) as Record<string, unknown>;
    expect(parsed["format"]).toBe("morrow.backup");
    expect(parsed["sha256"]).toBe(document.sha256);
    expect(Array.isArray(parsed["data"])).toBe(false);

    const verified = verifyBackupBytes(bytes);
    expect(verified.ok).toBe(true);
    expect(verified.errors).toEqual([]);
    expect(verified.sha256).toBe(document.sha256);
    expect(verified.hmac).toBe("absent");
    expect(verified.bytes).toBe(bytes.byteLength);
  });

  it("rejects any byte change", () => {
    const { bytes } = createBackupDocument(sampleData(), { exportedAt: NOW });
    const tampered = Buffer.from(bytes);
    const index = tampered.indexOf("Milk");
    expect(index).toBeGreaterThan(-1);
    tampered[index] = "S".charCodeAt(0); // Milk -> Silk (same length)

    const verified = verifyBackupBytes(tampered);
    expect(verified.ok).toBe(false);
    expect(verified.errors.join(" ")).toMatch(/sha256|canonical/);
  });

  it("rejects reformatted JSON even when semantically equal", () => {
    const { document, bytes } = createBackupDocument(sampleData(), {
      exportedAt: NOW,
    });
    expect(verifyBackupBytes(bytes).ok).toBe(true);

    const pretty = new TextEncoder().encode(JSON.stringify(document, null, 2));
    const verified = verifyBackupBytes(pretty);
    expect(verified.ok).toBe(false);
    expect(verified.errors.join(" ")).toMatch(/canonical/);
  });

  it("supports HMAC-SHA256 with a key outside the backup", () => {
    const key = "backup-hmac-key-outside-backup-dir";
    const { bytes } = createBackupDocument(sampleData(), {
      exportedAt: NOW,
      hmacKey: key,
    });

    expect(verifyBackupBytes(bytes).hmac).toBe("unchecked");
    expect(verifyBackupBytes(bytes).ok).toBe(true);

    const good = verifyBackupBytes(bytes, { hmacKey: key });
    expect(good.ok).toBe(true);
    expect(good.hmac).toBe("valid");

    const bad = verifyBackupBytes(bytes, { hmacKey: "wrong-key" });
    expect(bad.ok).toBe(false);
    expect(bad.hmac).toBe("invalid");
    expect(bad.errors.join(" ")).toMatch(/HMAC/);
  });

  it("requires an HMAC when a key is configured", () => {
    const key = "backup-hmac-key-outside-backup-dir";
    const { bytes } = createBackupDocument(sampleData(), {
      exportedAt: NOW,
    });

    // Unsigned backups remain readable without a configured key.
    expect(verifyBackupBytes(bytes).ok).toBe(true);

    const verified = verifyBackupBytes(bytes, { hmacKey: key });
    expect(verified.ok).toBe(false);
    expect(verified.hmac).toBe("absent");
    expect(verified.errors.join(" ")).toMatch(/missing required HMAC/);
  });

  it("drops secrets and non-allowlisted settings from the export", () => {
    const { bytes } = createBackupDocument(sampleData(), { exportedAt: NOW });
    const text = new TextDecoder().decode(bytes);
    expect(text).not.toContain("vapidPrivateKey");
    expect(text).not.toContain("super-secret-private-key");

    const parsed = readDocument(bytes) as {
      data: { settings: Record<string, unknown> };
    };
    expect(parsed.data.settings["timezone"]).toBe("America/New_York");
    expect(parsed.data.settings["vapidPrivateKey"]).toBeUndefined();
  });

  it("round-trips hermesNotifyProposals=false through export/restore (D5)", async () => {
    expect(BACKUP_SETTINGS_ALLOWLIST).toContain("hermesNotifyProposals");
    const data = sampleData();
    data.settings["hermesNotifyProposals"] = false;
    const { bytes } = createBackupDocument(data, { exportedAt: NOW });
    const parsed = readDocument(bytes) as {
      data: { settings: Record<string, unknown> };
    };
    expect(parsed.data.settings["hermesNotifyProposals"]).toBe(false);

    const target = openDatabase({ path: ":memory:" });
    try {
      const applied = await importBackup(bytes, {
        db: target.sqlite as unknown as BackupDb,
        dryRun: false,
      });
      expect(applied.warnings).toEqual([]);
      const row = target.sqlite
        .prepare("SELECT value FROM settings WHERE key = 'hermesNotifyProposals'")
        .get() as { value: string } | undefined;
      expect(row).toBeTruthy();
      expect(JSON.parse(row!.value)).toBe(false);
    } finally {
      target.close();
    }
  });

  it("omits the legacy conversations key from a new export", () => {
    const data = sampleData();
    data.conversations = [
      {
        id: "01900000-0000-7000-8000-0000000000c1",
        user_id: USER_ID,
        title: "Old chat",
        status: "active",
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ];
    const { document, bytes } = createBackupDocument(data, { exportedAt: NOW });

    expect("conversations" in document.data).toBe(false);
    const parsed = readDocument(bytes) as { data: Record<string, unknown> };
    expect("conversations" in parsed.data).toBe(false);
    expect(verifyBackupBytes(bytes).ok).toBe(true);
  });

  it("still verifies and imports a legacy backup containing conversations", async () => {
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      const conversationId = "01900000-0000-7000-8000-0000000000c2";
      const data = sampleData();
      delete (data.settings as Record<string, unknown>)["vapidPrivateKey"];
      data.conversations = [
        {
          id: conversationId,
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
      ];
      // Bypass createBackupDocument on purpose: only an older host would emit
      // this document with the since-removed key.
      const payload: BackupPayload = {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        exportedAt: NOW,
        appVersion: BACKUP_APP_VERSION,
        schemaVersion: BACKUP_SCHEMA_VERSION,
        activityTotalAtExport: 0,
        activityOldestSeq: null,
        data,
      };
      const payloadBytes = serializeBackupPayload(payload);
      const bytes = serializeBackupDocument({
        ...payload,
        sha256: sha256Hex(payloadBytes),
      });

      const verified = verifyBackupBytes(bytes);
      expect(verified.ok).toBe(true);
      await importBackup(bytes, { db, dryRun: false });

      expect(
        sqlite
          .prepare("SELECT id, title FROM agent_conversations")
          .all(),
      ).toEqual([{ id: conversationId, title: "Legacy chat" }]);
    } finally {
      close();
    }
  });

  it("accepts non-secret settings keys from older backups and drops them on import", async () => {
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      const data = sampleData();
      delete (data.settings as Record<string, unknown>)["vapidPrivateKey"];
      (data.settings as Record<string, unknown>)["retired_preference"] = {
        enabled: true,
      };
      const payload: BackupPayload = {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        exportedAt: NOW,
        appVersion: BACKUP_APP_VERSION,
        schemaVersion: BACKUP_SCHEMA_VERSION,
        activityTotalAtExport: 0,
        activityOldestSeq: null,
        data,
      };
      const payloadBytes = serializeBackupPayload(payload);
      const bytes = serializeBackupDocument({
        ...payload,
        sha256: sha256Hex(payloadBytes),
      });

      expect(verifyBackupBytes(bytes).ok).toBe(true);
      await importBackup(bytes, { db, dryRun: false });

      expect(
        sqlite
          .prepare("SELECT 1 AS found FROM settings WHERE key = ?")
          .get("retired_preference"),
      ).toBeUndefined();
      expect(
        sqlite.prepare("SELECT 1 AS found FROM settings WHERE key = 'timezone'").get(),
      ).toEqual({ found: 1 });
    } finally {
      close();
    }
  });

  it("rejects unknown columns on import", () => {
    const data = sampleData() as unknown as BackupData;
    const tasks = data.tasks as Array<Record<string, unknown>>;
    tasks[0]!["password_hash"] = "must-never-import";

    const payload: BackupPayload = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: NOW,
      appVersion: BACKUP_APP_VERSION,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      activityTotalAtExport: 0,
      activityOldestSeq: null,
      data,
    };
    const payloadBytes = serializeBackupPayload(payload);
    const bytes = serializeBackupDocument({
      ...payload,
      sha256: sha256Hex(payloadBytes),
    });

    const verified = verifyBackupBytes(bytes);
    expect(verified.ok).toBe(false);
    expect(verified.errors.join(" ")).toMatch(/non-allowlisted column/);
  });

  it("enforces the upload size cap", () => {
    const { bytes } = createBackupDocument(sampleData(), { exportedAt: NOW });
    const verified = verifyBackupBytes(bytes, { maxBytes: 10 });
    expect(verified.ok).toBe(false);
    expect(verified.errors.join(" ")).toMatch(/exceeds/);
  });

  it("resolves a configurable backup cap with safe bounds", () => {
    expect(resolveBackupMaxBytes({} as NodeJS.ProcessEnv)).toBe(
      BACKUP_MAX_BYTES,
    );
    expect(
      resolveBackupMaxBytes({ BACKUP_MAX_MB: "100" } as NodeJS.ProcessEnv),
    ).toBe(100 * 1024 * 1024);
    expect(
      resolveBackupMaxBytes({ BACKUP_MAX_MB: "0" } as NodeJS.ProcessEnv),
    ).toBe(BACKUP_MAX_BYTES);
    expect(
      resolveBackupMaxBytes({ BACKUP_MAX_MB: "nope" } as NodeJS.ProcessEnv),
    ).toBe(BACKUP_MAX_BYTES);
  });

  it("rejects invalid UTF-8/JSON and unknown top-level fields", () => {
    expect(verifyBackupBytes(new Uint8Array([0xff, 0xfe])).ok).toBe(false);
    expect(verifyBackupBytes("{").ok).toBe(false);

    const { bytes } = createBackupDocument(sampleData(), { exportedAt: NOW });
    const text = new TextDecoder().decode(bytes);
    const withExtra = text.replace('{"format"', '{"hello":"world","format"');
    const verified = verifyBackupBytes(new TextEncoder().encode(withExtra));
    expect(verified.ok).toBe(false);
    expect(verified.errors.join(" ")).toMatch(/unknown top-level/);
  });

  it("accepts an older schemaVersion with optional v0.2/v0.3 fields absent", () => {
    const data = sampleData();
    delete data.listMembers;
    delete data.tags;
    delete data.taskTags;
    delete data.subtasks;
    delete data.taskRecurrenceExceptions;
    delete (data.settings as Record<string, unknown>)["vapidPrivateKey"];
    const payload: BackupPayload = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: NOW,
      appVersion: BACKUP_APP_VERSION,
      schemaVersion: 1,
      activityTotalAtExport: 0,
      activityOldestSeq: null,
      data,
    };
    const bytes = serializeBackupDocument({
      ...payload,
      sha256: sha256Hex(serializeBackupPayload(payload)),
    });
    const verified = verifyBackupBytes(bytes);
    expect(verified.ok).toBe(true);
    expect(verified.errors).toEqual([]);
  });

  it("accepts every legacy schemaVersion (1, 2, and 3)", () => {
    for (const schemaVersion of [1, 2, 3]) {
      const data = sampleData();
      delete data.listMembers;
      delete data.tags;
      delete data.taskTags;
      delete data.subtasks;
      delete data.taskRecurrenceExceptions;
      delete (data.settings as Record<string, unknown>)["vapidPrivateKey"];
      const payload: BackupPayload = {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        exportedAt: NOW,
        appVersion: BACKUP_APP_VERSION,
        schemaVersion,
        activityTotalAtExport: 0,
        activityOldestSeq: null,
        data,
      };
      const bytes = serializeBackupDocument({
        ...payload,
        sha256: sha256Hex(serializeBackupPayload(payload)),
      });
      const verified = verifyBackupBytes(bytes);
      expect(verified.ok, `schemaVersion ${schemaVersion}`).toBe(true);
      expect(verified.errors).toEqual([]);
    }
  });

  it("caps activity in JSON backups to the newest rows", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-activity-"));
    const handle = openDatabase({ path: path.join(dir, "morrow.db") });
    try {
      const insert = handle.sqlite.prepare(
        `INSERT INTO activity
           (action, entity_type, entity_id, summary, created_at)
         VALUES ('task.create', 'task', ?, ?, ?)`,
      );
      const total = BACKUP_ACTIVITY_LIMIT + 5;
      const seed = handle.sqlite.transaction(() => {
        for (let i = 0; i < total; i += 1) {
          insert.run(`task-${i}`, `row ${i}`, NOW);
        }
      });
      seed();

      const data = readBackupDataFromDb(
        handle.sqlite as unknown as BackupDb,
      );
      expect(data.activity).toHaveLength(BACKUP_ACTIVITY_LIMIT);
      expect(data.activity[0]?.["summary"]).toBe(
        `row ${total - BACKUP_ACTIVITY_LIMIT}`,
      );
      expect(data.activity[data.activity.length - 1]?.["summary"]).toBe(
        `row ${total - 1}`,
      );
    } finally {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("signs activity-truncation metadata on a capped export (total 5005, oldest seq 6)", async () => {
    const handle = openDatabase({ path: ":memory:" });
    try {
      const insert = handle.sqlite.prepare(
        `INSERT INTO activity
           (action, entity_type, entity_id, summary, created_at)
         VALUES ('task.create', 'task', ?, ?, ?)`,
      );
      const total = BACKUP_ACTIVITY_LIMIT + 5;
      handle.sqlite.transaction(() => {
        for (let i = 0; i < total; i += 1) {
          insert.run(`task-${i}`, `row ${i}`, NOW);
        }
      })();

      const built = await buildBackupBytes(
        handle.sqlite as unknown as BackupDb,
        { exportedAt: NOW },
      );
      expect(built.document.activityTotalAtExport).toBe(total);
      expect(built.document.activityOldestSeq).toBe(
        total - BACKUP_ACTIVITY_LIMIT + 1,
      );
      expect(built.document.data.activity).toHaveLength(BACKUP_ACTIVITY_LIMIT);
      expect(backupActivityTruncation(built.document)).toEqual({
        truncated: true,
        activityTotalAtExport: total,
        activityOldestSeq: 6,
        retained: BACKUP_ACTIVITY_LIMIT,
      });
      expect(backupActivityWarnings(built.document)[0]).toMatch(
        /activity_truncated:.*5000 of 5005.*oldest retained seq 6/,
      );
      expect(verifyBackupBytes(built.bytes).ok).toBe(true);

      // Dry-run surfaces the warning; counts still reflect the document.
      const dry = await importBackup(built.bytes, { dryRun: true });
      expect(dry.activityTruncated).toBe(true);
      expect(dry.warnings[0]).toMatch(/activity_truncated/);
      expect(dry.counts.activity).toBe(BACKUP_ACTIVITY_LIMIT);
    } finally {
      handle.close();
    }
  });

  it("logs backup_activity_truncated on a capped export, and stays quiet when complete", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const handle = openDatabase({ path: ":memory:" });
    try {
      const insert = handle.sqlite.prepare(
        `INSERT INTO activity
           (action, entity_type, entity_id, summary, created_at)
         VALUES ('task.create', 'task', ?, ?, ?)`,
      );
      const total = BACKUP_ACTIVITY_LIMIT + 5;
      handle.sqlite.transaction(() => {
        for (let i = 0; i < total; i += 1) {
          insert.run(`task-${i}`, `row ${i}`, NOW);
        }
      })();
      const built = await buildBackupBytes(
        handle.sqlite as unknown as BackupDb,
        { exportedAt: NOW },
      );
      expect(built.document.activityTotalAtExport).toBe(total);
      // Truncated exports are still restorable: only the log line fires.
      expect(built.restorability.restorable).toBe(true);
      const truncationLogs = errSpy.mock.calls
        .map((call) => String(call[0] ?? ""))
        .filter((line) => line.includes("backup_activity_truncated"));
      expect(truncationLogs).toHaveLength(1);
      expect(truncationLogs[0]).toContain(
        `activityTotalAtExport=${total}`,
      );
      expect(truncationLogs[0]).toContain(
        `retainedActivity=${BACKUP_ACTIVITY_LIMIT}`,
      );

      errSpy.mockClear();
      const small = openDatabase({ path: ":memory:" });
      try {
        small.sqlite
          .prepare(
            `INSERT INTO activity
               (action, entity_type, entity_id, summary, created_at)
             VALUES ('task.create', 'task', 'task-1', 'row', ?)`,
          )
          .run(NOW);
        const complete = await buildBackupBytes(
          small.sqlite as unknown as BackupDb,
          { exportedAt: NOW },
        );
        expect(complete.document.activityTotalAtExport).toBe(1);
        const quietLogs = errSpy.mock.calls
          .map((call) => String(call[0] ?? ""))
          .filter((line) => line.includes("backup_activity_truncated"));
        expect(quietLogs).toHaveLength(0);
      } finally {
        small.close();
      }
    } finally {
      handle.close();
      errSpy.mockRestore();
    }
  });

  it("always carries metadata on untruncated exports (total == retained, no warning)", async () => {
    const data = sampleData();
    data.activity = [
      {
        seq: 7,
        action: "task.create",
        entity_type: "task",
        entity_id: "task-1",
        summary: "created",
        created_at: NOW,
      },
      {
        seq: 8,
        action: "task.update",
        entity_type: "task",
        entity_id: "task-1",
        summary: "renamed",
        created_at: NOW,
      },
    ];
    const { document, bytes } = createBackupDocument(data, {
      exportedAt: NOW,
    });
    expect(document.activityTotalAtExport).toBe(2);
    expect(document.activityOldestSeq).toBe(7);
    expect(backupActivityTruncation(document).truncated).toBe(false);
    expect(backupActivityWarnings(document)).toEqual([]);

    const dry = await importBackup(bytes, { dryRun: true });
    expect(dry.activityTruncated).toBe(false);
    expect(dry.warnings).toEqual([]);

    // Empty activity: total 0, oldest null — present, not omitted.
    const empty = createBackupDocument(sampleData(), { exportedAt: NOW });
    expect(empty.document.activityTotalAtExport).toBe(0);
    expect(empty.document.activityOldestSeq).toBeNull();
    const parsed = readDocument(empty.bytes) as Record<string, unknown>;
    expect(parsed["activityTotalAtExport"]).toBe(0);
    expect(parsed["activityOldestSeq"]).toBeNull();
  });

  it("imports old-format documents without metadata (unknown completeness warning, D6)", async () => {
    const data = sampleData();
    delete (data.settings as Record<string, unknown>)["vapidPrivateKey"];
    data.activity = [
      {
        seq: 42,
        action: "task.create",
        entity_type: "task",
        entity_id: "task-1",
        summary: "created",
        created_at: NOW,
      },
    ];
    // Hand-signed the pre-metadata way: no activity fields in the payload.
    const payload: BackupPayload = {
      format: BACKUP_FORMAT,
      version: 1,
      exportedAt: NOW,
      appVersion: BACKUP_APP_VERSION,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      data,
    };
    const bytes = serializeBackupDocument({
      ...payload,
      sha256: sha256Hex(serializeBackupPayload(payload)),
    });
    const verified = verifyBackupBytes(bytes);
    expect(verified.ok).toBe(true);
    expect(verified.document?.activityTotalAtExport).toBeUndefined();

    const dry = await importBackup(bytes, { dryRun: true });
    expect(dry.activityTruncated).toBe(false);
    expect(dry.warnings).toEqual([
      "Activity completeness unknown: this pre-metadata backup may contain truncated activity history.",
    ]);

    const target = openDatabase({ path: ":memory:" });
    try {
      const applied = await importBackup(bytes, {
        db: target.sqlite as unknown as BackupDb,
        dryRun: false,
      });
      expect(applied.activityTruncated).toBe(false);
      expect(applied.warnings).toEqual([
        "Activity completeness unknown: this pre-metadata backup may contain truncated activity history.",
      ]);
      expect(
        target.sqlite.prepare("SELECT COUNT(*) AS n FROM activity").get(),
      ).toEqual({ n: 1 });
    } finally {
      target.close();
    }
  });

  it("tags pre-metadata documents at the export cap with the stronger tier (D6)", () => {
    const atCap = {
      activityTotalAtExport: undefined,
      activityOldestSeq: undefined,
      data: {
        activity: Array.from({ length: BACKUP_ACTIVITY_LIMIT }, (_, i) => ({
          seq: i + 1,
        })),
      },
    } as unknown as Parameters<typeof backupActivityWarnings>[0];
    const warnings = backupActivityWarnings(atCap);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "Activity completeness unknown: this pre-metadata backup may contain truncated activity history.",
    );
    expect(warnings[0]).toContain("(retained rows are at the export cap)");
    // Still not a proven truncation.
    expect(backupActivityTruncation(atCap).truncated).toBe(false);
    expect(backupActivityTruncation(atCap).activityTotalAtExport).toBeNull();

    // Below the cap: base warning only. No activity at all: no warning.
    const belowCap = {
      data: { activity: [{ seq: 1 }] },
    } as unknown as Parameters<typeof backupActivityWarnings>[0];
    expect(backupActivityWarnings(belowCap)).toEqual([
      "Activity completeness unknown: this pre-metadata backup may contain truncated activity history.",
    ]);
    const empty = {
      data: { activity: [] },
    } as unknown as Parameters<typeof backupActivityWarnings>[0];
    expect(backupActivityWarnings(empty)).toEqual([]);
  });

  it("requires activity metadata in v2 and rejects versions outside 1-2", () => {
    const data = sampleData();
    const sign = (payload: BackupPayload): Uint8Array =>
      serializeBackupDocument({
        ...payload,
        sha256: sha256Hex(serializeBackupPayload(payload)),
      });
    const base: BackupPayload = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: NOW,
      appVersion: BACKUP_APP_VERSION,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      // sampleData() has no activity rows; the missing-key cases below only
      // trip the v2 presence gate (cross-checks run when a key is present).
      activityTotalAtExport: (data.activity?.length ?? 0) as number,
      activityOldestSeq: null,
      data,
    };
    // v2 missing either metadata key is rejected even when correctly signed.
    const missingBoth = { ...base } as BackupPayload;
    delete missingBoth.activityTotalAtExport;
    delete missingBoth.activityOldestSeq;
    const missingBothResult = verifyBackupBytes(sign(missingBoth));
    expect(missingBothResult.ok).toBe(false);
    expect(missingBothResult.errors.join("; ")).toMatch(
      /activityTotalAtExport is required in backup version 2/,
    );
    expect(missingBothResult.errors.join("; ")).toMatch(
      /activityOldestSeq is required in backup version 2/,
    );
    const missingOldest = { ...base } as BackupPayload;
    delete missingOldest.activityOldestSeq;
    expect(verifyBackupBytes(sign(missingOldest)).ok).toBe(false);
    // Versions outside the accepted 1|2 range are rejected.
    for (const version of [0, 3] as const) {
      const result = verifyBackupBytes(
        sign({ ...base, version: version as BackupPayload["version"] }),
      );
      expect(result.ok).toBe(false);
      expect(result.errors.join("; ")).toMatch(/unsupported backup version/);
    }
    // v1 tolerates absent metadata (covered by the old-format test above)
    // and also accepts present metadata — validated exactly like v2.
    const v1Data = sampleData();
    delete (v1Data.settings as Record<string, unknown>)["vapidPrivateKey"];
    v1Data.activity = [
      {
        seq: 6,
        action: "task.create",
        entity_type: "task",
        entity_id: "task-1",
        summary: "created",
        created_at: NOW,
      },
    ];
    const v1Base: BackupPayload = {
      ...base,
      version: 1,
      activityTotalAtExport: 5005,
      activityOldestSeq: 6,
      data: v1Data,
    };
    expect(verifyBackupBytes(sign(v1Base)).ok).toBe(true);
    const v1Forged = verifyBackupBytes(
      sign({ ...v1Base, activityOldestSeq: 999 }),
    );
    expect(v1Forged.ok).toBe(false);
    expect(v1Forged.errors.join("; ")).toMatch(
      /activityOldestSeq must equal the oldest retained activity seq \(6\)/,
    );
  });

  it("restoreIntoDb propagates the truncation warning for a capped document", () => {
    const data = sampleData();
    delete (data.settings as Record<string, unknown>)["vapidPrivateKey"];
    data.activity = [
      {
        seq: 6,
        action: "task.create",
        entity_type: "task",
        entity_id: "task-1",
        summary: "created",
        created_at: NOW,
      },
    ];
    const payload: BackupPayload = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: NOW,
      appVersion: BACKUP_APP_VERSION,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      activityTotalAtExport: 5005,
      activityOldestSeq: 6,
      data,
    };
    const bytes = serializeBackupDocument({
      ...payload,
      sha256: sha256Hex(serializeBackupPayload(payload)),
    });
    const verified = verifyBackupBytes(bytes);
    expect(verified.ok).toBe(true);

    const target = openDatabase({ path: ":memory:" });
    try {
      const result = restoreIntoDb(
        target.sqlite as unknown as BackupDb,
        verified.document!,
      );
      expect(result.activityTruncated).toBe(true);
      expect(result.warnings[0]).toMatch(
        /activity_truncated:.*1 of 5005.*oldest retained seq 6/,
      );
      expect(result.counts["activity"]).toBe(1);
    } finally {
      target.close();
    }
  });

  it("rejects tampered or malformed truncation metadata", () => {
    const data = sampleData();
    data.activity = [
      {
        seq: 7,
        action: "task.create",
        entity_type: "task",
        entity_id: "task-1",
        summary: "created",
        created_at: NOW,
      },
      {
        seq: 8,
        action: "task.update",
        entity_type: "task",
        entity_id: "task-1",
        summary: "renamed",
        created_at: NOW,
      },
    ];
    const { bytes } = createBackupDocument(data, { exportedAt: NOW });
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain('"activityTotalAtExport":2');
    // Same-length edit, sha footer untouched: sha mismatch, like any tamper.
    const tampered = text.replace(
      '"activityTotalAtExport":2',
      '"activityTotalAtExport":9',
    );
    const rejected = verifyBackupBytes(new TextEncoder().encode(tampered));
    expect(rejected.ok).toBe(false);
    expect(rejected.errors.join("; ")).toMatch(/sha256/);

    // Correctly signed but ill-typed / inconsistent metadata is rejected too.
    const basePayload: BackupPayload = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: NOW,
      appVersion: BACKUP_APP_VERSION,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      activityTotalAtExport: 2,
      activityOldestSeq: 7,
      data,
    };
    const signPayload = (payload: BackupPayload): Uint8Array =>
      serializeBackupDocument({
        ...payload,
        sha256: sha256Hex(serializeBackupPayload(payload)),
      });
    const badType: BackupPayload = {
      ...basePayload,
      activityTotalAtExport: "5005" as unknown as number,
    };
    const badTypeResult = verifyBackupBytes(signPayload(badType));
    expect(badTypeResult.ok).toBe(false);
    expect(badTypeResult.errors.join("; ")).toMatch(
      /activityTotalAtExport must be/,
    );

    const tooSmall = signPayload({
      ...basePayload,
      activityTotalAtExport: 1,
      activityOldestSeq: 7,
    });
    const tooSmallResult = verifyBackupBytes(tooSmall);
    expect(tooSmallResult.ok).toBe(false);
    expect(tooSmallResult.errors.join("; ")).toMatch(
      /activityTotalAtExport is less than/,
    );
  });

  it("cross-checks activityOldestSeq against the retained activity rows", () => {
    const data = sampleData();
    data.activity = [
      { seq: 10, action: "task.create", entity_type: "task", entity_id: "task-1", summary: "created", created_at: NOW },
      { seq: 11, action: "task.update", entity_type: "task", entity_id: "task-1", summary: "renamed", created_at: NOW },
    ];
    // Forged oldest (999) with retained seqs 10-11: correctly signed, but
    // the metadata no longer matches the rows it claims to describe.
    const forged = createBackupDocument(data, {
      exportedAt: NOW,
      activityTotalAtExport: 2,
      activityOldestSeq: 999,
    });
    const forgedResult = verifyBackupBytes(forged.bytes);
    expect(forgedResult.ok).toBe(false);
    expect(forgedResult.errors.join("; ")).toMatch(
      /activityOldestSeq must equal the oldest retained activity seq \(10\)/,
    );

    // Correct oldest (the minimum retained seq) verifies.
    const correct = createBackupDocument(data, {
      exportedAt: NOW,
      activityTotalAtExport: 2,
      activityOldestSeq: 10,
    });
    expect(verifyBackupBytes(correct.bytes).ok).toBe(true);

    // No activity rows: oldest must be null (and null passes).
    const empty = createBackupDocument(sampleData(), {
      exportedAt: NOW,
      activityTotalAtExport: 0,
      activityOldestSeq: null,
    });
    expect(verifyBackupBytes(empty.bytes).ok).toBe(true);
    const emptyForged = createBackupDocument(sampleData(), {
      exportedAt: NOW,
      activityTotalAtExport: 0,
      activityOldestSeq: 999,
    });
    const emptyForgedResult = verifyBackupBytes(emptyForged.bytes);
    expect(emptyForgedResult.ok).toBe(false);
    expect(emptyForgedResult.errors.join("; ")).toMatch(
      /activityOldestSeq must be null when the backup contains no activity rows/,
    );
  });

  it("rejects a wrong format or future schema version", () => {
    const { document } = createBackupDocument(sampleData(), { exportedAt: NOW });
    const wrongFormat = { ...document, format: "other.backup" };
    const payloadBytes = serializeBackupPayload(wrongFormat as BackupPayload);
    const bytes = serializeBackupDocument({
      ...wrongFormat,
      sha256: sha256Hex(payloadBytes),
    } as typeof document);
    expect(verifyBackupBytes(bytes).ok).toBe(false);

    const future = { ...document, schemaVersion: 99 };
    const futurePayload = serializeBackupPayload(future);
    const futureBytes = serializeBackupDocument({
      ...future,
      sha256: sha256Hex(futurePayload),
    });
    const verified = verifyBackupBytes(futureBytes);
    expect(verified.ok).toBe(false);
    expect(verified.errors.join(" ")).toMatch(/newer/);
  });

  it("throws BackupVerificationError from decode helpers", () => {
    const { bytes } = createBackupDocument(sampleData());
    const tampered = Buffer.from(bytes);
    tampered[tampered.length - 5] = 0;
    expect(() => decodeAndVerifyBackup(tampered)).toThrow(
      BackupVerificationError,
    );
    expect(decodeAndVerifyBackup(bytes).format).toBe(BACKUP_FORMAT);
  });
});

describe("M3 export ledger + retention", () => {

  it("exportBackup writes a canonical file, fsyncs, and records backup_runs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-"));
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      const result = await exportBackup(db, {
        backupDir: dir,
        hmacKey: "hmac-key-outside-backup-dir",
        exportedAt: NOW,
        status: "manual",
      });
      expect(result.name).toMatch(/^morrow-20261102T120000000Z-[0-9a-f]{6}\.json$/);
      expect(fs.existsSync(result.path)).toBe(true);
      expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(result.bytesWritten).toBe(result.bytes.byteLength);

      // The file on disk verifies exactly (no reformat drift).
      const onDisk = fs.readFileSync(result.path);
      const verified = verifyBackupBytes(onDisk, {
        hmacKey: "hmac-key-outside-backup-dir",
      });
      expect(verified.ok).toBe(true);
      expect(verified.hmac).toBe("valid");

      // Ledger row recorded.
      const runs = listBackupRuns(db);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.sha256).toBe(result.sha256);
      expect(runs[0]?.status).toBe("manual");
      expect(runs[0]?.fileExists).toBe(true);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never exports password hashes, session tokens, push keys, or HMAC keys", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-"));
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      const { bytes } = await exportBackup(db, {
        backupDir: dir,
        hmacKey: "hmac-key-outside-backup-dir",
        exportedAt: NOW,
      });
      const text = new TextDecoder().decode(bytes);
      for (const secret of [
        "PW-HASH-SECRET-1",
        "SESS-TOKEN-SECRET-2",
        "P256DH-SECRET-3",
        "AUTH-SECRET-4",
        "VAPID-PRIV-SECRET-5",
        "ENDPOINT-SECRET-6",
        "hmac-key-outside-backup-dir",
        "password_hash",
        "token_hash",
        "p256dh",
      ]) {
        expect(text).not.toContain(secret);
      }
      // Allowlisted, non-secret settings survive.
      const parsed = JSON.parse(text) as {
        data: { settings: Record<string, unknown> };
      };
      expect(parsed.data.settings["timezone"]).toBe("America/New_York");
      expect(parsed.data.settings["agent"]).toEqual({ model: "x" });
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("importBackup dryRun returns counts without touching the DB", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-"));
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      const { bytes } = await exportBackup(db, {
        backupDir: dir,
        exportedAt: NOW,
      });
      const before = readBackupDataFromDb(db);
      const result = await importBackup(bytes, { dryRun: true });
      expect(result.dryRun).toBe(true);
      expect(result.counts.tasks).toBe(1);
      expect(result.counts.lists).toBe(1);
      expect(result.counts.settings).toBe(2);
      // Untouched.
      expect(readBackupDataFromDb(db)).toEqual(before);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exports and restores list header notes plus daily notes", async () => {
    const source = openDatabase({ path: ":memory:" });
    const target = openDatabase({ path: ":memory:" });
    try {
      const db = source.sqlite as unknown as BackupDb;
      seedSecretsDb(db);
      db.prepare(
        `UPDATE lists
            SET pinned_order = 4, header_note = 'Ferry at 8', header_note_collapsed = 1
          WHERE id = '01900000-0000-7000-8000-000000000002'`,
      ).run();
      db.prepare(
        `INSERT INTO daily_notes (user_id, date, content, rev, created_at, updated_at)
         VALUES (?, '2026-12-06', 'Morning pages', 2, ?, ?)`,
      ).run(SEED_USER_ID, SEED_NOW, SEED_NOW);

      const data = readBackupDataFromDb(db);
      expect(data.dailyNotes).toEqual([
        expect.objectContaining({
          user_id: SEED_USER_ID,
          date: "2026-12-06",
          content: "Morning pages",
          rev: 2,
        }),
      ]);
      expect(data.lists[0]).toMatchObject({
        pinned_order: 4,
        header_note: "Ferry at 8",
        header_note_collapsed: 1,
      });

      const { bytes } = createBackupDocument(data, { exportedAt: NOW });
      const restored = await importBackup(bytes, {
        db: target.sqlite as unknown as BackupDb,
        dryRun: false,
      });
      expect(restored.counts.dailyNotes).toBe(1);
      expect(
        target.sqlite
          .prepare(
            "SELECT content, rev FROM daily_notes WHERE user_id = ? AND date = ?",
          )
          .get(SEED_USER_ID, "2026-12-06"),
      ).toEqual({ content: "Morning pages", rev: 2 });
      expect(
        target.sqlite
          .prepare(
            "SELECT pinned_order, header_note, header_note_collapsed FROM lists WHERE id = ?",
          )
          .get("01900000-0000-7000-8000-000000000002"),
      ).toEqual({
        pinned_order: 4,
        header_note: "Ferry at 8",
        header_note_collapsed: 1,
      });
    } finally {
      source.close();
      target.close();
    }
  });

  it("imports an older backup that has no dailyNotes key", async () => {
    const target = openDatabase({ path: ":memory:" });
    try {
      const data = sampleData();
      expect(data.dailyNotes).toBeUndefined();
      const { bytes } = createBackupDocument(data, { exportedAt: NOW });
      const restored = await importBackup(bytes, {
        db: target.sqlite as unknown as BackupDb,
        dryRun: false,
      });
      expect(restored.counts.dailyNotes).toBe(0);
      expect(
        target.sqlite.prepare("SELECT COUNT(*) AS n FROM daily_notes").get(),
      ).toEqual({ n: 0 });
    } finally {
      target.close();
    }
  });

  it("selectBackupsToRetain keeps 14d/8w/6m and prunes the rest", () => {
    const now = Date.parse("2026-11-02T12:00:00.000Z");
    const entries = [
      { id: "new-a", createdAt: "2026-11-02T11:00:00.000Z" },
      { id: "old-a", createdAt: "2026-11-02T10:00:00.000Z" },
      { id: "week-1", createdAt: "2026-10-10T12:00:00.000Z" },
      { id: "ancient", createdAt: "2025-01-01T12:00:00.000Z" },
    ];
    const { keep, prune } = selectBackupsToRetain(entries, now);
    expect(keep).toContain("new-a");
    expect(prune).toContain("old-a");
    expect(prune).toContain("ancient");
    expect(keep).not.toContain("ancient");
  });

  it("selectBackupsToRetain never prunes the newest backup overall (retention floor)", () => {
    const now = Date.parse("2026-11-02T12:00:00.000Z");
    // All past every window: the newest ancient backup survives.
    const allAncient = selectBackupsToRetain(
      [
        { id: "ancient-old", createdAt: "2020-01-01T00:00:00.000Z" },
        { id: "ancient-newest", createdAt: "2020-06-01T00:00:00.000Z" },
        { id: "ancient-mid", createdAt: "2020-03-01T00:00:00.000Z" },
      ],
      now,
    );
    expect(allAncient.keep).toEqual(["ancient-newest"]);
    expect(allAncient.prune).toEqual(
      expect.arrayContaining(["ancient-old", "ancient-mid"]),
    );

    // A single past-window backup is the newest overall: kept.
    expect(
      selectBackupsToRetain(
        [{ id: "only", createdAt: "2019-01-01T00:00:00.000Z" }],
        now,
      ).keep,
    ).toEqual(["only"]);
  });

  it("selectBackupsToRetain keeps the newest garbage-dated entry by file mtime", () => {
    const now = Date.parse("2026-11-02T12:00:00.000Z");
    const garbage = selectBackupsToRetain(
      [
        { id: "garbage-old", createdAt: "not-a-date", mtimeMs: Date.parse("2020-01-01T00:00:00.000Z") },
        { id: "garbage-newest", createdAt: "also-garbage", mtimeMs: Date.parse("2020-06-01T00:00:00.000Z") },
        { id: "garbage-mid", createdAt: "", mtimeMs: Date.parse("2020-03-01T00:00:00.000Z") },
      ],
      now,
    );
    expect(garbage.keep).toEqual(["garbage-newest"]);
    expect(garbage.prune).toEqual(
      expect.arrayContaining(["garbage-old", "garbage-mid"]),
    );

    // Mixed: an unparseable entry whose file mtime is newest overall wins
    // the floor over an older parseable (already past-window) entry.
    const mixed = selectBackupsToRetain(
      [
        { id: "parseable-old", createdAt: "2020-01-01T00:00:00.000Z" },
        { id: "garbage-newer-file", createdAt: "garbage", mtimeMs: Date.parse("2021-01-01T00:00:00.000Z") },
      ],
      now,
    );
    expect(mixed.keep).toEqual(["garbage-newer-file"]);
    expect(mixed.prune).toEqual(["parseable-old"]);
  });

  it("pruneBackups keeps the newest garbage-dated backup by file mtime", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-"));
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      const garbagePath = path.join(dir, "morrow-garbage.json");
      fs.writeFileSync(garbagePath, "{}");
      const garbageMtime = new Date("2020-06-01T00:00:00.000Z");
      fs.utimesSync(garbagePath, garbageMtime, garbageMtime);
      db.prepare(
        `INSERT INTO backup_runs (id, path, sha256, bytes, schema_version, created_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run("garbage-run", garbagePath, "0".repeat(64), 2, 1, "garbage-date", "manual");
      const ancientPath = path.join(dir, "morrow-20200101T000000000Z-abcdef.json");
      fs.writeFileSync(ancientPath, "{}");
      db.prepare(
        `INSERT INTO backup_runs (id, path, sha256, bytes, schema_version, created_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run("ancient-run", ancientPath, "1".repeat(64), 2, 1, "2020-01-01T00:00:00.000Z", "manual");

      const { kept, pruned } = pruneBackups(db, dir, Date.parse(NOW));
      expect(kept).toContain("garbage-run");
      expect(pruned.map((p) => p.id)).toEqual(["ancient-run"]);
      expect(fs.existsSync(garbagePath)).toBe(true);
      expect(fs.existsSync(ancientPath)).toBe(false);
      expect(listBackupRuns(db).map((r) => r.id)).toContain("garbage-run");
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pruneBackups deletes pruned files + ledger rows", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-"));
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      const first = await exportBackup(db, { backupDir: dir, exportedAt: NOW });
      // Fake an ancient run with a real file on disk.
      const ancientPath = path.join(dir, "morrow-20200101T000000000Z-abcdef.json");
      fs.writeFileSync(ancientPath, "{}");
      db.prepare(
        `INSERT INTO backup_runs (id, path, sha256, bytes, schema_version, created_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "ancient-run",
        ancientPath,
        "0".repeat(64),
        2,
        1,
        "2020-01-01T00:00:00.000Z",
        "manual",
      );
      const { kept, pruned } = pruneBackups(db, dir, Date.parse(NOW));
      expect(kept).toContain(first.backupRunId);
      expect(pruned.map((p) => p.id)).toContain("ancient-run");
      expect(fs.existsSync(ancientPath)).toBe(false);
      expect(listBackupRuns(db).map((r) => r.id)).not.toContain("ancient-run");
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pruneBackups leaves files and rows untouched when the DELETE transaction rolls back", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-"));
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      // A fresh run exists so the retention floor keeps it and both
      // ancient runs are genuinely prunable.
      await exportBackup(db, { backupDir: dir, exportedAt: NOW });
      const badPath = path.join(dir, "morrow-20200103T000000000Z-badbad.json");
      const goodPath = path.join(dir, "morrow-20200102T000000000Z-goodgood.json");
      fs.writeFileSync(badPath, "{}");
      fs.writeFileSync(goodPath, "{}");
      const insertRun = db.prepare(
        `INSERT INTO backup_runs (id, path, sha256, bytes, schema_version, created_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      insertRun.run("bad-run", badPath, "2".repeat(64), 2, 1, "2020-01-03T00:00:00.000Z", "manual");
      insertRun.run("good-run", goodPath, "3".repeat(64), 2, 1, "2020-01-02T00:00:00.000Z", "manual");
      // Force the DELETE of bad-run (processed first, newest ancient) to
      // fail inside the prune transaction: the whole transaction must
      // roll back and no file may have been unlinked yet.
      db.prepare(
        `CREATE TRIGGER prune_fail BEFORE DELETE ON backup_runs
         WHEN OLD.id = 'bad-run'
         BEGIN SELECT RAISE(ABORT, 'forced prune delete failure'); END`,
      ).run();

      expect(() => pruneBackups(db, dir, Date.parse(NOW))).toThrow(
        /forced prune delete failure/,
      );
      expect(fs.existsSync(badPath)).toBe(true);
      expect(fs.existsSync(goodPath)).toBe(true);
      const ids = listBackupRuns(db).map((r) => r.id);
      expect(ids).toContain("bad-run");
      expect(ids).toContain("good-run");
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the ledger row and external file when a symlinked parent escapes BACKUP_DIR", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-outside-"));
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      fs.writeFileSync(path.join(outside, "secret.json"), "{}");
      fs.symlinkSync(outside, path.join(dir, "escape"));
      const escapedPath = path.join(dir, "escape", "secret.json");
      db.prepare(
        `INSERT INTO backup_runs (id, path, sha256, bytes, schema_version, created_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "escape-run",
        escapedPath,
        "0".repeat(64),
        2,
        1,
        "2020-01-01T00:00:00.000Z",
        "manual",
      );

      const { pruned } = pruneBackups(db, dir, Date.parse(NOW));
      expect(pruned.map((p) => p.id)).not.toContain("escape-run");
      expect(fs.existsSync(path.join(outside, "secret.json"))).toBe(true);
      expect(listBackupRuns(db).map((r) => r.id)).toContain("escape-run");
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("never prunes a pre-restore snapshot inside 7 days", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-"));
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      const pre = await exportBackup(db, {
        backupDir: dir,
        exportedAt: NOW,
        status: "pre-restore",
      });
      const { kept, pruned } = pruneBackups(db, dir, Date.parse(NOW));
      expect(kept).toContain(pre.backupRunId);
      expect(pruned.map((p) => p.id)).not.toContain(pre.backupRunId);
      expect(fs.existsSync(pre.path)).toBe(true);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runBackupNow exposes only pruned basenames (no BACKUP_DIR layout)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-"));
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      const ancientPath = path.join(
        dir,
        "morrow-20200101T000000000Z-abcdef.json",
      );
      fs.writeFileSync(ancientPath, "{}");
      db.prepare(
        `INSERT INTO backup_runs (id, path, sha256, bytes, schema_version, created_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "ancient-run",
        ancientPath,
        "0".repeat(64),
        2,
        1,
        "2020-01-01T00:00:00.000Z",
        "manual",
      );

      const { pruned, restorability } = await runBackupNow(db, {
        backupDir: dir,
        exportedAt: NOW,
      });
      expect(restorability.restorable).toBe(true);
      const entry = pruned.find((p) => p.id === "ancient-run");
      expect(entry?.path).toBe(path.basename(ancientPath));
      expect(entry?.path).not.toContain(path.sep);
      expect(fs.existsSync(ancientPath)).toBe(false);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("assertBackupDirOutsideSecrets canonicalizes symlinks (S2)", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-overlap-"));
    try {
      const secrets = path.join(base, "secrets");
      fs.mkdirSync(secrets);
      const link = path.join(base, "backup-link");
      fs.symlinkSync(secrets, link, "dir");
      // Symlinked backup dir pointing at the secrets dir: refused.
      expect(() => assertBackupDirOutsideSecrets(link, secrets)).toThrow(
        /BACKUP_DIR must not overlap SECRETS_DIR/,
      );
      // Not-yet-existing nested path under an existing secrets ancestor.
      expect(() =>
        assertBackupDirOutsideSecrets(
          path.join(secrets, "nested", "backups"),
          secrets,
        ),
      ).toThrow(/BACKUP_DIR must not overlap SECRETS_DIR/);
      // Legit sibling directory passes.
      const sibling = path.join(base, "backups");
      fs.mkdirSync(sibling);
      expect(() =>
        assertBackupDirOutsideSecrets(sibling, secrets),
      ).not.toThrow();
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("runBackupNow threads restorability through (small caps injected, D4)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-"));
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      seedSecretsDb(db);
      const ok = await runBackupNow(db, { backupDir: dir, exportedAt: NOW });
      expect(ok.restorability.restorable).toBe(true);

      const capped = await runBackupNow(db, {
        backupDir: dir,
        exportedAt: NOW,
        restoreMaxBytes: 10,
      });
      expect(capped.restorability.restorable).toBe(false);
      expect(capped.restorability.maxBytes).toBe(10);
    } finally {
      errorSpy.mockRestore();
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips recurrence exception rows", async () => {
    const source = openDatabase({ path: ":memory:" });
    const target = openDatabase({ path: ":memory:" });
    try {
      seedSecretsDb(source.sqlite as unknown as BackupDb);
      source.sqlite
        .prepare(
          `INSERT INTO task_recurrence_exceptions
             (id, task_id, user_id, recurrence_id, caldav_href, patch_json,
              status, completed_at, ical_extra_json, rev, created_at,
              updated_at, deleted_at)
           VALUES ('exc-backup-1', '01900000-0000-7000-8000-000000000003',
                   ?, '2026-11-03T09:00:00.000Z', 'exc-backup.ics', '{}',
                   'cancelled', NULL, NULL, 1, ?, ?, NULL)`,
        )
        .run(SEED_USER_ID, SEED_NOW, SEED_NOW);
      const data = readBackupDataFromDb(
        source.sqlite as unknown as BackupDb,
      );
      expect(data.taskRecurrenceExceptions).toHaveLength(1);
      const { bytes } = createBackupDocument(data, { exportedAt: NOW });
      await importBackup(bytes, {
        db: target.sqlite as unknown as BackupDb,
        dryRun: false,
      });
      const restored = target.sqlite
        .prepare(
          "SELECT task_id, recurrence_id, caldav_href, patch_json, status, ical_extra_json FROM task_recurrence_exceptions WHERE id = 'exc-backup-1'",
        )
        .get() as
        | {
            task_id: string;
            recurrence_id: string;
            caldav_href: string;
            patch_json: string;
            status: string;
            ical_extra_json: string | null;
          }
        | undefined;
      expect(restored).toEqual({
        task_id: "01900000-0000-7000-8000-000000000003",
        recurrence_id: "2026-11-03T09:00:00.000Z",
        caldav_href: "exc-backup.ics",
        patch_json: "{}",
        status: "cancelled",
        ical_extra_json: null,
      });
    } finally {
      source.close();
      target.close();
    }
  });

  it("round-trips the CalDAV slug beside an unchanged list id", async () => {
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    try {
      seedSecretsDb(sqlite as unknown as BackupDb);
      const data = sampleData();
      const listId = data.lists[0]!["id"] as string;
      data.lists[0]!["caldav_slug"] = "roundtrip-slug";
      const { bytes } = createBackupDocument(data, { exportedAt: NOW });
      await importBackup(bytes, {
        db: sqlite as unknown as BackupDb,
        dryRun: false,
      });
      expect(
        sqlite
          .prepare("SELECT id, caldav_slug FROM lists WHERE id = ?")
          .get(listId),
      ).toEqual({ id: listId, caldav_slug: "roundtrip-slug" });
    } finally {
      close();
    }
  });

  it("dedupes two active Inboxes from a legacy backup and reparents their children", async () => {
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      const data = sampleData();
      const keeper = data.lists[0]!["id"] as string;
      const duplicate = "01900000-0000-7000-8000-0000000000b1";
      data.lists.push({
        ...data.lists[0]!,
        id: duplicate,
        created_at: "2026-11-03T00:00:00.000Z",
      });
      data.tasks[0]!["list_id"] = duplicate;
      data.listMembers = [
        {
          list_id: keeper,
          user_id: USER_ID,
          role: "owner",
          created_at: NOW,
        },
        {
          list_id: duplicate,
          user_id: USER_ID,
          role: "owner",
          created_at: NOW,
        },
      ];
      const { bytes } = createBackupDocument(data, { exportedAt: NOW });
      await importBackup(bytes, { db, dryRun: false });

      const inboxes = sqlite
        .prepare(
          "SELECT id FROM lists WHERE user_id = ? AND is_inbox = 1 AND deleted_at IS NULL",
        )
        .all(USER_ID) as Array<{ id: string }>;
      expect(inboxes).toEqual([{ id: keeper }]);
      const task = sqlite
        .prepare("SELECT list_id FROM tasks WHERE id = ?")
        .get("01900000-0000-7000-8000-000000000003") as {
        list_id: string;
      };
      expect(task.list_id).toBe(keeper);
      const members = sqlite
        .prepare("SELECT list_id FROM list_members WHERE user_id = ?")
        .all(USER_ID) as Array<{ list_id: string }>;
      expect(members).toEqual([{ list_id: keeper }]);
      const duplicateRow = sqlite
        .prepare("SELECT is_inbox, deleted_at FROM lists WHERE id = ?")
        .get(duplicate) as { is_inbox: number; deleted_at: string | null };
      expect(duplicateRow.is_inbox).toBe(0);
      expect(duplicateRow.deleted_at).toBe(NOW);
      expect(sqlite.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      close();
    }
  });

  it("rejects a backup whose live rows duplicate a collection identity", async () => {
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    const db = sqlite as unknown as BackupDb;
    try {
      seedSecretsDb(db);
      const data = sampleData();
      const base = data.tasks[0] as Record<string, unknown>;
      base["ical_uid"] = "duplicate-backup@example.test";
      base["caldav_href"] = "duplicate-backup.ics";
      data.tasks.push({
        ...(data.tasks[0] as (typeof data.tasks)[number]),
        id: "01900000-0000-7000-8000-0000000000f1",
        title: "Duplicate identity",
      });
      const { bytes } = createBackupDocument(data, { exportedAt: NOW });
      await expect(
        importBackup(bytes, { db, dryRun: false }),
      ).rejects.toThrow(/duplicate collection identity/);
      // The failed transaction left the seeded DB intact.
      expect(
        (
          db
            .prepare("SELECT COUNT(*) AS n FROM tasks")
            .get() as { n: number }
        ).n,
      ).toBe(1);
    } finally {
      close();
    }
  });

  it("verifyUploadBackup enforces the 25MB cap and JSON caps", () => {    expect(() =>
      verifyUploadBackup(new Uint8Array(BACKUP_MAX_BYTES + 1)),
    ).toThrow(/exceeds/);
    expect(() => parseJsonWithLimits("[[[[")).toThrow(/not valid JSON/);
    // Depth cap: 200-deep nesting trips the default maxDepth of 64.
    let deep = "0";
    for (let i = 0; i < 200; i += 1) deep = `[${deep}]`;
    expect(() => parseJsonWithLimits(deep)).toThrow(/depth/);
    // String cap: a single 2MB string trips the 1MB cap.
    expect(() =>
      parseJsonWithLimits(JSON.stringify("x".repeat(2_000_000))),
    ).toThrow(/length/);
  });
});
