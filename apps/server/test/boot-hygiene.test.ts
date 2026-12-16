/**
 * Boot/restore hygiene: a successful push subscription clears the restore
 * push_resubscribe_required advisory, and the boot HMAC warning helper
 * reports SHA-256-only backups when no key is configured. A valid
 * subscription on an unconfigured server is a 503 (R12 parity) and must
 * not clear the advisory.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { resetConfigCache } from "../src/config.js";
import {
  backupHmacBootWarning,
  buildApp,
  sweepRestoreTempsAtBoot,
} from "../src/index.js";
import { resetPushConfigCache } from "../src/push.js";

const PASSWORD = "supersecretpw01";
const SETUP_TOKEN = "test-token-123";
const TOUCHED = [
  "DATABASE_PATH",
  "SECRETS_DIR",
  "BACKUP_DIR",
  "APP_URL",
  "SETUP_TOKEN",
  "SETUP_MODE",
  "BACKUP_HMAC_KEY",
  "NODE_ENV",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
] as const;

let dir = "";
let app: Awaited<ReturnType<typeof buildApp>>;
const saved = new Map<string, string | undefined>();

beforeAll(async () => {
  for (const key of TOUCHED) saved.set(key, process.env[key]);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-boot-hygiene-"));
  process.env["NODE_ENV"] = "development";
  process.env["APP_URL"] = "http://127.0.0.1:4577";
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["BACKUP_DIR"] = path.join(dir, "backups");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["SETUP_MODE"] = "open";
  delete process.env["BACKUP_HMAC_KEY"];
  // Deterministic unconfigured start, regardless of the ambient shell env
  // (the tmp SECRETS_DIR has no vapid_* files, so env is the only source).
  delete process.env["VAPID_PUBLIC_KEY"];
  delete process.env["VAPID_PRIVATE_KEY"];
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
  closeDb();
  resetConfigCache();
  resetPushConfigCache();
  app = await buildApp();
});

afterAll(async () => {
  try {
    await app?.close();
  } catch {
    // ignore teardown errors
  }
  closeDb();
  resetConfigCache();
  resetPushConfigCache();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetPushConfigCache();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function flagValue(key: string): string | undefined {
  const row = getDb()
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value;
}

describe("push_resubscribe_required clearing", () => {
  it("clears only on a successful subscription", async () => {
    const setup = await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
    });
    expect(setup.statusCode).toBe(201);
    const setCookie = setup.headers["set-cookie"];
    const first = Array.isArray(setCookie) ? setCookie[0] : String(setCookie);
    const cookie = String(first).split(";")[0]!;

    getDb()
      .prepare(
        "INSERT OR REPLACE INTO settings (key, value, rev, updated_at) VALUES ('push_resubscribe_required', 'true', 1, ?)",
      )
      .run(new Date().toISOString());
    expect(flagValue("push_resubscribe_required")).toBe("true");

    const failed = await app.inject({
      method: "POST",
      url: "/api/push/subscriptions",
      headers: {
        cookie,
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
      },
      payload: {
        endpoint: "https://example.com/push",
        keys: { p256dh: "test-key", auth: "test-auth" },
      },
    });
    expect(failed.statusCode).toBe(400);
    expect(flagValue("push_resubscribe_required")).toBe("true");

    const validSubscription = {
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/boot-hygiene-test",
        keys: { p256dh: "test-key", auth: "test-auth" },
      },
    };
    const subscribeHeaders = {
      cookie,
      "content-type": "application/json",
      "sec-fetch-site": "same-origin",
    };

    // Unconfigured server (R12 parity, as in conformance-r12): a *valid*
    // subscription is a 503 push_not_configured, stores no row, and must
    // not clear the advisory — only a successful subscription does.
    delete process.env["VAPID_PUBLIC_KEY"];
    delete process.env["VAPID_PRIVATE_KEY"];
    resetPushConfigCache();
    const unconfigured = await app.inject({
      method: "POST",
      url: "/api/push/subscriptions",
      headers: subscribeHeaders,
      payload: validSubscription,
    });
    expect(unconfigured.statusCode).toBe(503);
    expect((unconfigured.json() as { code?: string }).code).toBe(
      "push_not_configured",
    );
    expect(flagValue("push_resubscribe_required")).toBe("true");

    // Seed push as configured the way conformance-r12's configured case
    // does: any non-empty VAPID env pair plus resetPushConfigCache() (the
    // subscribe route only checks that push is enabled, not key format).
    process.env["VAPID_PUBLIC_KEY"] = "test-public-key-boot-hygiene";
    process.env["VAPID_PRIVATE_KEY"] = "test-private-key-boot-hygiene";
    resetPushConfigCache();
    try {
      const ok = await app.inject({
        method: "POST",
        url: "/api/push/subscriptions",
        headers: subscribeHeaders,
        payload: validSubscription,
      });
      expect(ok.statusCode).toBe(200);
      expect(flagValue("push_resubscribe_required")).toBeUndefined();
    } finally {
      delete process.env["VAPID_PUBLIC_KEY"];
      delete process.env["VAPID_PRIVATE_KEY"];
      resetPushConfigCache();
    }
  });
});

describe("backupHmacBootWarning", () => {
  it("warns when no HMAC key is configured and is silent when one is", () => {
    delete process.env["BACKUP_HMAC_KEY"];
    expect(backupHmacBootWarning()).toBe(
      "backup HMAC key not configured; backups integrity-checked by SHA-256 only",
    );
    process.env["BACKUP_HMAC_KEY"] = "test-hmac-key-outside-backup-dir";
    expect(backupHmacBootWarning()).toBeNull();
    delete process.env["BACKUP_HMAC_KEY"];
  });
});

describe("boot restore-temp sweep (sweepRestoreTempsAtBoot)", () => {
  it("removes only stale .restore-*.db copies; fresh copies and the live DB path survive", () => {
    const sweepDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "morrow-boot-restore-sweep-"),
    );
    try {
      const nowMs = Date.parse("2026-11-02T12:00:00.000Z");
      const plant = (name: string, mtimeIso: string): string => {
        const full = path.join(sweepDir, name);
        fs.writeFileSync(full, "x");
        const when = new Date(mtimeIso);
        fs.utimesSync(full, when, when);
        return full;
      };
      // 3h old: past the sweep's 1h age guard (as if stranded by a crash).
      const stale = plant(".restore-stale.db", "2026-11-02T09:00:00.000Z");
      const staleWal = `${stale}-wal`;
      fs.writeFileSync(staleWal, "x");
      // 1m old: inside the guard, kept (possible in-flight restore elsewhere).
      const fresh = plant(".restore-fresh.db", "2026-11-02T11:59:00.000Z");
      // Old and pattern-matching, but it IS the live DB path: never touched.
      const livePath = plant(".restore-livekeep.db", "2026-11-02T08:00:00.000Z");
      const other = plant("morrow.db", "2026-11-02T08:00:00.000Z");

      const infoMessages: string[] = [];
      const log = {
        info: (_obj: unknown, msg?: string) => {
          if (msg) infoMessages.push(msg);
        },
        warn: (_obj: unknown, _msg?: string) => undefined,
      } as unknown as Parameters<typeof sweepRestoreTempsAtBoot>[0]["log"];

      const removed = sweepRestoreTempsAtBoot({
        dir: sweepDir,
        liveDbPath: livePath,
        nowMs,
        log,
      });

      expect(removed).toEqual([stale]);
      expect(fs.existsSync(stale)).toBe(false);
      expect(fs.existsSync(staleWal)).toBe(false);
      expect(fs.existsSync(fresh)).toBe(true);
      expect(fs.existsSync(livePath)).toBe(true);
      expect(fs.existsSync(other)).toBe(true);
      expect(infoMessages).toEqual([
        "removed stale restore temp databases at boot",
      ]);
    } finally {
      fs.rmSync(sweepDir, { recursive: true, force: true });
    }
  });

  it("never throws and removes nothing when the data dir is missing", () => {
    const missingDir = path.join(
      os.tmpdir(),
      "morrow-boot-restore-sweep-missing-dir",
    );
    expect(
      sweepRestoreTempsAtBoot({
        dir: missingDir,
        liveDbPath: path.join(missingDir, "morrow.db"),
      }),
    ).toEqual([]);
  });
});
