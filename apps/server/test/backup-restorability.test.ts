/**
 * Export restorability warning (A2): an export that exceeds the restore
 * gates (byte cap via `BACKUP_MAX_MB`, JSON node cap via `BACKUP_MAX_NODES`)
 * is still built, but `buildBackupBytes` logs a loud
 * `backup_not_restorable` error and the HTTP export carries
 * `x-morrow-backup-restorable: false`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateX25519Identity, identityToRecipient } from "age-encryption";
import { getDb } from "@morrow/db";
import {
  BACKUP_JSON_LIMITS,
  BACKUP_MAX_BYTES,
  BACKUP_MAX_MB_CEILING,
  BACKUP_MAX_MB_DEFAULT,
  BACKUP_MAX_NODES_DEFAULT,
  BACKUP_MAX_NODES_MAX,
  BACKUP_MAX_NODES_MIN,
  BackupVerificationError,
  backupRestorability,
  buildBackupBytes,
  countBackupJsonNodes,
  createBackupDocument,
  parseJsonWithLimits,
  resolveBackupMaxBytes,
  resolveBackupMaxNodes,
  verifyBackupBytes,
  verifyUploadBackup,
  type BackupData,
} from "../src/backup.js";
import { memBackupDb, seedSecretsDb } from "./helpers.js";

const NOW = "2026-11-02T12:00:00.000Z";
const LIST_ID = "01900000-0000-7000-8000-000000000002";

/** Synthetic backup data with `taskCount` minimal task rows (17 JSON nodes each). */
function manyTasksData(taskCount: number): BackupData {
  return {
    lists: [
      {
        id: LIST_ID,
        user_id: "01900000-0000-7000-8000-000000000001",
        name: "Inbox",
        sort_key: "V00000000000000",
        is_inbox: 1,
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ],
    tasks: Array.from({ length: taskCount }, (_, i) => ({
      id: `01900000-0000-7000-8000-${String(i).padStart(12, "0")}`,
      user_id: "01900000-0000-7000-8000-000000000001",
      list_id: LIST_ID,
      title: `task ${i}`,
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
    })),
    taskCompletions: [],
    settings: { timezone: "UTC" },
    activity: [],
  };
}

/** Run `fn` with the backup cap env vars overridden, restoring prior values after. */
function withBackupCapEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T,
): T {
  const keys = ["BACKUP_MAX_MB", "BACKUP_MAX_NODES"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const key of keys) {
      const value = overrides[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return fn();
  } finally {
    for (const key of keys) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("backupRestorability (pure)", () => {
  it("counts nodes like parseJsonWithLimits (root included, keys excluded)", () => {
    // root object + array + 1 + 2 + nested object + "x" = 6
    expect(countBackupJsonNodes({ a: [1, 2, { b: "x" }] }, 500_000)).toBe(6);
    expect(countBackupJsonNodes("scalar", 500_000)).toBe(1);
  });

  it("passes under both caps and fails over the byte cap", () => {
    const ok = backupRestorability({ a: [1] }, 100, {
      maxBytes: 200,
      maxNodes: 10,
    });
    expect(ok).toEqual({
      restorable: true,
      bytes: 100,
      jsonNodes: 3,
      maxBytes: 200,
      maxNodes: 10,
      reasons: [],
    });

    const big = backupRestorability({ a: [1] }, 201, {
      maxBytes: 200,
      maxNodes: 10,
    });
    expect(big.restorable).toBe(false);
    expect(big.reasons.join(" ")).toContain("201 bytes");
    expect(big.reasons.join(" ")).toContain("200");
  });

  it("exits early over the node cap", () => {
    const many = Array.from({ length: 100 }, (_, i) => i);
    const result = backupRestorability(many, 10, {
      maxBytes: 1_000,
      maxNodes: 5,
    });
    expect(result.restorable).toBe(false);
    expect(result.jsonNodes).toBe(6);
    expect(result.reasons.join(" ")).toContain("JSON nodes");
  });
});

describe("backup cap resolvers (BACKUP_MAX_MB / BACKUP_MAX_NODES)", () => {
  it("defaults support a stock ~50k-task restore (128 MiB / 2.5M nodes)", () => {
    expect(BACKUP_MAX_MB_DEFAULT).toBe(128);
    expect(BACKUP_MAX_BYTES).toBe(128 * 1024 * 1024);
    expect(resolveBackupMaxBytes({} as NodeJS.ProcessEnv)).toBe(
      128 * 1024 * 1024,
    );
    expect(BACKUP_MAX_NODES_DEFAULT).toBe(2_500_000);
    expect(BACKUP_JSON_LIMITS.maxNodes).toBe(BACKUP_MAX_NODES_DEFAULT);
    expect(resolveBackupMaxNodes({} as NodeJS.ProcessEnv)).toBe(2_500_000);
  });

  it("honors valid BACKUP_MAX_NODES values", () => {
    expect(
      resolveBackupMaxNodes({
        BACKUP_MAX_NODES: "100000",
      } as NodeJS.ProcessEnv),
    ).toBe(100_000);
    expect(
      resolveBackupMaxNodes({
        BACKUP_MAX_NODES: " 2500000 ",
      } as NodeJS.ProcessEnv),
    ).toBe(2_500_000);
    expect(
      resolveBackupMaxNodes({
        BACKUP_MAX_NODES: String(BACKUP_MAX_NODES_MIN),
      } as NodeJS.ProcessEnv),
    ).toBe(BACKUP_MAX_NODES_MIN);
    expect(
      resolveBackupMaxNodes({
        BACKUP_MAX_NODES: String(BACKUP_MAX_NODES_MAX),
      } as NodeJS.ProcessEnv),
    ).toBe(BACKUP_MAX_NODES_MAX);
  });

  it("falls back to the default for invalid BACKUP_MAX_NODES (MB precedent)", () => {
    for (const raw of [
      "",
      "nope",
      "0",
      "-5",
      "1.5",
      String(BACKUP_MAX_NODES_MIN - 1),
      String(BACKUP_MAX_NODES_MAX + 1),
      "9007199254740993",
    ]) {
      expect(
        resolveBackupMaxNodes({ BACKUP_MAX_NODES: raw } as NodeJS.ProcessEnv),
        `raw=${JSON.stringify(raw)}`,
      ).toBe(BACKUP_MAX_NODES_DEFAULT);
    }
  });

  it("keeps BACKUP_MAX_MB bounds coherent with the raised default", () => {
    expect(
      resolveBackupMaxBytes({ BACKUP_MAX_MB: "2" } as NodeJS.ProcessEnv),
    ).toBe(2 * 1024 * 1024);
    expect(
      resolveBackupMaxBytes({
        BACKUP_MAX_MB: String(BACKUP_MAX_MB_CEILING),
      } as NodeJS.ProcessEnv),
    ).toBe(BACKUP_MAX_MB_CEILING * 1024 * 1024);
    expect(
      resolveBackupMaxBytes({
        BACKUP_MAX_MB: String(BACKUP_MAX_MB_CEILING + 1),
      } as NodeJS.ProcessEnv),
    ).toBe(BACKUP_MAX_BYTES);
  });
});

describe("BACKUP_MAX_NODES env override on verify paths", () => {
  it("rejects an over-node doc with a typed error under a custom cap, accepts when raised", () => {
    // 200 tasks * 17 nodes + envelope overhead ≈ 3.5k nodes, ~70 KB.
    const { bytes } = createBackupDocument(manyTasksData(200), {
      exportedAt: NOW,
    });

    withBackupCapEnv(
      { BACKUP_MAX_MB: "128", BACKUP_MAX_NODES: "1000" },
      () => {
        let caught: unknown;
        try {
          verifyUploadBackup(bytes);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(BackupVerificationError);
        expect((caught as Error).message).toMatch(/node limit \(1000\)/);

        const verified = verifyBackupBytes(bytes);
        expect(verified.ok).toBe(false);
        expect(verified.errors.join(" ")).toMatch(/node limit \(1000\)/);
      },
    );

    withBackupCapEnv(
      { BACKUP_MAX_MB: "128", BACKUP_MAX_NODES: "100000" },
      () => {
        expect(verifyUploadBackup(bytes).format).toBe("morrow.backup");
        expect(verifyBackupBytes(bytes).ok).toBe(true);
      },
    );

    // No env at all: the raised defaults accept the same document.
    withBackupCapEnv(
      { BACKUP_MAX_MB: undefined, BACKUP_MAX_NODES: undefined },
      () => {
        expect(verifyUploadBackup(bytes).format).toBe("morrow.backup");
      },
    );
  });

  it("lets an explicit maxNodes option win over the env cap", () => {
    const { bytes } = createBackupDocument(manyTasksData(200), {
      exportedAt: NOW,
    });
    const text = new TextDecoder().decode(bytes);
    withBackupCapEnv(
      { BACKUP_MAX_MB: "128", BACKUP_MAX_NODES: "1000" },
      () => {
        expect(() => parseJsonWithLimits(text)).toThrow(/node limit/);
        expect(() =>
          parseJsonWithLimits(text, { maxNodes: 100_000 }),
        ).not.toThrow();
        expect(verifyBackupBytes(bytes, { maxNodes: 100_000 }).ok).toBe(true);
      },
    );
  });

  it("judges a synthetic >500k-node doc restorable under the new defaults (old cap rejected it)", () => {
    // 30,000 tasks * 17 nodes ≈ 510k nodes — over the old fixed 500k cap,
    // well under the new 2.5M default; ~10 MB stays under the 128 MiB cap.
    const { document, bytes } = createBackupDocument(manyTasksData(30_000), {
      exportedAt: NOW,
    });
    const nodes = countBackupJsonNodes(document, BACKUP_MAX_NODES_MAX);
    expect(nodes).toBeGreaterThan(500_000);

    withBackupCapEnv(
      { BACKUP_MAX_MB: undefined, BACKUP_MAX_NODES: undefined },
      () => {
        const judged = backupRestorability(document, bytes.byteLength);
        expect(judged.maxNodes).toBe(2_500_000);
        expect(judged.maxBytes).toBe(128 * 1024 * 1024);
        expect(judged.jsonNodes).toBe(nodes);
        expect(judged.restorable).toBe(true);
        expect(judged.reasons).toEqual([]);
      },
    );

    const oldCap = backupRestorability(document, bytes.byteLength, {
      maxNodes: 500_000,
    });
    expect(oldCap.restorable).toBe(false);
    expect(oldCap.reasons.join(" ")).toContain("JSON nodes");
  });
});

describe("buildBackupBytes restorability", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("warns loudly and reports restorable=false over an injected byte cap", async () => {
    const { db, close } = memBackupDb();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      seedSecretsDb(db);
      const result = await buildBackupBytes(db, { restoreMaxBytes: 10 });
      expect(result.restorability.restorable).toBe(false);
      expect(result.restorability.maxBytes).toBe(10);
      expect(result.bytes.byteLength).toBeGreaterThan(10);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const message = String(errorSpy.mock.calls[0]?.[0]);
      expect(message).toContain("backup_not_restorable");
      expect(message).toContain(`bytes=${result.restorability.bytes}`);
      expect(message).toContain("restoreMaxBytes=10");
      expect(message).toContain("sha256=");
    } finally {
      close();
    }
  });

  it("warns loudly and reports restorable=false over an injected node cap", async () => {
    const { db, close } = memBackupDb();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      seedSecretsDb(db);
      const result = await buildBackupBytes(db, { restoreMaxNodes: 10 });
      expect(result.restorability.restorable).toBe(false);
      expect(result.restorability.maxNodes).toBe(10);
      expect(result.restorability.jsonNodes).toBeGreaterThan(10);
      expect(result.restorability.reasons.join(" ")).toContain("JSON nodes");
      const message = String(errorSpy.mock.calls[0]?.[0]);
      expect(message).toContain("backup_not_restorable");
      expect(message).toContain("restoreMaxNodes=10");
    } finally {
      close();
    }
  });

  it("is restorable (and silent) under the default caps", async () => {
    const { db, close } = memBackupDb();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      seedSecretsDb(db);
      const result = await buildBackupBytes(db);
      expect(result.restorability.restorable).toBe(true);
      expect(result.restorability.reasons).toEqual([]);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });
});

// --- HTTP header integration (BACKUP_MAX_MB=1 => 1 MiB restore cap) ---------

const PASSWORD = "backup-restorable-password-123";
const SETUP_TOKEN = "backup-restorable-setup-token";

let app: FastifyInstance;
let cookie = "";
let dir = "";

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-restorable-"));
  process.env["NODE_ENV"] = "development";
  process.env["APP_URL"] = "http://127.0.0.1:4599";
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["BACKUP_DIR"] = path.join(dir, "backups");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["SETUP_MODE"] = "token";
  process.env["MCP_ENABLED"] = "false";
  process.env["BACKUP_MAX_MB"] = "1";
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
  const { resetConfigCache } = await import("../src/config.js");
  resetConfigCache();
  const { buildApp } = await import("../src/index.js");
  app = await buildApp();
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  const setCookie = setup.headers["set-cookie"];
  const first = Array.isArray(setCookie) ? setCookie[0] : String(setCookie);
  cookie = String(first).split(";")[0]!;
  const stepUp = await app.inject({
    method: "POST",
    url: "/api/auth/password",
    headers: { cookie },
    payload: { password: PASSWORD },
  });
  expect(stepUp.statusCode).toBe(200);
});

