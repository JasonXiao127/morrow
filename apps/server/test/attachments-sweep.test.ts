/**
 * M6.2: attachment bytes can outlive their metadata.
 *
 * A task delete cascades `attachments` rows but leaves files in
 * ATTACHMENTS_DIR, and a crashed upload can leave a `.upload-*` temp file.
 * `sweepOrphanAttachmentFiles` reconciles the directory with the DB while
 * keeping soft-deleted rows (their bytes are restorable) and in-flight uploads
 * safe.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ATTACHMENT_UPLOAD_GRACE_MS,
  sweepOrphanAttachmentFiles,
} from "../src/attachments.js";
import {
  SEED_NOW,
  SEED_TASK_ID,
  SEED_USER_ID,
  memBackupDb,
  seedSecretsDb,
} from "./helpers.js";

const NOW = new Date("2026-11-02T12:00:00.000Z");

let dir = "";
let store: ReturnType<typeof memBackupDb>;
let nextId = 0;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-attach-sweep-"));
  store = memBackupDb();
  seedSecretsDb(store.db);
  nextId = 0;
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeFile(name: string): string {
  const fullPath = path.join(dir, name);
  fs.writeFileSync(fullPath, `body:${name}`);
  return fullPath;
}

function insertAttachment(storagePath: string, deletedAt: string | null = null): void {
  nextId += 1;
  store.db
    .prepare(
      `INSERT INTO attachments
         (id, task_id, user_id, filename, mime_type, bytes, sha256,
          storage_path, rev, created_at, deleted_at)
       VALUES (?, ?, ?, 'note.txt', 'text/plain', 1, ?, ?, 1, ?, ?)`,
    )
    .run(
      `attachment-${nextId}`,
      SEED_TASK_ID,
      SEED_USER_ID,
      "0".repeat(64),
      storagePath,
      SEED_NOW,
      deletedAt,
    );
}

describe("sweepOrphanAttachmentFiles", () => {
  it("keeps files referenced by live and soft-deleted rows", () => {
    const live = writeFile("live-file");
    const softDeleted = writeFile("soft-deleted-file");
    insertAttachment(live);
    insertAttachment(softDeleted, SEED_NOW);

    const result = sweepOrphanAttachmentFiles(store.db, {
      dir,
      now: NOW,
    });

    expect(result).toEqual({
      removed: 0,
      kept: 2,
      skippedRecent: 0,
      errors: 0,
      dryRun: false,
    });
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.existsSync(softDeleted)).toBe(true);
  });

  it("removes an unreferenced file", () => {
    const orphan = writeFile("orphan-file");

    const result = sweepOrphanAttachmentFiles(store.db, { dir, now: NOW });

    expect(result.removed).toBe(1);
    expect(result.errors).toBe(0);
    expect(fs.existsSync(orphan)).toBe(false);
  });

  it("removes stale .upload-* temps but keeps recent in-flight uploads", () => {
    const stale = writeFile(".upload-stale");
    const recent = writeFile(".upload-recent");
    fs.utimesSync(
      stale,
      new Date(NOW.getTime() - 2 * ATTACHMENT_UPLOAD_GRACE_MS),
      new Date(NOW.getTime() - 2 * ATTACHMENT_UPLOAD_GRACE_MS),
    );
    fs.utimesSync(
      recent,
      new Date(NOW.getTime() - 1000),
      new Date(NOW.getTime() - 1000),
    );

    const result = sweepOrphanAttachmentFiles(store.db, { dir, now: NOW });

    expect(result).toMatchObject({ removed: 1, skippedRecent: 1, errors: 0 });
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
  });

  it("reports on a dry run without deleting", () => {
    const orphan = writeFile("dry-run-orphan");

    const result = sweepOrphanAttachmentFiles(store.db, {
      dir,
      now: NOW,
      dryRun: true,
    });

    expect(result).toEqual({
      removed: 1,
      kept: 0,
      skippedRecent: 0,
      errors: 0,
      dryRun: true,
    });
    expect(fs.existsSync(orphan)).toBe(true);
  });

  it("does not follow or delete directories and symlinks", () => {
    const outside = fs.mkdtempSync(
      path.join(os.tmpdir(), "morrow-attach-sweep-outside-"),
    );
    try {
      const outsideFile = path.join(outside, "secret.txt");
      fs.writeFileSync(outsideFile, "must stay");
      const nested = path.join(dir, "nested");
      fs.mkdirSync(nested);
      fs.writeFileSync(path.join(nested, "inside.txt"), "must stay");
      const link = path.join(dir, "escape-link");
      fs.symlinkSync(outsideFile, link);

      const result = sweepOrphanAttachmentFiles(store.db, { dir, now: NOW });

      expect(result).toEqual({
        removed: 0,
        kept: 0,
        skippedRecent: 0,
        errors: 0,
        dryRun: false,
      });
      expect(fs.existsSync(outsideFile)).toBe(true);
      expect(fs.existsSync(path.join(nested, "inside.txt"))).toBe(true);
      expect(fs.existsSync(link)).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("returns quietly when the attachments directory does not exist", () => {
    const missing = path.join(dir, "not-created");
    expect(
      sweepOrphanAttachmentFiles(store.db, { dir: missing, now: NOW }),
    ).toEqual({
      removed: 0,
      kept: 0,
      skippedRecent: 0,
      errors: 0,
      dryRun: false,
    });
  });
});
