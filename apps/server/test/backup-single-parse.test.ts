/**
 * Phase 1B-1: the upload gate parses JSON exactly once while keeping the
 * canonical-byte SHA-256/HMAC checks, and boot warns when the configured
 * backup cap is unsafe for the container's memory limit.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BACKUP_MAX_MEMORY_RATIO,
  backupMemoryWarning,
  createBackupDocument,
  effectiveMemoryLimitBytes,
  verifyUploadBackup,
  type BackupData,
} from "../src/backup.js";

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
    tasks: [],
    taskCompletions: [],
    settings: { timezone: "UTC" },
    conversations: [],
    activity: [],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("single-parse upload verification", () => {
  it("parses exactly once per upload", () => {
    const { bytes } = createBackupDocument(sampleData(), { exportedAt: NOW });
    const realParse = JSON.parse;
    const parse = vi.spyOn(JSON, "parse");
    parse.mockImplementation((text: string, reviver?: unknown) => {
      if (reviver === undefined) return realParse(text);
      return realParse(text, reviver as never);
    });

    const document = verifyUploadBackup(bytes);
    expect(document.format).toBe("morrow.backup");
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it("still rejects a one-byte tamper", () => {
    const { bytes } = createBackupDocument(sampleData(), { exportedAt: NOW });
    const tampered = Buffer.from(bytes);
    const index = tampered.indexOf("UTC");
    tampered[index] ^= 0x01;
    expect(() => verifyUploadBackup(tampered)).toThrow(/sha256|canonical/i);
  });

  it("still rejects deep JSON before it can exhaust the stack", () => {
    let nested: unknown = "leaf";
    for (let i = 0; i < 200; i += 1) nested = { nested };
    const text = JSON.stringify({
      format: "morrow.backup",
      version: 1,
      exportedAt: NOW,
      appVersion: "0.3.0",
      schemaVersion: 3,
      sha256: "0".repeat(64),
      data: nested,
    });
    expect(() => verifyUploadBackup(text)).toThrow(/depth limit/i);
  });

  it("rejects a stripped HMAC when a key is configured", () => {
    const { bytes } = createBackupDocument(sampleData(), { exportedAt: NOW });
    expect(() =>
      verifyUploadBackup(bytes, { hmacKey: "test-key" }),
    ).toThrow(/missing required HMAC/i);
  });
});

describe("backup memory warning", () => {
  it("warns when the cap is above the safe ratio", () => {
    const warning = backupMemoryWarning(128 * 1024 * 1024, 1024 ** 3);
    expect(warning).not.toBeNull();
    expect(warning?.ratio).toBeCloseTo(0.125, 5);
  });

  it("keeps the 25 MiB default quiet on a 1 GiB container", () => {
    expect(backupMemoryWarning(25 * 1024 * 1024, 1024 ** 3)).toBeNull();
    expect(BACKUP_MAX_MEMORY_RATIO).toBe(0.04);
  });

  it("warns for a 64 MiB cap on a 1 GiB container (12-20x import RSS)", () => {
    const warning = backupMemoryWarning(64 * 1024 * 1024, 1024 ** 3);
    expect(warning).not.toBeNull();
    expect(warning?.ratio).toBeCloseTo(0.0625, 5);
    expect(backupMemoryWarning(128 * 1024 * 1024, 1024 ** 3)).not.toBeNull();
  });

  it("reads cgroup v2, skips 'max', and falls back to total memory", () => {
    const files: Record<string, string> = {
      "/sys/fs/cgroup/memory.max": "max",
      "/sys/fs/cgroup/memory/memory.limit_in_bytes": "536870912",
    };
    expect(
      effectiveMemoryLimitBytes(
        (file) => {
          const value = files[file];
          if (value === undefined) throw new Error("ENOENT");
          return value;
        },
        () => 8 * 1024 ** 3,
      ),
    ).toBe(512 * 1024 * 1024);
  });
});