afterAll(async () => {
  await app.close();
  const { closeDb } = await import("@morrow/db");
  closeDb();
  delete process.env["BACKUP_MAX_MB"];
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("GET /api/backup/export restorability header", () => {
  it("omits the header for a restorable export", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/backup/export",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["x-morrow-backup-restorable"]).toBeUndefined();

    // D4: POST /api/backup/run surfaces restorability; downloading a
    // restorable run omits the header.
    const run = await app.inject({
      method: "POST",
      url: "/api/backup/run",
      headers: { cookie },
    });
    expect(run.statusCode).toBe(200);
    const runBody = run.json() as {
      run: { id: string };
      restorability: { restorable: boolean };
    };
    expect(runBody.restorability.restorable).toBe(true);
    const download = await app.inject({
      method: "GET",
      url: `/api/backup/download/${runBody.run.id}`,
      headers: { cookie },
    });
    expect(download.statusCode).toBe(200);
    expect(download.headers["x-morrow-backup-restorable"]).toBeUndefined();
  });

  it("sets x-morrow-backup-restorable: false once the export exceeds the cap", async () => {
    const owner = getDb()
      .prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1")
      .get() as { id: string };
    const notes = "x".repeat(4_000);
    const insert = getDb().prepare(
      `INSERT INTO tasks
         (id, user_id, title, notes, status, priority, all_day, timezone,
          recurrence_mode, clamp_policy, missed_count, occurrence_seq,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, 'open', 1, 1, 'UTC', 'schedule', 'skip', 0, 0, ?, ?)`,
    );
    const seed = getDb().transaction(() => {
      for (let i = 0; i < 400; i += 1) {
        insert.run(
          `restorable-cap-${i}`,
          owner.id,
          `big task ${i}`,
          notes,
          "2026-11-02T12:00:00.000Z",
          "2026-11-02T12:00:00.000Z",
        );
      }
    });
    seed();

    // The export route logs through req.log, a pino child of app.log.
    // Pino children do not delegate to an app.log.error assignment, so
    // capture the per-request logger by wrapping app.log.child (which
    // Fastify calls to create req.log) and recording its error calls.
    const errorCalls: unknown[][] = [];
    const realChild = app.log.child.bind(app.log);
    const childSpy = vi
      .spyOn(app.log, "child")
      .mockImplementation(((
        ...args: unknown[]
      ) => {
        const child = (
          realChild as (...a: unknown[]) => {
            error: (...a: unknown[]) => unknown;
          }
        )(...args);
        const realError = child.error.bind(child);
        child.error = (...errArgs: unknown[]) => {
          errorCalls.push(errArgs);
          return realError(...errArgs);
        };
        return child;
      }) as typeof app.log.child);
    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/backup/export",
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload.byteLength).toBeGreaterThan(1024 * 1024);
      expect(response.headers["x-morrow-backup-restorable"]).toBe("false");
      expect(
        errorCalls.some((args) =>
          String(args[1] ?? "").includes("backup_not_restorable"),
        ),
      ).toBe(true);

      // D4: the persisted run reports restorability=false and its download
      // carries the header (only-when-false mirror of the export route).
      const run = await app.inject({
        method: "POST",
        url: "/api/backup/run",
        headers: { cookie },
      });
      expect(run.statusCode).toBe(200);
      const runBody = run.json() as {
        run: { id: string };
        restorability: { restorable: boolean; bytes: number };
      };
      expect(runBody.restorability.restorable).toBe(false);
      expect(runBody.restorability.bytes).toBeGreaterThan(1024 * 1024);
      const download = await app.inject({
        method: "GET",
        url: `/api/backup/download/${runBody.run.id}`,
        headers: { cookie },
      });
      expect(download.statusCode).toBe(200);
      expect(download.headers["x-morrow-backup-restorable"]).toBe("false");
    } finally {
      childSpy.mockRestore();
    }
  });

  it("sets x-morrow-backup-restorable: unknown for a stored age file with no identity configured", async () => {
    const savedRecipient = process.env["BACKUP_AGE_RECIPIENT"];
    const savedIdentity = process.env["BACKUP_AGE_IDENTITY"];
    try {
      // Persist an age-encrypted run, then download it with no identity
      // configured (env unset and no SECRETS_DIR/backup_age_identity file
      // in this fixture), so the stored bytes cannot be judged.
      const identity = await generateX25519Identity();
      process.env["BACKUP_AGE_RECIPIENT"] = await identityToRecipient(identity);
      delete process.env["BACKUP_AGE_IDENTITY"];
      const run = await app.inject({
        method: "POST",
        url: "/api/backup/run",
        headers: { cookie },
      });
      expect(run.statusCode).toBe(200);
      const runBody = run.json() as { run: { id: string; name: string } };
      expect(runBody.run.name.endsWith(".json.age")).toBe(true);

      const download = await app.inject({
        method: "GET",
        url: `/api/backup/download/${runBody.run.id}`,
        headers: { cookie },
      });
      expect(download.statusCode).toBe(200);
      expect(download.headers["x-morrow-backup-restorable"]).toBe("unknown");
    } finally {
      if (savedRecipient === undefined) delete process.env["BACKUP_AGE_RECIPIENT"];
      else process.env["BACKUP_AGE_RECIPIENT"] = savedRecipient;
      if (savedIdentity === undefined) delete process.env["BACKUP_AGE_IDENTITY"];
      else process.env["BACKUP_AGE_IDENTITY"] = savedIdentity;
    }
  });
});
