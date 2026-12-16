import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "@morrow/db";
import {
  BACKUP_APP_VERSION,
  BACKUP_FORMAT,
  BACKUP_SCHEMA_VERSION,
  BACKUP_VERSION,
  BackupVerificationError,
  buildBackupBytes,
  createBackupDocument,
  importBackup,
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
const SUBTASK_ID = "01900000-0000-7000-8000-000000000004";
const MISSING_TASK_ID = "01900000-0000-7000-8000-000000000099";

/**
 * Hand-sign a payload the way a crafted-but-correctly-signed backup would
 * arrive: `createBackupDocument` sanitizes (and now semantically validates)
 * on the way out, so poisoned fixtures bypass it and sign raw bytes.
 */
function signRaw(data: BackupData): Uint8Array {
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
  return serializeBackupDocument({
    ...payload,
    sha256: sha256Hex(payloadBytes),
  });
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
      hermesGatewayUrl: "https://gateway.example.com",
      weekStartsOn: 1,
      defaultRemindTime: "09:00",
    },
    activity: [],
  };
}

function memDb() {
  const { sqlite, close } = openDatabase({ path: ":memory:" });
  return { db: sqlite as unknown as BackupDb, sqlite, close };
}

/** The same bytes must fail format verification regardless of dry/live entry. */
async function expectRejectedEverywhere(bytes: Uint8Array, pattern: RegExp) {
  const verified = verifyBackupBytes(bytes);
  expect(verified.ok).toBe(false);
  expect(verified.errors.join("; ")).toMatch(pattern);
  expect(() => verifyUploadBackup(bytes)).toThrow(BackupVerificationError);
  await expect(importBackup(bytes, { dryRun: true })).rejects.toThrow(
    BackupVerificationError,
  );
  await expect(importBackup(bytes, { dryRun: true })).rejects.toThrow(pattern);

  const target = memDb();
  try {
    await expect(
      importBackup(bytes, { db: target.db, dryRun: false }),
    ).rejects.toThrow(pattern);
    // Verification precedes apply: nothing landed in the target DB.
    expect(
      target.sqlite.prepare("SELECT COUNT(*) AS n FROM tasks").get(),
    ).toEqual({ n: 0 });
  } finally {
    target.close();
  }
}

const GATEWAY_ENV_KEYS = [
  "HERMES_GATEWAY_ALLOW_HTTP",
  "HERMES_ALLOW_HTTP",
  "HERMES_GATEWAY_ALLOW_PRIVATE",
  "HERMES_ALLOW_PRIVATE",
  "HERMES_GATEWAY_ALLOW_LOOPBACK",
] as const;

