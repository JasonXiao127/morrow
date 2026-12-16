/**
 * Real-transport regression tests for the web-push import.
 *
 * The old `import * as webpush from "web-push"` compiled fine (the types
 * declare named exports) but at runtime the ESM namespace of the CommonJS
 * `web-push` package has no `setVapidDetails`/`sendNotification` — both live
 * only on the default export — so every real send threw "not a function".
 * Existing tests all injected a fake `PushTransport`, which is why nothing
 * caught it.
 *
 * These tests do NOT fake the transport: `processDelivery` runs with its
 * default transport and the real `web-push` client (real VAPID signing,
 * real payload encryption against the subscription keys). The only stub is
 * `https.request`, the socket layer `web-push` itself delegates to, so no
 * network is touched.
 */
import { EventEmitter } from "node:events";
import https from "node:https";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import webpushDefault from "web-push";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import { newId } from "@morrow/shared";
import { claimDeliveries, type ClaimedDelivery } from "../src/scheduler.js";
import {
  PushNotConfiguredError,
  processDelivery,
  resetPushConfigCache,
  resolveWebPushClient,
  sendTestPush,
  type PushConfig,
} from "../src/push.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const SUB_ID = "01900000-0000-7000-8000-0000000000aa";
const FCM_ENDPOINT =
  "https://fcm.googleapis.com/fcm/send/morrow-real-transport-test";

const ENV_KEYS = [
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
  "APP_URL",
  "PUSH_ALLOW_ANY_PUBLIC_ENDPOINT",
  "PUSH_ENDPOINT_ALLOWLIST",
] as const;

let savedEnv: Record<string, string | undefined> = {};
let database: MorrowDatabase | null = null;
let originalHttpsRequest: typeof https.request | null = null;

interface CapturedHttpsRequest {
  options: https.RequestOptions;
  body: Buffer[];
}

let captured: CapturedHttpsRequest[] = [];
let stubStatusCode = 201;

/** Minimal fake ClientRequest for the one call `web-push` makes. */
class FakePushRequest extends EventEmitter {
  readonly chunks: Buffer[] = [];

  constructor(
    private readonly onResponse: (
      response: EventEmitter & { statusCode: number; headers: Record<string, string> },
    ) => void,
  ) {
    super();
  }

  write(chunk: string | Uint8Array): boolean {
    this.chunks.push(Buffer.from(chunk));
    return true;
  }

  end(): void {
    const response = new EventEmitter() as EventEmitter & {
      statusCode: number;
      headers: Record<string, string>;
    };
    response.statusCode = stubStatusCode;
    response.headers = {};
    this.onResponse(response);
    response.emit("data", Buffer.from(""));
    response.emit("end");
  }

  destroy(): this {
    return this;
  }

  setTimeout(): this {
    return this;
  }
}

function stubHttpsRequest(): void {
  captured = [];
  originalHttpsRequest = https.request;
  https.request = ((
    options: https.RequestOptions,
    callback?: (response: never) => void,
  ) => {
    const request = new FakePushRequest(
      callback as (response: never) => void,
    );
    captured.push({ options, body: request.chunks });
    return request;
  }) as typeof https.request;
}

function restoreHttpsRequest(): void {
  if (originalHttpsRequest) https.request = originalHttpsRequest;
  originalHttpsRequest = null;
}

function validPushConfig(): PushConfig {
  const keys = webpushDefault.generateVAPIDKeys();
  return {
    enabled: true,
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    subject: "mailto:test@example.com",
  };
}

