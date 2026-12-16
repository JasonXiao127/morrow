/**
 * Live-restore attachment sweep: JSON backups exclude attachment bytes and
 * the pre-restore snapshot is JSON-only, so a same-instance restore must
 * never *delete* the files its swap orphans. They are quarantined under
 * `<ATTACHMENTS_DIR>/.quarantine/<timestamp>/` (recoverable bytes), and the
 * dry-run diff reports the exposure before the operator confirms.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, resolveDatabasePath } from "@morrow/db";
import {
  exportBackup,
  readBackupDataFromDb,
  type BackupDb,
  type BackupLogger,
} from "../src/backup.js";
import { resetConfigCache } from "../src/config.js";
import {
  computeRestoreDiff,
  previewAttachmentSweep,
  quarantineOrphanAttachmentFiles,
  readLiveBackupData,
  restoreDatabaseFromBackup,
} from "../src/restore.js";
import {
  SEED_NOW,
  SEED_TASK_ID,
  SEED_USER_ID,
  memBackupDb,
  seedSecretsDb,
} from "./helpers.js";

const NOW = new Date("2026-11-02T12:00:00.000Z");

describe("quarantineOrphanAttachmentFiles (unit)", () => {
  let dir = "";
  let store: ReturnType<typeof memBackupDb>;
  let nextId = 0;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-restore-quarantine-"));
    store = memBackupDb();
    seedSecretsDb(store.db);
    nextId = 0;
  });

  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeFile(name: string, body: string | Buffer = `body:${name}`): string {
    const fullPath = path.join(dir, name);
    fs.writeFileSync(fullPath, body);
    return fullPath;
  }

  function insertAttachment(storagePath: string): void {
    nextId += 1;
    store.db
      .prepare(
        `INSERT INTO attachments
           (id, task_id, user_id, filename, mime_type, bytes, sha256,
            storage_path, rev, created_at, deleted_at)
         VALUES (?, ?, ?, 'note.txt', 'text/plain', 1, ?, ?, 1, ?, NULL)`,
      )
      .run(
        `attachment-${nextId}`,
        SEED_TASK_ID,
        SEED_USER_ID,
        "0".repeat(64),
        storagePath,
        SEED_NOW,
      );
  }

  it("moves orphans to .quarantine/<ts>/ with identical bytes and keeps referenced files", () => {
    const bytes = Buffer.from([0, 1, 2, 250, 251, 10, 13, 0, 99]);
    const referenced = writeFile("referenced-file");
    const orphan = writeFile("orphan-file", bytes);
    insertAttachment(referenced);

    const result = quarantineOrphanAttachmentFiles(store.db, { dir, now: NOW });

    expect(result).toMatchObject({ quarantined: 1, kept: 1, errors: 0 });
    expect(result.quarantineDir).toBe(
      path.join(dir, ".quarantine", "2026-11-02T12-00-00-000Z"),
    );
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.readFileSync(path.join(result.quarantineDir!, "orphan-file"))).toEqual(
      bytes,
    );
    expect(fs.existsSync(referenced)).toBe(true);
  });

  it("dry run counts without moving or creating the quarantine dir", () => {
    const orphan = writeFile("dry-orphan");

    const result = quarantineOrphanAttachmentFiles(store.db, {
      dir,
      now: NOW,
      dryRun: true,
    });

    expect(result).toMatchObject({ quarantined: 1, errors: 0, dryRun: true });
    expect(result.quarantineDir).toBeNull();
    expect(fs.existsSync(orphan)).toBe(true);
    expect(fs.existsSync(path.join(dir, ".quarantine"))).toBe(false);
  });

  it("tolerates a referenced file that is already missing", () => {
    insertAttachment(path.join(dir, "already-gone"));

    const result = quarantineOrphanAttachmentFiles(store.db, { dir, now: NOW });

    expect(result).toMatchObject({ quarantined: 0, kept: 0, errors: 0 });
    expect(result.quarantineDir).toBeNull();
  });

  it("keeps files in place when the quarantine dir cannot be created", () => {
    // A regular file named `.quarantine` makes `<dir>/.quarantine/<ts>/`
    // un-creatable; the fallback is "keep the bytes", never "delete them".
    writeFile(".quarantine");
    const orphan = writeFile("must-stay");

    const result = quarantineOrphanAttachmentFiles(store.db, { dir, now: NOW });

    expect(result.quarantined).toBe(0);
    expect(result.errors).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(orphan)).toBe(true);
  });

  it("EXDEV fallback removes a partial destination copy and leaves the source untouched", () => {
    const orphan = writeFile("exdev-orphan", "source-bytes");
    const quarantineDir = path.join(dir, ".quarantine-exdev");
    const destination = path.join(quarantineDir, "exdev-orphan");
    const originalRename = fs.renameSync.bind(fs);
    const originalCopy = fs.copyFileSync.bind(fs);
    const coded = (code: string, message: string) => {
      const err = new Error(message) as NodeJS.ErrnoException;
      err.code = code;
      return err;
    };
    // Force the cross-device path: rename always reports EXDEV for the
    // orphan, and the fallback copy writes partial bytes then fails —
    // the state a full disk / interrupted copy leaves behind.
    const renameSpy = vi
      .spyOn(fs, "renameSync")
      .mockImplementation(((src: string, dest: string) => {
        if (src === orphan) throw coded("EXDEV", "cross-device link not permitted");
        return originalRename(src, dest);
      }) as never);
    const copySpy = vi
      .spyOn(fs, "copyFileSync")
      .mockImplementation(((src: string, dest: string) => {
        if (dest === destination) {
          fs.writeFileSync(dest, "partial");
          throw coded("EIO", "simulated copy failure");
        }
        return originalCopy(src, dest);
      }) as never);
    try {
      const result = quarantineOrphanAttachmentFiles(store.db, {
        dir,
        now: NOW,
        quarantineDir,
      });
      expect(result.quarantined).toBe(0);
      expect(result.errors).toBeGreaterThanOrEqual(1);
      // Source bytes are untouched in place and no partial copy is left
      // behind in quarantine to masquerade as the quarantined file.
      expect(fs.readFileSync(orphan, "utf8")).toBe("source-bytes");
      expect(fs.existsSync(destination)).toBe(false);
    } finally {
      renameSpy.mockRestore();
      copySpy.mockRestore();
    }
  });

  it("previews sweep exposure and surfaces it on the restore diff", () => {
    const present = writeFile("present-file");
    writeFile("orphan-file");
    insertAttachment(present);
    insertAttachment(path.join(dir, "missing-file"));

    const preview = previewAttachmentSweep(store.db, { dir, now: NOW });
    expect(preview).toEqual({
      rows: 2,
      files: 2,
      referencedFiles: 1,
      missingFiles: 1,
      // A restore's DB holds no attachment rows, so both files would sweep.
      wouldSweep: 2,
    });

    const live = readBackupDataFromDb(store.db);
    const diff = computeRestoreDiff(live, live, { attachments: preview });
    expect(diff.attachments).toEqual(preview);
    // Pure callers without a preview keep the previous shape.
    expect(computeRestoreDiff(live, live).attachments).toBeUndefined();
  });
});

describe("live restore quarantines orphaned attachment files", () => {
  let dir = "";
  let backupDir = "";
  let attachmentsDir = "";
  let dbPath = "";
  let exportedBytes: Uint8Array;
  let exportedData: ReturnType<typeof readBackupDataFromDb>;
  const savedEnv: Record<string, string | undefined> = {};
  const BYTES = Buffer.from("live-attachment-bytes-\x00\x01\x02", "binary");

  beforeAll(async () => {
    for (const key of [
      "DATABASE_PATH",
      "ATTACHMENTS_DIR",
      "SECRETS_DIR",
      "BACKUP_DIR",
      "MCP_ENABLED",
      "APP_URL",
    ]) {
      savedEnv[key] = process.env[key];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-restore-live-attach-"));
    backupDir = path.join(dir, "backups");
    attachmentsDir = path.join(dir, "attachments");
    dbPath = path.join(dir, "morrow.db");
    fs.mkdirSync(attachmentsDir, { recursive: true });
    process.env["DATABASE_PATH"] = dbPath;
    process.env["ATTACHMENTS_DIR"] = attachmentsDir;
    process.env["SECRETS_DIR"] = path.join(dir, "secrets");
    process.env["BACKUP_DIR"] = backupDir;
    process.env["MCP_ENABLED"] = "false";
    process.env["APP_URL"] = "http://127.0.0.1:3000";
    fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
    resetConfigCache();
    closeDb();

    const db = getDb() as unknown as BackupDb;
    seedSecretsDb(db);
    db.prepare("UPDATE users SET role = 'owner' WHERE id = ?").run(SEED_USER_ID);
    const storagePath = path.join(attachmentsDir, "att-live-1");
    fs.writeFileSync(storagePath, BYTES);
    db.prepare(
      `INSERT INTO attachments
         (id, task_id, user_id, filename, mime_type, bytes, sha256,
          storage_path, rev, created_at, deleted_at)
       VALUES ('att-live-1', ?, ?, 'note.txt', 'text/plain', ?, ?, ?, 1, ?, NULL)`,
    ).run(
      SEED_TASK_ID,
      SEED_USER_ID,
      BYTES.byteLength,
      "1".repeat(64),
      storagePath,
      SEED_NOW,
    );

    const exported = await exportBackup(db, {
      backupDir,
      exportedAt: SEED_NOW,
    });
    exportedBytes = exported.bytes;
    exportedData = exported.document.data;
  }, 30_000);

  afterAll(() => {
    closeDb();
    resetConfigCache();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dry-run preview reports the would-be sweep, then restore quarantines the file", async () => {
    // (b) Preflight: the dry-run diff (via readLiveBackupData's annotated
    // snapshot, which is exactly what the import route passes in) reports
    // the live attachment exposure before anything is swapped.
    const diff = computeRestoreDiff(readLiveBackupData(), exportedData);
    expect(diff.attachments).toMatchObject({
      rows: 1,
      referencedFiles: 1,
      missingFiles: 0,
      wouldSweep: 1,
    });

    const originalPath = path.join(attachmentsDir, "att-live-1");
    const result = await restoreDatabaseFromBackup(dbPath, exportedBytes, {
      backupDir,
      attachmentsDir,
      actor: "test",
    });

    expect(result.attachmentsRemoved).toBe(1);
    expect(result.attachmentsQuarantined).toBe(1);
    expect(result.attachmentsQuarantine).toMatchObject({ count: 1, errors: 0 });
    expect(result.attachmentsQuarantineErrors).toBe(0);
    const quarantinePath = result.attachmentsQuarantinePath;
    expect(quarantinePath).toBeTruthy();
    expect(quarantinePath).toContain(path.join(attachmentsDir, ".quarantine"));
    expect(result.attachmentsQuarantine.path).toBe(quarantinePath);

    // Rows are gone (restored DB has no attachment rows by design) and the
    // file left the live dir, but the bytes survive byte-identical under
    // quarantine — the JSON pre-restore snapshot cannot bring them back.
    const rows = getDb()
      .prepare("SELECT COUNT(*) AS n FROM attachments")
      .get() as { n: number };
    expect(rows.n).toBe(0);
    expect(fs.existsSync(originalPath)).toBe(false);
    expect(fs.readFileSync(path.join(quarantinePath!, "att-live-1"))).toEqual(BYTES);

    // A second restore with nothing to sweep is unchanged apart from the
    // extra result fields, and does not re-sweep the quarantined copy.
    const again = await restoreDatabaseFromBackup(dbPath, exportedBytes, {
      backupDir,
      attachmentsDir,
      actor: "test",
    });
    expect(again.attachmentsRemoved).toBe(0);
    expect(again.attachmentsQuarantined).toBe(0);
    expect(again.attachmentsQuarantineErrors).toBe(0);
    expect(fs.readFileSync(path.join(quarantinePath!, "att-live-1"))).toEqual(BYTES);
  }, 30_000);

  it("threads the restore logger into the pre-restore snapshot export", async () => {
    const savedMaxMb = process.env["BACKUP_MAX_MB"];
    const errorCalls: unknown[][] = [];
    const logger: BackupLogger = {
      error: (obj, msg) => {
        errorCalls.push([obj, msg]);
      },
    };
    try {
      // Make the live snapshot unrestorable under a 1 MiB cap; the input
      // document (exportedBytes) is small, so upload verification still
      // passes and only the pre-restore export is judged over-cap.
      process.env["BACKUP_MAX_MB"] = "1";
      const firstTask = getDb()
        .prepare("SELECT id, user_id FROM tasks ORDER BY created_at ASC, id ASC LIMIT 1")
        .get() as { id: string; user_id: string } | undefined;
      expect(firstTask).toBeTruthy();
      // Two over-long notes rows (export truncates each string to its own
      // cap, so one row alone stays under 1 MiB).
      getDb()
        .prepare("UPDATE tasks SET notes = ? WHERE id = ?")
        .run("x".repeat(1_200_000), firstTask!.id);
      getDb()
        .prepare(
          `INSERT INTO tasks
             (id, user_id, title, notes, status, priority, all_day, timezone,
              recurrence_mode, clamp_policy, missed_count, occurrence_seq,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, 'open', 1, 1, 'UTC', 'schedule', 'skip', 0, 0, ?, ?)`,
        )
        .run(
          "logger-large-task",
          firstTask!.user_id,
          "large task for logger test",
          "y".repeat(1_200_000),
          SEED_NOW,
          SEED_NOW,
        );

      const result = await restoreDatabaseFromBackup(dbPath, exportedBytes, {
        backupDir,
        attachmentsDir,
        actor: "test",
        logger,
      });
      expect(result.preRestore.path).toBeTruthy();
      expect(result.preRestore.bytes).toBeGreaterThan(1024 * 1024);
      expect(
        errorCalls.some((args) =>
          String(args[1] ?? "").includes("backup_not_restorable"),
        ),
      ).toBe(true);
    } finally {
      if (savedMaxMb === undefined) delete process.env["BACKUP_MAX_MB"];
      else process.env["BACKUP_MAX_MB"] = savedMaxMb;
    }
  }, 30_000);
});
