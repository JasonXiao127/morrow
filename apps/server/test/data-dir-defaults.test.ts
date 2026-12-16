/**
 * Derived data-dir defaults: with BACKUP_DIR / ATTACHMENTS_DIR unset, both
 * resolvers must land next to the effective database
 * (`dirname(resolveDatabasePath())`), never under cwd/data — DATABASE_PATH
 * itself defaults to /data/morrow.db, so the derived dirs are /data/backups
 * and /data/attachments. Explicit env still wins.
 *
 * Resolver strings only: these tests never create the /data directories.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveDatabasePath } from "@morrow/db";
import { resolveAttachmentsDir } from "../src/attachments.js";
import { resolveBackupDir } from "../src/backup.js";

const KEYS = ["DATABASE_PATH", "BACKUP_DIR", "ATTACHMENTS_DIR"] as const;
const saved = new Map<string, string | undefined>();

function snapshotEnv(): void {
  for (const key of KEYS) saved.set(key, process.env[key]);
}

function restoreEnv(): void {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
}

afterEach(restoreEnv);

describe("backup/attachments dir defaults follow the effective DB dir", () => {
  it("defaults next to /data/morrow.db when DATABASE_PATH is unset", () => {
    snapshotEnv();
    delete process.env["DATABASE_PATH"];
    delete process.env["BACKUP_DIR"];
    delete process.env["ATTACHMENTS_DIR"];

    expect(resolveDatabasePath()).toBe("/data/morrow.db");
    expect(resolveBackupDir()).toBe("/data/backups");
    expect(resolveAttachmentsDir()).toBe("/data/attachments");
    expect(resolveBackupDir()).toBe(
      path.join(path.dirname(resolveDatabasePath()), "backups"),
    );
    expect(resolveAttachmentsDir()).toBe(
      path.join(path.dirname(resolveDatabasePath()), "attachments"),
    );
  });

  it("follows a custom DATABASE_PATH directory", () => {
    snapshotEnv();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-datadir-"));
    try {
      const dbPath = path.join(dir, "nested", "morrow.db");
      process.env["DATABASE_PATH"] = dbPath;
      delete process.env["BACKUP_DIR"];
      delete process.env["ATTACHMENTS_DIR"];

      expect(resolveDatabasePath()).toBe(dbPath);
      expect(resolveBackupDir()).toBe(path.join(dir, "nested", "backups"));
      expect(resolveAttachmentsDir()).toBe(
        path.join(dir, "nested", "attachments"),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("explicit BACKUP_DIR / ATTACHMENTS_DIR win over the derived default", () => {
    snapshotEnv();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-datadir-"));
    try {
      process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
      process.env["BACKUP_DIR"] = path.join(dir, "elsewhere", "backups");
      process.env["ATTACHMENTS_DIR"] = path.join(dir, "elsewhere", "files");

      expect(resolveBackupDir()).toBe(path.join(dir, "elsewhere", "backups"));
      expect(resolveAttachmentsDir()).toBe(
        path.join(dir, "elsewhere", "files"),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats whitespace-only BACKUP_DIR / ATTACHMENTS_DIR as unset and trims padded explicit values (D7)", () => {
    snapshotEnv();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-datadir-"));
    try {
      process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
      process.env["BACKUP_DIR"] = "   ";
      process.env["ATTACHMENTS_DIR"] = "   ";
      expect(resolveBackupDir()).toBe(path.join(dir, "backups"));
      expect(resolveAttachmentsDir()).toBe(path.join(dir, "attachments"));
      // resolveDatabasePath (shared resolver) also trims.
      process.env["DATABASE_PATH"] = `  ${path.join(dir, "morrow.db")}  `;
      expect(resolveDatabasePath()).toBe(path.join(dir, "morrow.db"));
      process.env["BACKUP_DIR"] = `  ${path.join(dir, "elsewhere", "backups")}  `;
      expect(resolveBackupDir()).toBe(
        path.join(dir, "elsewhere", "backups"),
      );
      // Ends trimmed only: internal spaces in an explicit value survive.
      process.env["ATTACHMENTS_DIR"] =
        `  ${path.join(dir, "elsewhere a b", "files")}  `;
      expect(resolveAttachmentsDir()).toBe(
        path.join(dir, "elsewhere a b", "files"),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats empty BACKUP_DIR / ATTACHMENTS_DIR as unset", () => {
    snapshotEnv();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-datadir-"));
    try {
      process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
      process.env["BACKUP_DIR"] = "";
      process.env["ATTACHMENTS_DIR"] = "";

      expect(resolveBackupDir()).toBe(path.join(dir, "backups"));
      expect(resolveAttachmentsDir()).toBe(path.join(dir, "attachments"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