function setupDatabase(subscriptionP256dh: string): {
  db: MorrowDatabase;
  claimed: ClaimedDelivery;
} {
  const db = openDatabase({ path: ":memory:" });
  database = db;
  const sqlite = db.sqlite;
  const now = "2026-01-01T00:00:00.000Z";
  sqlite
    .prepare(
      `INSERT INTO users (id, username, password_hash, timezone, created_at, updated_at)
       VALUES (?, 'owner', 'not-a-real-hash', 'UTC', ?, ?)`,
    )
    .run(USER_ID, now, now);

  const taskId = newId();
  sqlite
    .prepare(
      `INSERT INTO tasks
         (id, user_id, list_id, title, status, priority, all_day, timezone, due_at, due_date,
          remind_at, reminder_time_local, remind_offset_minutes, dtstart_local,
          next_occurrence_at, next_occurrence_local,
          rrule, recurrence_mode, clamp_policy, missed_count, occurrence_seq,
          created_at, updated_at)
       VALUES (?, ?, NULL, 'Real transport reminder', 'open', 1, 0, 'UTC', ?, NULL,
          NULL, NULL, NULL, NULL, ?, NULL, NULL, 'schedule', 'skip', 0, 0, ?, ?)`,
    )
    .run(
      taskId,
      USER_ID,
      "2026-11-02T11:59:00.000Z",
      "2026-11-02T11:59:00.000Z",
      now,
      now,
    );

  sqlite
    .prepare(
      `INSERT INTO push_subscriptions
         (id, user_id, endpoint, endpoint_hash, p256dh, auth, enabled,
          fail_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
    )
    .run(
      SUB_ID,
      USER_ID,
      FCM_ENDPOINT,
      `hash-${SUB_ID}`,
      subscriptionP256dh,
      Buffer.alloc(16, 7).toString("base64url"),
      now,
      now,
    );

  sqlite
    .prepare(
      `INSERT INTO deliveries
         (id, task_id, occurrence_key, kind, channel, subscription_id, status,
          attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, '2026-11-02T11:59:00.000Z', 'reminder', 'webpush', ?, 'pending', 0,
               NULL, ?, ?)`,
    )
    .run(newId(), taskId, SUB_ID, "2026-11-02T12:00:00.000Z", "2026-11-02T12:00:00.000Z");

  const claimed = claimDeliveries(sqlite, {
    now: new Date("2026-11-02T12:00:00.000Z"),
  });
  expect(claimed).toHaveLength(1);
  return { db, claimed: claimed[0]! };
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  resetPushConfigCache();
  stubStatusCode = 201;
  stubHttpsRequest();
});

afterEach(() => {
  restoreHttpsRequest();
  resetPushConfigCache();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  try {
    database?.close();
  } catch {
    // ignore
  }
  database = null;
});

describe("web-push default export shape (namespace import regression)", () => {
  it("resolves a client exposing setVapidDetails and sendNotification", () => {
    const client = resolveWebPushClient();
    expect(typeof client.setVapidDetails).toBe("function");
    expect(typeof client.sendNotification).toBe("function");
    // The CommonJS default export carries both functions.
    expect(typeof webpushDefault.setVapidDetails).toBe("function");
    expect(typeof webpushDefault.sendNotification).toBe("function");
  });
});

describe("default push transport (real web-push through processDelivery)", () => {
  it("sends through the real client with the caller-supplied VAPID config", async () => {
    // No VAPID env is set (see beforeEach): if the default transport ignored
    // the config captured by processDelivery and re-read the env, it would
    // fail as not configured instead of sending.
    const subscriber = webpushDefault.generateVAPIDKeys();
    const { db, claimed } = setupDatabase(subscriber.publicKey);
    const config = validPushConfig();

    const result = await processDelivery(db.sqlite, claimed, {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config,
      // No `transport`: the real default transport and real web-push client.
    });

    expect(result).toMatchObject({ id: claimed.id, status: "sent", statusCode: 201 });
    expect(captured).toHaveLength(1);
    const [{ options, body }] = captured;
    expect(options.hostname).toBe("fcm.googleapis.com");
    expect(options.method).toBe("POST");
    const headers = options.headers as Record<string, string>;
    // Real VAPID signing happened (setVapidDetails + per-request details).
    expect(headers["Authorization"]).toContain("vapid");
    expect(headers["Authorization"]).toContain(config.publicKey);
    expect(headers["Content-Encoding"]).toBe("aes128gcm");
    expect(String(headers["TTL"])).toBe("900");
    // Real payload encryption happened against the subscription keys.
    const encrypted = Buffer.concat(body);
    expect(encrypted.length).toBeGreaterThan(0);
    expect(encrypted.toString("utf8")).not.toContain("Real transport reminder");

    const row = db.sqlite
      .prepare("SELECT status FROM deliveries WHERE id = ?")
      .get(claimed.id) as { status: string };
    expect(row.status).toBe("sent");
  });

  it("honors a real 410 from the push service (dead-letter, disable subscription)", async () => {
    stubStatusCode = 410;
    const subscriber = webpushDefault.generateVAPIDKeys();
    const { db, claimed } = setupDatabase(subscriber.publicKey);

    const result = await processDelivery(db.sqlite, claimed, {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config: validPushConfig(),
    });

    expect(result.status).toBe("dead");
    expect(captured).toHaveLength(1);
    const subscription = db.sqlite
      .prepare("SELECT enabled FROM push_subscriptions WHERE id = ?")
      .get(SUB_ID) as { enabled: number };
    expect(subscription.enabled).toBe(0);
  });

  it("keeps push_not_configured behavior for a genuinely unconfigured config", async () => {
    const subscriber = webpushDefault.generateVAPIDKeys();
    const { db, claimed } = setupDatabase(subscriber.publicKey);
    const disabled: PushConfig = {
      enabled: false,
      publicKey: null,
      privateKey: null,
      subject: "mailto:test@example.com",
    };

    const result = await processDelivery(db.sqlite, claimed, {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config: disabled,
    });
    expect(result.status).toBe("retry");
    expect(result.error).toBe("vapid keys not configured");
    // No send was attempted: the failure is the config gate, not the client.
    expect(captured).toHaveLength(0);

    await expect(
      sendTestPush(db.sqlite, USER_ID, { config: disabled }),
    ).rejects.toMatchObject({
      name: "PushNotConfiguredError",
      code: "push_not_configured",
    });
    await expect(
      sendTestPush(db.sqlite, USER_ID, { config: disabled }),
    ).rejects.toBeInstanceOf(PushNotConfiguredError);
    expect(captured).toHaveLength(0);
  });
});