describe("backup semantic validation (settings / integer affinity / RRULE)", () => {
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    // Gateway validation honors HERMES_*_ALLOW_* opt-ins; pin the strict
    // default policy for these tests regardless of the host environment.
    for (const key of GATEWAY_ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of GATEWAY_ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedEnv.clear();
  });

  it("restores a valid rich backup (dry-run scratch apply + live apply)", async () => {
    const data = validData();
    // The export path (sanitize -> validate) accepts the same rich document.
    const created = createBackupDocument(data, { exportedAt: NOW });
    expect(verifyBackupBytes(created.bytes).ok).toBe(true);

    const bytes = signRaw(validData());
    expect(verifyBackupBytes(bytes).ok).toBe(true);

    const dry = await importBackup(bytes, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.counts.tasks).toBe(1);
    expect(dry.counts.subtasks).toBe(1);

    const target = memDb();
    try {
      const live = await importBackup(bytes, {
        db: target.db,
        dryRun: false,
      });
      expect(live.dryRun).toBe(false);
      expect(
        target.sqlite
          .prepare("SELECT rrule, rev, priority FROM tasks WHERE id = ?")
          .get(TASK_ID),
      ).toEqual({ rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO", rev: 3, priority: 2 });
      expect(
        target.sqlite
          .prepare("SELECT pinned FROM lists WHERE id = ?")
          .get(LIST_ID),
      ).toEqual({ pinned: 1 });
      expect(
        target.sqlite
          .prepare("SELECT done FROM subtasks WHERE id = ?")
          .get(SUBTASK_ID),
      ).toEqual({ done: 1 });
      const theme = target.sqlite
        .prepare("SELECT value FROM settings WHERE key = 'theme'")
        .get() as { value: string };
      expect(theme.value).toBe("dark");
    } finally {
      target.close();
    }
  });

  it("stubs two restored users sharing an 8-hex prefix with distinct usernames", async () => {
    // UUIDv7 ids minted in the same timestamp bucket share their first 8 hex
    // chars; both would derive `restored-aaaaaaaa` and collide on
    // users.username unless the second is deterministically extended.
    const stubA = "aaaaaaaa-1111-4000-8000-000000000001";
    const stubB = "aaaaaaaa-2222-4000-8000-000000000002";
    const secondTaskId = "01900000-0000-7000-8000-000000000005";

    const data = validData();
    // dailyNotes is one stub trigger; a task owned by the second user is the
    // other. The Inbox list owner (USER_ID) is still promoted to `owner`.
    data.dailyNotes = [
      {
        user_id: stubA,
        date: "2026-11-02",
        content: "Stub A note",
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
      },
      {
        user_id: stubB,
        date: "2026-11-02",
        content: "Stub B note",
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
      },
    ];
    data.tasks.push({
      ...data.tasks[0]!,
      id: secondTaskId,
      user_id: stubB,
      title: "Stub B task",
    });

    const bytes = signRaw(data);
    expect(verifyBackupBytes(bytes).ok).toBe(true);

    // Dry-run scratch apply exercises the same stub creation and must pass.
    const dry = await importBackup(bytes, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.counts.dailyNotes).toBe(2);
    expect(dry.counts.tasks).toBe(2);

    const target = memDb();
    try {
      const live = await importBackup(bytes, {
        db: target.db,
        dryRun: false,
      });
      expect(live.dryRun).toBe(false);

      const stubs = target.sqlite
        .prepare(
          `SELECT id, username, role, password_hash FROM users
           WHERE id IN (?, ?) ORDER BY id`,
        )
        .all(stubA, stubB) as Array<{
        id: string;
        username: string;
        role: string;
        password_hash: string;
      }>;
      expect(stubs).toHaveLength(2);
      // First stub keeps the short single-stub form; the colliding second
      // stub is extended (8 -> 12 hex chars) so the names stay distinct.
      expect(stubs.map((row) => row.username)).toEqual([
        "restored-aaaaaaaa",
        "restored-aaaaaaaa2222",
      ]);
      expect(new Set(stubs.map((row) => row.username)).size).toBe(2);
      expect(stubs.every((row) => row.role === "member")).toBe(true);
      expect(
        stubs.every((row) =>
          row.password_hash.startsWith("UNUSABLE-RESTORED-"),
        ),
      ).toBe(true);

      const owner = target.sqlite
        .prepare("SELECT username, role FROM users WHERE id = ?")
        .get(USER_ID) as { username: string; role: string };
      expect(owner).toEqual({ username: "owner", role: "owner" });
      expect(
        target.sqlite
          .prepare("SELECT COUNT(*) AS n FROM daily_notes")
          .get(),
      ).toEqual({ n: 2 });
    } finally {
      target.close();
    }
  });

  it("exports own-DB partial/wrong-type settings instead of 500ing (lenient export, strict import)", async () => {
    const source = memDb();
    try {
      // Live-DB rows as a legacy/partial install can hold them: a digest
      // written before `weekly` existed, a wrong-typed theme object, and a
      // numeric hermesMode. Export (the safety net) must not fail on the
      // owner's own settings state.
      const put = source.sqlite.prepare(
        `INSERT INTO settings (key, value, rev, updated_at) VALUES (?, ?, 1, ?)`,
      );
      put.run(
        "digest",
        JSON.stringify({ morning: { enabled: true, time: "07:30" } }),
        NOW,
      );
      put.run("theme", JSON.stringify({}), NOW);
      put.run("hermesMode", JSON.stringify(123), NOW);
      put.run("timezone", JSON.stringify("America/New_York"), NOW);

      const built = await buildBackupBytes(source.db, { exportedAt: NOW });

      // Partial digest is normalized through the reader's defaults
      // (morning preference preserved, weekly filled); keys that still
      // fail strict validation are omitted rather than exported poison.
      expect(built.document.data.settings["digest"]).toEqual({
        morning: { enabled: true, time: "07:30" },
        weekly: { enabled: false, day: 1, time: "08:00" },
      });
      expect(built.document.data.settings).not.toHaveProperty("theme");
      expect(built.document.data.settings).not.toHaveProperty("hermesMode");
      expect(built.document.data.settings["timezone"]).toBe(
        "America/New_York",
      );

      // Roundtrip: the lenient export verifies and imports cleanly.
      expect(verifyBackupBytes(built.bytes).ok).toBe(true);
      const target = memDb();
      try {
        const restored = await importBackup(built.bytes, {
          db: target.db,
          dryRun: false,
        });
        expect(restored.dryRun).toBe(false);
        const digestRow = target.sqlite
          .prepare("SELECT value FROM settings WHERE key = 'digest'")
          .get() as { value: string };
        expect(JSON.parse(digestRow.value)).toEqual({
          morning: { enabled: true, time: "07:30" },
          weekly: { enabled: false, day: 1, time: "08:00" },
        });
        expect(
          target.sqlite
            .prepare("SELECT value FROM settings WHERE key = 'theme'")
            .get(),
        ).toBeUndefined();
      } finally {
        target.close();
      }
    } finally {
      source.close();
    }
  });

  it("exports poisoned live-DB table rows instead of 500ing (lenient export, strict import)", async () => {
    const source = memDb();
    try {
      // Live-DB rows SQLite affinity lets through: text in INTEGER columns
      // passes rev>=1 (TEXT > INTEGER), out-of-domain booleans have no
      // CHECK, and an unparseable/Minutely RRULE is just TEXT. Before the
      // fix, buildBackupBytes threw BackupVerificationError on this DB —
      // and so did the restore pre-restore snapshot (exportBackup), so the
      // DB could not be restored away either.
      source.sqlite
        .prepare(
          `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
           VALUES (?, 'owner', 'x', 'UTC', 1, ?, ?)`,
        )
        .run(USER_ID, NOW, NOW);
      source.sqlite
        .prepare(
          `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, pinned, header_note_collapsed, rev, created_at, updated_at, deleted_at)
           VALUES (?, ?, 'Inbox', 'V00000000000000', 1, 9, 7, 'x', ?, ?, NULL)`,
        )
        .run(LIST_ID, USER_ID, NOW, NOW);

      const insertTask = source.sqlite.prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, all_day, timezone,
            dtstart_local, rrule, recurrence_until_utc, recurrence_until_date,
            recurrence_count, wkst, reminder_time_local, occurrence_seq,
            missed_count, recurrence_mode, clamp_policy, sort_key, rev,
            created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, 'open', 2, ?, 'America/New_York', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'schedule', 'skip', 'V00000000000000', ?, ?, ?, NULL)`,
      );
      // Garbage rule + garbage dtstart + text rev/counts + all_day=2.
      insertTask.run(
        TASK_ID, USER_ID, LIST_ID, "Poisoned", 2, "garbage", "not-a-rule",
        null, null, "x", "XX", null, "x", "x", "x", NOW, NOW,
      );
      // Unsupported cadence enum value the shared parser rejects.
      const minutelyTaskId = "01900000-0000-7000-8000-000000000006";
      insertTask.run(
        minutelyTaskId, USER_ID, LIST_ID, "Minutely", 0, "2026-11-02T09:00:00",
        "RRULE:FREQ=MINUTELY", null, null, null, null, null, 0, 0, 2, NOW, NOW,
      );
      // Valid rule whose satellites are legacy ""-means-unset shapes.
      const emptyUntilTaskId = "01900000-0000-7000-8000-000000000007";
      insertTask.run(
        emptyUntilTaskId, USER_ID, LIST_ID, "Empty until", 1, "2026-11-02",
        "RRULE:FREQ=WEEKLY;BYDAY=MO", "", "", null, "", "", 0, 0, 1, NOW, NOW,
      );

      const built = await buildBackupBytes(source.db, { exportedAt: NOW });

      const list = built.document.data.lists[0]!;
      expect(list["pinned"]).toBe(1);
      expect(list["header_note_collapsed"]).toBe(1);
      expect(list["rev"]).toBe(1);

      const byId = new Map(
        built.document.data.tasks.map((row) => [String(row["id"]), row]),
      );
      const poisoned = byId.get(TASK_ID)!;
      expect(poisoned["rrule"]).toBeNull();
      expect(poisoned["recurrence_count"]).toBeNull();
      expect(poisoned["recurrence_until_utc"]).toBeNull();
      expect(poisoned["recurrence_until_date"]).toBeNull();
      expect(poisoned["wkst"]).toBeNull();
      expect(poisoned["dtstart_local"]).toBeNull();
      expect(poisoned["all_day"]).toBe(1);
      expect(poisoned["rev"]).toBe(1);
      expect(poisoned["occurrence_seq"]).toBe(0);
      expect(poisoned["missed_count"]).toBe(0);

      const minutely = byId.get(minutelyTaskId)!;
      expect(minutely["rrule"]).toBeNull();
      expect(minutely["recurrence_count"]).toBeNull();
      expect(minutely["wkst"]).toBeNull();
      // A valid dtstart survives the degrade.
      expect(minutely["dtstart_local"]).toBe("2026-11-02T09:00:00");

      const emptyUntil = byId.get(emptyUntilTaskId)!;
      expect(emptyUntil["rrule"]).toBe("RRULE:FREQ=WEEKLY;BYDAY=MO");
      expect(emptyUntil["recurrence_until_utc"]).toBeNull();
      expect(emptyUntil["recurrence_until_date"]).toBeNull();
      expect(emptyUntil["reminder_time_local"]).toBeNull();
      expect(emptyUntil["wkst"]).toBeNull();
      expect(emptyUntil["dtstart_local"]).toBe("2026-11-02");

      // Export does not mutate the live DB.
      expect(
        source.sqlite
          .prepare("SELECT rrule, rev FROM tasks WHERE id = ?")
          .get(TASK_ID),
      ).toEqual({ rrule: "not-a-rule", rev: "x" });

      // Roundtrip: the lenient export strict-imports cleanly into a fresh DB.
      expect(verifyBackupBytes(built.bytes).ok).toBe(true);
      const target = memDb();
      try {
        const restored = await importBackup(built.bytes, {
          db: target.db,
          dryRun: false,
        });
        expect(restored.dryRun).toBe(false);
        expect(
          target.sqlite
            .prepare(
              `SELECT rrule, rev, all_day, dtstart_local, recurrence_count,
                      recurrence_until_utc, wkst, occurrence_seq, missed_count
               FROM tasks WHERE id = ?`,
            )
            .get(TASK_ID),
        ).toEqual({
          rrule: null,
          rev: 1,
          all_day: 1,
          dtstart_local: null,
          recurrence_count: null,
          recurrence_until_utc: null,
          wkst: null,
          occurrence_seq: 0,
          missed_count: 0,
        });
        expect(
          target.sqlite
            .prepare("SELECT pinned, header_note_collapsed, rev FROM lists WHERE id = ?")
            .get(LIST_ID),
        ).toEqual({ pinned: 1, header_note_collapsed: 1, rev: 1 });
        expect(
          target.sqlite
            .prepare(
              "SELECT rrule, recurrence_until_utc FROM tasks WHERE id = ?",
            )
            .get(emptyUntilTaskId),
        ).toEqual({
          rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO",
          recurrence_until_utc: null,
        });
      } finally {
        target.close();
      }
    } finally {
      source.close();
    }
  });

  it("export-sanitizes integer affinity generically and keeps a rule poisoned only by dtstart", () => {
    const data = validData();
    data.tasks[0]!["priority"] = 9;
    data.tasks[0]!["rev"] = 0;
    data.tasks[0]!["recurrence_count"] = 0;
    data.tasks[0]!["occurrence_seq"] = -2;
    data.tasks[0]!["missed_count"] = 1.9;
    data.tasks[0]!["dtstart_local"] = "garbage";
    data.lists[0]!["pinned"] = 9;
    data.lists[0]!["header_note_collapsed"] = 3;
    data.lists[0]!["rev"] = 1.5;
    data.subtasks![0]!["done"] = 9;
    data.subtasks![0]!["rev"] = "x";

    const created = createBackupDocument(data, { exportedAt: NOW });
    const task = created.document.data.tasks[0]!;
    expect(task["priority"]).toBe(4);
    expect(task["rev"]).toBe(1);
    expect(task["recurrence_count"]).toBeNull();
    expect(task["occurrence_seq"]).toBe(0);
    expect(task["missed_count"]).toBe(1);
    // Garbage dtstart alone does not degrade a valid rule.
    expect(task["dtstart_local"]).toBeNull();
    expect(task["rrule"]).toBe("RRULE:FREQ=WEEKLY;BYDAY=MO");

    const list = created.document.data.lists[0]!;
    expect(list["pinned"]).toBe(1);
    expect(list["header_note_collapsed"]).toBe(1);
    expect(list["rev"]).toBe(1);

    const subtask = created.document.data.subtasks![0]!;
    expect(subtask["done"]).toBe(1);
    expect(subtask["rev"]).toBe(1);

    expect(verifyBackupBytes(created.bytes).ok).toBe(true);
  });

  it("accepts '' recurrence-until/reminder fields on strict import (treated as null)", async () => {
    const data = validData();
    data.tasks[0]!["recurrence_until_utc"] = "";
    data.tasks[0]!["recurrence_until_date"] = "";
    data.tasks[0]!["reminder_time_local"] = "";
    data.tasks[0]!["wkst"] = "";
    const bytes = signRaw(data);
    expect(verifyBackupBytes(bytes).ok).toBe(true);

    const dry = await importBackup(bytes, { dryRun: true });
    expect(dry.dryRun).toBe(true);

    const target = memDb();
    try {
      const live = await importBackup(bytes, {
        db: target.db,
        dryRun: false,
      });
      expect(live.dryRun).toBe(false);
      expect(
        target.sqlite
          .prepare(
            `SELECT rrule, recurrence_until_utc, recurrence_until_date,
                    reminder_time_local, wkst FROM tasks WHERE id = ?`,
          )
          .get(TASK_ID),
      ).toEqual({
        rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO",
        recurrence_until_utc: null,
        recurrence_until_date: null,
        reminder_time_local: null,
        wkst: null,
      });
    } finally {
      target.close();
    }
  });

  it("rejects wrong-typed settings values in dry-run and live paths", async () => {
    const badTimezone = validData();
    (badTimezone.settings as Record<string, unknown>)["timezone"] = 12345;
    await expectRejectedEverywhere(
      signRaw(badTimezone),
      /data\.settings\.timezone/,
    );

    const badMode = validData();
    (badMode.settings as Record<string, unknown>)["hermesMode"] = 123;
    await expectRejectedEverywhere(
      signRaw(badMode),
      /data\.settings\.hermesMode/,
    );

    const badTheme = validData();
    (badTheme.settings as Record<string, unknown>)["theme"] = {};
    await expectRejectedEverywhere(
      signRaw(badTheme),
      /data\.settings\.theme/,
    );
  });

  it("rejects an SSRF-shaped hermes gateway URL", async () => {
    const data = validData();
    (data.settings as Record<string, unknown>)["hermesGatewayUrl"] =
      "http://169.254.169.254/latest/meta-data/";
    await expectRejectedEverywhere(
      signRaw(data),
      /data\.settings\.hermesGatewayUrl/,
    );
  });

  it('rejects TEXT in integer columns (tasks.rev = "x")', async () => {
    const data = validData();
    data.tasks[0]!["rev"] = "x";
    await expectRejectedEverywhere(signRaw(data), /tasks\.rev/);

    const fractional = validData();
    fractional.lists[0]!["rev"] = 1.5;
    await expectRejectedEverywhere(signRaw(fractional), /lists\.rev/);

    const zeroRev = validData();
    zeroRev.tasks[0]!["rev"] = 0;
    await expectRejectedEverywhere(signRaw(zeroRev), /tasks\.rev/);
  });

  it("rejects out-of-domain boolean/integer columns", async () => {
    const badAllDay = validData();
    badAllDay.tasks[0]!["all_day"] = 2;
    await expectRejectedEverywhere(signRaw(badAllDay), /tasks\.all_day/);

    const badPinned = validData();
    badPinned.lists[0]!["pinned"] = 9;
    await expectRejectedEverywhere(signRaw(badPinned), /lists\.pinned/);

    const badDone = validData();
    badDone.subtasks![0]!["done"] = 2;
    await expectRejectedEverywhere(signRaw(badDone), /subtasks\.done/);

    const badPriority = validData();
    badPriority.tasks[0]!["priority"] = 9;
    await expectRejectedEverywhere(signRaw(badPriority), /tasks\.priority/);

    // JSON booleans are not the exported 0|1 numbers either.
    const boolAllDay = validData();
    boolAllDay.tasks[0]!["all_day"] = true;
    await expectRejectedEverywhere(signRaw(boolAllDay), /tasks\.all_day/);
  });

  it("rejects a negative ical_sequence on tasks (would emit SEQUENCE:-5)", async () => {
    const data = validData();
    data.tasks[0]!["ical_sequence"] = -5;
    await expectRejectedEverywhere(signRaw(data), /tasks\.ical_sequence/);
  });

  it("rejects a negative ical_sequence on task recurrence exceptions", async () => {
    const data = validData();
    data.taskRecurrenceExceptions = [
      {
        id: "01900000-0000-7000-8000-000000000006",
        task_id: TASK_ID,
        user_id: USER_ID,
        recurrence_id: "2026-11-02T09:00:00",
        caldav_href: "exception.ics",
        ical_sequence: -1,
        patch_json: "{}",
        status: null,
        completed_at: null,
        ical_extra_json: null,
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ];
    await expectRejectedEverywhere(
      signRaw(data),
      /taskRecurrenceExceptions\.ical_sequence/,
    );
  });

  it("accepts ical_sequence 0 on tasks and exceptions", async () => {
    const data = validData();
    data.tasks[0]!["ical_sequence"] = 0;
    data.taskRecurrenceExceptions = [
      {
        id: "01900000-0000-7000-8000-000000000006",
        task_id: TASK_ID,
        user_id: USER_ID,
        recurrence_id: "2026-11-02T09:00:00",
        caldav_href: "exception.ics",
        ical_sequence: 0,
        patch_json: "{}",
        status: null,
        completed_at: null,
        ical_extra_json: null,
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ];
    const bytes = signRaw(data);
    expect(verifyBackupBytes(bytes).ok).toBe(true);
    const dry = await importBackup(bytes, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.counts.taskRecurrenceExceptions).toBe(1);
  });

  it("export-clamps a negative ical_sequence to 0 instead of throwing", () => {
    const data = validData();
    data.tasks[0]!["ical_sequence"] = -5;
    data.taskRecurrenceExceptions = [
      {
        id: "01900000-0000-7000-8000-000000000006",
        task_id: TASK_ID,
        user_id: USER_ID,
        recurrence_id: "2026-11-02T09:00:00",
        caldav_href: "exception.ics",
        ical_sequence: -7,
        patch_json: "{}",
        status: null,
        completed_at: null,
        ical_extra_json: null,
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ];
    const { document, bytes } = createBackupDocument(data, {
      exportedAt: NOW,
    });
    expect(document.data.tasks[0]?.["ical_sequence"]).toBe(0);
    expect(
      document.data.taskRecurrenceExceptions?.[0]?.["ical_sequence"],
    ).toBe(0);
    // The clamped export strict-imports cleanly.
    expect(verifyBackupBytes(bytes).ok).toBe(true);
  });

  it("rejects a garbage RRULE naming the task id", async () => {
    const data = validData();
    data.tasks[0]!["rrule"] = "not-a-rule";
    const bytes = signRaw(data);
    const verified = verifyBackupBytes(bytes);
    expect(verified.ok).toBe(false);
    expect(verified.errors.join("; ")).toContain(TASK_ID);
    expect(verified.errors.join("; ")).toMatch(/tasks\.rrule/);
    await expect(importBackup(bytes, { dryRun: true })).rejects.toThrow(
      new RegExp(TASK_ID),
    );

    const target = memDb();
    try {
      await expect(
        importBackup(bytes, { db: target.db, dryRun: false }),
      ).rejects.toThrow(new RegExp(TASK_ID));
    } finally {
      target.close();
    }
  });

  it("rejects a non-string RRULE", async () => {
    const data = validData();
    data.tasks[0]!["rrule"] = 42;
    await expectRejectedEverywhere(signRaw(data), /tasks\.rrule/);
  });

  it("dry-run scratch apply rejects an FK-bogus subtask before counts", async () => {
    const data = validData();
    data.subtasks![0]!["task_id"] = MISSING_TASK_ID;
    const bytes = signRaw(data);
    // Format-layer verification alone still passes (documented semantics):
    // the scratch temp-apply inside importBackup is what catches FK doom.
    expect(verifyBackupBytes(bytes).ok).toBe(true);
    await expect(importBackup(bytes, { dryRun: true })).rejects.toThrow(
      /foreign key/i,
    );
    await expect(importBackup(bytes, { dryRun: true })).rejects.toThrow(
      BackupVerificationError,
    );

    const target = memDb();
    try {
      await expect(
        importBackup(bytes, { db: target.db, dryRun: false }),
      ).rejects.toThrow(/foreign key/i);
    } finally {
      target.close();
    }
  });
});
