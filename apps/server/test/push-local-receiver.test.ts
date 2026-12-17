/**
 * F6: repeatable real-transport Web Push integration coverage.
 *
 * Unlike push-real-transport.test.ts (which stubs https.request and only
 * checks that encrypted bytes exist), this suite runs the REAL default
 * `web-push` client and transport through `processDelivery` / `sendTestPush`
 * with generated VAPID + subscription keys, transmits actual HTTP bytes over
 * TLS to a live local receiver (`scripts/push-receiver.mjs`), and asserts:
 *   - the receiver verified the real VAPID Authorization JWT (aud/exp/sub and
 *     ES256 signature against the configured VAPID public key);
 *   - the receiver decrypted the RFC 8291 aes128gcm payload and its JSON
 *     fields match the scheduler/test-push payload;
 *   - TTL / Urgency / Topic / Content-Encoding headers are real;
 *   - DB delivery + subscription + activity effects are correct;
 *   - a real 410 response dead-letters the delivery and disables the
 *     subscription (with its activity row).
 *
 * Production `validatePushEndpoint` intentionally blocks loopback/private
 * endpoints, so only the socket layer (`https.request`, exactly as
 * push-real-transport.test.ts intercepts it) rewrites the connection target
 * to the local HTTPS receiver while preserving the original FCM hostname for
 * the Host header and VAPID audience. No production code or security check is
 * weakened. The test-only self-signed localhost cert is a committed fixture
 * (fixtures/push/local-receiver-tls.json) and is explicitly trusted as `ca`
 * with hostname verification enabled (`servername: "localhost"`); TLS
 * certificate verification is never disabled.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import webpushDefault from "web-push";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import { newId } from "@morrow/shared";
import { claimDeliveries, type ClaimedDelivery } from "../src/scheduler.js";
import {
  batchBucket,
  processDelivery,
  pushTopic,
  resetPushConfigCache,
  sendTestPush,
  type PushConfig,
} from "../src/push.js";
import {
  VAPID_CLOCK_SKEW_SECONDS,
  VAPID_MAX_EXPIRATION_SECONDS,
  createPushReceiver,
  decryptAes128GcmPayload,
  generateSubscriptionKeys,
  verifyVapidAuthorization,
} from "../../../scripts/push-receiver.mjs";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const SUB_ID = "01900000-0000-7000-8000-0000000000aa";
const FCM_ORIGIN = "https://fcm.googleapis.com";
const ENDPOINT_PATH = "/fcm/send/morrow-local-receiver-test";
const FCM_ENDPOINT = `${FCM_ORIGIN}${ENDPOINT_PATH}`;
const TEST_NOW = new Date("2026-11-02T12:00:01.000Z");
const TEST_NOW_ISO = "2026-11-02T12:00:01.000Z";

const ENV_KEYS = [
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
  "APP_URL",
  "PUSH_ALLOW_ANY_PUBLIC_ENDPOINT",
  "PUSH_ENDPOINT_ALLOWLIST",
] as const;

interface ReceiverNotification {
  id: number;
  receivedAt: string;
  subscriptionId: string;
  endpoint: string | null;
  path: string;
  tls: boolean;
  headers: Record<string, string>;
  encryptedBytes: number;
  ciphertextSha256: string;
  vapid: {
    verified: boolean;
    scheme: string;
    publicKey: string;
    claims: { aud: string; exp: number; sub: string };
  };
  plaintext: string;
  payload: Record<string, unknown>;
}

interface ReceiverAttempt {
  receivedAt: string;
  method: string;
  path: string;
  tls: boolean;
  statusCode: number;
  accepted: boolean;
  subscriptionId: string | null;
  bodyBytes: number;
  error: string | null;
}

interface ReceiverHandle {
  handler: (req: unknown, res: unknown) => Promise<void> | void;
  subscriptions: Array<{
    id: string;
    endpoint: string | null;
    path: string | null;
  }>;
  getNotifications(): ReceiverNotification[];
  getAttempts(): ReceiverAttempt[];
  clear(): void;
  setSubscriptionStatus(subscriptionId: string, statusCode: number): void;
  clearSubscriptionStatus(subscriptionId: string): void;
}

interface LocalReceiver {
  receiver: ReceiverHandle;
  port: number;
}

const TLS_FIXTURE = JSON.parse(
  fs.readFileSync(
    path.join(import.meta.dirname, "fixtures", "push", "local-receiver-tls.json"),
    "utf8",
  ),
) as { cert: string; key: string };

let savedEnv: Record<string, string | undefined> = {};
let database: MorrowDatabase | null = null;
let originalHttpsRequest: typeof https.request | null = null;
let localServers: https.Server[] = [];
let redirectedRequests: Array<{
  hostname: string;
  path: string;
  port: number;
}> = [];

function installLocalReceiverRedirect(port: number): void {
  originalHttpsRequest = https.request;
  redirectedRequests = [];
  https.request = ((
    options: https.RequestOptions,
    callback?: (response: unknown) => void,
  ) => {
    const originalHostname = String(options.hostname ?? options.host ?? "");
    const originalPort = options.port ? `:${String(options.port)}` : "";
    const requestPath = String(options.path ?? "/");
    redirectedRequests.push({
      hostname: originalHostname,
      path: requestPath,
      port,
    });
    const rewritten: https.RequestOptions = { ...options };
    delete (rewritten as { host?: string }).host;
    rewritten.hostname = "127.0.0.1";
    rewritten.port = port;
    rewritten.path = requestPath;
    rewritten.ca = TLS_FIXTURE.cert;
    rewritten.rejectUnauthorized = true;
    rewritten.servername = "localhost";
    const headers = {
      ...((options.headers ?? {}) as Record<string, unknown>),
    };
    if (headers.Host === undefined && headers.host === undefined) {
      headers.host = `${originalHostname}${originalPort}`;
    }
    rewritten.headers = headers as https.OutgoingHttpHeaders;
    return (originalHttpsRequest as typeof https.request).call(
      https,
      rewritten,
      callback as never,
    );
  }) as typeof https.request;
}

function restoreHttpsRequest(): void {
  if (originalHttpsRequest) https.request = originalHttpsRequest;
  originalHttpsRequest = null;
}

async function startLocalReceiver(options: {
  vapidPublicKey: string;
  subscriptions: Array<Record<string, unknown>>;
  audience?: string;
  nowSeconds?: number | (() => number);
}): Promise<LocalReceiver> {
  const receiver = createPushReceiver(options) as ReceiverHandle;
  const server = https.createServer(
    { cert: TLS_FIXTURE.cert, key: TLS_FIXTURE.key },
    receiver.handler as https.RequestListener,
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address !== "object") {
    throw new Error("local receiver did not report a TCP address");
  }
  localServers.push(server);
  return { receiver, port: address.port };
}

function openTestDb(): MorrowDatabase {
  const db = openDatabase({ path: ":memory:" });
  database = db;
  return db;
}

function seedAccount(
  db: MorrowDatabase,
  args: { endpoint: string; p256dh: string; auth: string },
): void {
  const sqlite = db.sqlite;
  const createdAt = "2026-01-01T00:00:00.000Z";
  sqlite
    .prepare(
      `INSERT INTO users (id, username, password_hash, timezone, created_at, updated_at)
       VALUES (?, 'owner', 'not-a-real-hash', 'UTC', ?, ?)`,
    )
    .run(USER_ID, createdAt, createdAt);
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
      args.endpoint,
      `hash-${SUB_ID}-${args.endpoint}`,
      args.p256dh,
      args.auth,
      createdAt,
      createdAt,
    );
}

function seedOpenTask(db: MorrowDatabase, title: string): string {
  const sqlite = db.sqlite;
  const now = "2026-01-01T00:00:00.000Z";
  const taskId = newId();
  sqlite
    .prepare(
      `INSERT INTO tasks
         (id, user_id, list_id, title, status, priority, all_day, timezone, due_at, due_date,
          remind_at, reminder_time_local, remind_offset_minutes, dtstart_local,
          next_occurrence_at, next_occurrence_local,
          rrule, recurrence_mode, clamp_policy, missed_count, occurrence_seq,
          created_at, updated_at)
       VALUES (?, ?, NULL, ?, 'open', 1, 0, 'UTC', ?, NULL,
          NULL, NULL, NULL, NULL, ?, NULL, NULL, 'schedule', 'skip', 0, 0, ?, ?)`,
    )
    .run(
      taskId,
      USER_ID,
      title,
      "2026-11-02T11:59:00.000Z",
      "2026-11-02T11:59:00.000Z",
      now,
      now,
    );
  return taskId;
}

function seedDeliveryAndClaim(
  db: MorrowDatabase,
  taskId: string,
): ClaimedDelivery {
  const sqlite = db.sqlite;
  sqlite
    .prepare(
      `INSERT INTO deliveries
         (id, task_id, occurrence_key, kind, channel, subscription_id, status,
          attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, '2026-11-02T11:59:00.000Z', 'reminder', 'webpush', ?, 'pending', 0,
               NULL, ?, ?)`,
    )
    .run(
      newId(),
      taskId,
      SUB_ID,
      "2026-11-02T12:00:00.000Z",
      "2026-11-02T12:00:00.000Z",
    );
  const claimed = claimDeliveries(sqlite, {
    now: new Date("2026-11-02T12:00:00.000Z"),
  });
  expect(claimed).toHaveLength(1);
  return claimed[0]!;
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

function subscriptionForReceiver(): {
  p256dh: string;
  auth: string;
  privateKey: string;
} {
  return generateSubscriptionKeys();
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  resetPushConfigCache();
  localServers = [];
  redirectedRequests = [];
});

afterEach(async () => {
  restoreHttpsRequest();
  resetPushConfigCache();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  const servers = localServers;
  localServers = [];
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        }),
    ),
  );
  try {
    database?.close();
  } catch {
    // ignore
  }
  database = null;
});

describe("local Web Push receiver integration (real default web-push transport)", () => {
  it("delivers an encrypted reminder over local TLS, verifies VAPID, and decrypts payload + headers", async () => {
    const config = validPushConfig();
    const subscription = subscriptionForReceiver();
    const local = await startLocalReceiver({
      vapidPublicKey: config.publicKey!,
      subscriptions: [
        {
          id: SUB_ID,
          endpoint: FCM_ENDPOINT,
          p256dh: subscription.p256dh,
          privateKey: subscription.privateKey,
          auth: subscription.auth,
        },
      ],
    });
    installLocalReceiverRedirect(local.port);

    const db = openTestDb();
    seedAccount(db, {
      endpoint: FCM_ENDPOINT,
      p256dh: subscription.p256dh,
      auth: subscription.auth,
    });
    const taskId = seedOpenTask(db, "Local receiver reminder");
    const claimed = seedDeliveryAndClaim(db, taskId);

    const result = await processDelivery(db.sqlite, claimed, {
      now: TEST_NOW,
      config,
      // No `transport`: the real default transport and real web-push client.
    });

    expect(result).toMatchObject({
      id: claimed.id,
      status: "sent",
      statusCode: 201,
    });

    // The production validation path saw the real FCM endpoint; only the
    // socket layer was pointed at the local TLS receiver.
    expect(redirectedRequests).toEqual([
      { hostname: "fcm.googleapis.com", path: ENDPOINT_PATH, port: local.port },
    ]);

    const notifications = local.receiver.getNotifications();
    expect(notifications).toHaveLength(1);
    const [notification] = notifications;
    expect(notification!.tls).toBe(true);
    expect(notification!.path).toBe(ENDPOINT_PATH);
    expect(notification!.subscriptionId).toBe(SUB_ID);
    expect(notification!.endpoint).toBe(FCM_ENDPOINT);
    expect(notification!.encryptedBytes).toBeGreaterThan(0);
    expect(notification!.ciphertextSha256).toMatch(/^[0-9a-f]{64}$/);

    // Real VAPID Authorization JWT verified by the receiver.
    expect(notification!.vapid).toMatchObject({
      verified: true,
      scheme: "vapid",
      publicKey: config.publicKey,
      claims: {
        aud: FCM_ORIGIN,
        sub: "mailto:test@example.com",
      },
    });
    expect(notification!.vapid.claims.exp).toBeGreaterThan(
      Math.floor(Date.now() / 1000),
    );

    const expectedTopic = pushTopic(
      "batch",
      SUB_ID,
      "reminder",
      batchBucket(TEST_NOW),
    );
    expect(notification!.headers).toMatchObject({
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: "900",
      urgency: "high",
      topic: expectedTopic,
      host: "fcm.googleapis.com",
    });
    expect(notification!.headers.authorization).toMatch(
      /^vapid t=[^,]+, k=/,
    );

    // Decrypted RFC 8291 payload JSON from the real sender bytes.
    expect(notification!.payload).toEqual({
      title: "Local receiver reminder",
      body: "Reminder due now",
      url: `/tasks/${encodeURIComponent(taskId)}`,
      taskId,
      taskRev: 1,
      deliveryId: claimed.id,
      tag: expectedTopic,
      badgeCount: 1,
      kind: "reminder",
    });
    expect(JSON.parse(notification!.plaintext)).toEqual(notification!.payload);

    // DB status + subscription success effects.
    const delivery = db.sqlite
      .prepare("SELECT * FROM deliveries WHERE id = ?")
      .get(claimed.id) as Record<string, unknown>;
    expect(delivery).toMatchObject({
      status: "sent",
      sent_at: TEST_NOW_ISO,
      lease_until: null,
      claim_token: null,
      last_status: "sent",
      last_error: null,
      attempts: 1,
    });
    const subscriptionRow = db.sqlite
      .prepare("SELECT * FROM push_subscriptions WHERE id = ?")
      .get(SUB_ID) as Record<string, unknown>;
    expect(subscriptionRow).toMatchObject({
      enabled: 1,
      fail_count: 0,
      last_success_at: TEST_NOW_ISO,
      rev: 2,
    });
    const pushActivity = db.sqlite
      .prepare("SELECT COUNT(*) AS n FROM activity WHERE action LIKE 'push.%'")
      .get() as { n: number };
    expect(pushActivity.n).toBe(0);
  });

  it("delivers a real sendTestPush payload with TTL 0, test fields, and verified VAPID", async () => {
    const config = validPushConfig();
    const subscription = subscriptionForReceiver();
    const local = await startLocalReceiver({
      vapidPublicKey: config.publicKey!,
      subscriptions: [
        {
          id: SUB_ID,
          endpoint: FCM_ENDPOINT,
          p256dh: subscription.p256dh,
          privateKey: subscription.privateKey,
          auth: subscription.auth,
        },
      ],
    });
    installLocalReceiverRedirect(local.port);

    const db = openTestDb();
    seedAccount(db, {
      endpoint: FCM_ENDPOINT,
      p256dh: subscription.p256dh,
      auth: subscription.auth,
    });
    seedOpenTask(db, "Open task for badge count");

    const result = await sendTestPush(db.sqlite, USER_ID, {
      now: TEST_NOW,
      config,
    });

    expect(result).toEqual({
      sent: 1,
      failed: 0,
      disabled: 0,
      errors: [],
    });
    expect(redirectedRequests).toEqual([
      { hostname: "fcm.googleapis.com", path: ENDPOINT_PATH, port: local.port },
    ]);
    const notifications = local.receiver.getNotifications();
    expect(notifications).toHaveLength(1);
    const [notification] = notifications;
    expect(notification!.tls).toBe(true);
    expect(notification!.vapid.verified).toBe(true);
    expect(notification!.vapid.publicKey).toBe(config.publicKey);
    expect(notification!.vapid.claims).toMatchObject({
      aud: FCM_ORIGIN,
      sub: "mailto:test@example.com",
    });

    const payload = notification!.payload as {
      title: string;
      body: string;
      url: string;
      taskId: string | null;
      deliveryId: string;
      tag: string;
      badgeCount: number;
      kind: string;
    };
    expect(payload).toMatchObject({
      title: "Morrow test",
      body: "Push is working on this device.",
      url: "/today",
      taskId: null,
      badgeCount: 1,
      kind: "test",
    });
    expect(payload.deliveryId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(payload.tag).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(notification!.headers).toMatchObject({
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: "0",
      urgency: "high",
      topic: payload.tag,
    });

    const subscriptionRow = db.sqlite
      .prepare("SELECT * FROM push_subscriptions WHERE id = ?")
      .get(SUB_ID) as Record<string, unknown>;
    expect(subscriptionRow).toMatchObject({
      enabled: 1,
      fail_count: 0,
      last_success_at: TEST_NOW_ISO,
      rev: 2,
    });
  });

  it("handles a real 410 from the local receiver: dead-letters the delivery, disables the subscription, and records activity", async () => {
    const config = validPushConfig();
    const subscription = subscriptionForReceiver();
    const local = await startLocalReceiver({
      vapidPublicKey: config.publicKey!,
      subscriptions: [
        {
          id: SUB_ID,
          endpoint: FCM_ENDPOINT,
          p256dh: subscription.p256dh,
          privateKey: subscription.privateKey,
          auth: subscription.auth,
        },
      ],
    });
    local.receiver.setSubscriptionStatus(SUB_ID, 410);
    installLocalReceiverRedirect(local.port);

    const db = openTestDb();
    seedAccount(db, {
      endpoint: FCM_ENDPOINT,
      p256dh: subscription.p256dh,
      auth: subscription.auth,
    });
    const taskId = seedOpenTask(db, "Gone endpoint reminder");
    const claimed = seedDeliveryAndClaim(db, taskId);

    const result = await processDelivery(db.sqlite, claimed, {
      now: TEST_NOW,
      config,
    });

    expect(result).toMatchObject({
      id: claimed.id,
      status: "dead",
      statusCode: 410,
      error: "subscription gone (410)",
    });
    expect(redirectedRequests).toEqual([
      { hostname: "fcm.googleapis.com", path: ENDPOINT_PATH, port: local.port },
    ]);
    expect(local.receiver.getNotifications()).toEqual([]);
    expect(local.receiver.getAttempts()).toHaveLength(1);
    expect(local.receiver.getAttempts()[0]).toMatchObject({
      method: "POST",
      path: ENDPOINT_PATH,
      tls: true,
      statusCode: 410,
      accepted: false,
      subscriptionId: SUB_ID,
    });

    const delivery = db.sqlite
      .prepare("SELECT * FROM deliveries WHERE id = ?")
      .get(claimed.id) as Record<string, unknown>;
    expect(delivery).toMatchObject({
      status: "dead",
      last_status: "410",
      last_error: "subscription gone (410)",
      next_attempt_at: null,
      lease_until: null,
      claim_token: null,
    });

    const subscriptionRow = db.sqlite
      .prepare("SELECT * FROM push_subscriptions WHERE id = ?")
      .get(SUB_ID) as Record<string, unknown>;
    expect(subscriptionRow).toMatchObject({
      enabled: 0,
      fail_count: 1,
      rev: 2,
    });

    const activities = db.sqlite
      .prepare(
        `SELECT action, actor, entity_type, entity_id, after_json, summary
         FROM activity WHERE action LIKE 'push.%' ORDER BY seq`,
      )
      .all() as Array<Record<string, unknown>>;
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({
      action: "push.subscription_disabled",
      actor: "scheduler",
      entity_type: "push_subscription",
      entity_id: SUB_ID,
      summary: "Push subscription disabled: Push endpoint returned 410.",
    });
    expect(JSON.parse(String(activities[0]!.after_json))).toEqual({
      reason: "Push endpoint returned 410.",
      enabled: false,
    });
  });
});

// ---------------------------------------------------------------------------
// Direct receiver-helper negative tests (acceptance-all regressions fail loudly)
// ---------------------------------------------------------------------------

const DIRECT_NOW = 1_700_000_000;

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function signVapidJwt(
  privateKeyBase64Url: string,
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
): string {
  const privateKey = Buffer.from(privateKeyBase64Url, "base64url");
  const curve = crypto.createECDH("prime256v1");
  curve.setPrivateKey(privateKey);
  const publicKey = curve.getPublicKey();
  const key = crypto.createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: publicKey.subarray(1, 33).toString("base64url"),
      y: publicKey.subarray(33, 65).toString("base64url"),
      d: privateKey.toString("base64url"),
    },
    format: "jwk",
  });
  const headerB64 = base64UrlJson(header);
  const payloadB64 = base64UrlJson(claims);
  const signature = crypto.sign(
    "sha256",
    Buffer.from(`${headerB64}.${payloadB64}`, "ascii"),
    { key, dsaEncoding: "ieee-p1363" },
  );
  return `${headerB64}.${payloadB64}.${signature.toString("base64url")}`;
}

function expectReceiverError(
  fn: () => unknown,
  expected: { statusCode: number; code: string },
): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject(expected);
}

function hmacSha256Test(key: Buffer, data: Buffer): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function hkdfExtractTest(salt: Buffer, ikm: Buffer): Buffer {
  return hmacSha256Test(salt, ikm);
}

function hkdfExpandTest(prk: Buffer, info: Buffer, length: number): Buffer {
  let output = Buffer.alloc(0);
  let previous = Buffer.alloc(0);
  let counter = 1;
  while (output.length < length) {
    previous = hmacSha256Test(
      prk,
      Buffer.concat([previous, info, Buffer.from([counter])]),
    );
    output = Buffer.concat([output, previous]);
    counter += 1;
  }
  return output.subarray(0, length);
}

/**
 * Independently encrypt one RFC 8291 aes128gcm record so negative tests can
 * construct malformed padding that `web-push`/`http_ece` will not emit.
 */
function encryptTestAes128GcmPayload(
  payloadText: string,
  subscription: { p256dh: string; auth: string },
  finalDelimiter: number | null,
): Buffer {
  const receiverPublic = Buffer.from(subscription.p256dh, "base64url");
  const authSecret = Buffer.from(subscription.auth, "base64url");
  const sender = crypto.createECDH("prime256v1");
  sender.generateKeys();
  const senderPublic = sender.getPublicKey();
  const sharedSecret = sender.computeSecret(receiverPublic);
  const inputKeyMaterial = hkdfExpandTest(
    hkdfExtractTest(authSecret, sharedSecret),
    Buffer.concat([
      Buffer.from("WebPush: info\0", "ascii"),
      receiverPublic,
      senderPublic,
    ]),
    32,
  );
  const salt = crypto.randomBytes(16);
  const contentPrk = hkdfExtractTest(salt, inputKeyMaterial);
  const contentEncryptionKey = hkdfExpandTest(
    contentPrk,
    Buffer.from("Content-Encoding: aes128gcm\0", "ascii"),
    16,
  );
  const nonce = hkdfExpandTest(
    contentPrk,
    Buffer.from("Content-Encoding: nonce\0", "ascii"),
    12,
  );
  const header = Buffer.alloc(21 + senderPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = senderPublic.length;
  senderPublic.copy(header, 21);
  const plaintext = Buffer.concat([
    Buffer.from(payloadText, "utf8"),
    finalDelimiter === null ? Buffer.alloc(0) : Buffer.from([finalDelimiter]),
  ]);
  const cipher = crypto.createCipheriv("aes-128-gcm", contentEncryptionKey, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return Buffer.concat([header, ciphertext]);
}

function realEncryptedBody(
  config: PushConfig,
  subscription: { p256dh: string; auth: string },
): Buffer {
  const details = webpushDefault.generateRequestDetails(
    {
      endpoint: FCM_ENDPOINT,
      keys: { p256dh: subscription.p256dh, auth: subscription.auth },
    },
    JSON.stringify({ title: "Direct helper payload" }),
    {
      TTL: 900,
      vapidDetails: {
        subject: config.subject,
        publicKey: config.publicKey!,
        privateKey: config.privateKey!,
      },
    },
  );
  return details.body as Buffer;
}

async function invokeReceiverHandler(
  receiver: ReceiverHandle,
  request: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: Buffer;
  },
): Promise<{ statusCode: number; body: unknown }> {
  let statusCode = 0;
  let responseText = "";
  const req = {
    method: request.method,
    url: request.url,
    headers: Object.fromEntries(
      Object.entries(request.headers).map(([key, value]) => [
        key.toLowerCase(),
        value,
      ]),
    ),
    socket: { encrypted: true },
    async *[Symbol.asyncIterator]() {
      if (request.body) yield request.body;
    },
  };
  const res = {
    writableEnded: false,
    writeHead(code: number) {
      statusCode = code;
    },
    end(chunk?: string | Buffer) {
      if (chunk) responseText += chunk.toString();
      res.writableEnded = true;
    },
  };
  await receiver.handler(req, res);
  return {
    statusCode,
    body: responseText ? JSON.parse(responseText) : null,
  };
}

describe("receiver helper validation (negative regressions)", () => {
  const config = validPushConfig();
  const vapidPublicKey = config.publicKey!;
  const vapidPrivateKey = config.privateKey!;
  const baseClaims = {
    aud: FCM_ORIGIN,
    exp: DIRECT_NOW + 3600,
    sub: "mailto:test@example.com",
  };

  function token(
    claims: Record<string, unknown> = baseClaims,
    header: Record<string, unknown> = { typ: "JWT", alg: "ES256" },
  ): string {
    return signVapidJwt(vapidPrivateKey, header, claims);
  }

  function verify(
    authorization: string,
    overrides: Record<string, unknown> = {},
  ): unknown {
    return verifyVapidAuthorization({
      authorization,
      vapidPublicKey,
      expectedAudience: FCM_ORIGIN,
      nowSeconds: DIRECT_NOW,
      ...overrides,
    });
  }

  it("accepts a valid VAPID token and legacy WebPush with Crypto-Key", () => {
    const jwt = token();
    expect(verify(`vapid t=${jwt}, k=${vapidPublicKey}`)).toMatchObject({
      scheme: "vapid",
      publicKey: vapidPublicKey,
      claims: baseClaims,
    });
    expect(
      verify(`WebPush ${jwt}`, {
        cryptoKey: `p256ecdsa=${vapidPublicKey}`,
      }),
    ).toMatchObject({ scheme: "WebPush", publicKey: vapidPublicKey });
  });

  it("rejects tampered signatures, wrong/missing k, and legacy WebPush without Crypto-Key", () => {
    const jwt = token();
    const [header, payload, signature] = jwt.split(".");
    const tamperedSignature =
      (signature![0] === "A" ? "B" : "A") + signature!.slice(1);
    expectReceiverError(
      () =>
        verify(
          `vapid t=${header}.${payload}.${tamperedSignature}, k=${vapidPublicKey}`,
        ),
      { statusCode: 401, code: "invalid_vapid_signature" },
    );
    const otherKey = validPushConfig().publicKey!;
    expectReceiverError(
      () => verify(`vapid t=${jwt}, k=${otherKey}`),
      { statusCode: 401, code: "vapid_key_mismatch" },
    );
    expectReceiverError(() => verify(`vapid t=${jwt}`), {
      statusCode: 401,
      code: "invalid_authorization",
    });
    expectReceiverError(() => verify(`WebPush ${jwt}`), {
      statusCode: 401,
      code: "missing_vapid_key",
    });
    expectReceiverError(
      () => verify(`WebPush ${jwt}`, { cryptoKey: `p256ecdsa=${otherKey}` }),
      { statusCode: 401, code: "vapid_key_mismatch" },
    );
  });

  it("rejects alg:none and non-ES256 JWT headers", () => {
    const payload = base64UrlJson(baseClaims);
    const fakeSignature = Buffer.alloc(64, 1).toString("base64url");
    for (const alg of ["none", "HS256", "RS256"]) {
      const jwt = `${base64UrlJson({ typ: "JWT", alg })}.${payload}.${fakeSignature}`;
      expectReceiverError(
        () => verify(`vapid t=${jwt}, k=${vapidPublicKey}`),
        { statusCode: 401, code: "invalid_jwt_alg" },
      );
    }
  });

  it("rejects wrong audience, bad exp values, and iat/nbf beyond skew", () => {
    expectReceiverError(
      () =>
        verify(
          `vapid t=${token({ ...baseClaims, aud: "https://evil.example" })}, k=${vapidPublicKey}`,
        ),
      { statusCode: 401, code: "audience_mismatch" },
    );
    expectReceiverError(
      () =>
        verify(
          `vapid t=${token({ ...baseClaims, aud: "http://fcm.googleapis.com" })}, k=${vapidPublicKey}`,
        ),
      { statusCode: 401, code: "invalid_audience" },
    );
    expectReceiverError(
      () =>
        verify(
          `vapid t=${token({ ...baseClaims, exp: DIRECT_NOW - 1 })}, k=${vapidPublicKey}`,
        ),
      { statusCode: 401, code: "expired_jwt" },
    );
    expectReceiverError(
      () =>
        verify(
          `vapid t=${token({ ...baseClaims, exp: String(baseClaims.exp) })}, k=${vapidPublicKey}`,
        ),
      { statusCode: 401, code: "invalid_expiration" },
    );
    expectReceiverError(
      () =>
        verify(
          `vapid t=${token({ ...baseClaims, exp: 0 })}, k=${vapidPublicKey}`,
        ),
      { statusCode: 401, code: "invalid_expiration" },
    );
    expectReceiverError(
      () =>
        verify(
          `vapid t=${token({ ...baseClaims, exp: DIRECT_NOW + VAPID_MAX_EXPIRATION_SECONDS + 1 })}, k=${vapidPublicKey}`,
        ),
      { statusCode: 401, code: "expiration_too_far" },
    );
    expectReceiverError(
      () =>
        verify(
          `vapid t=${token({ ...baseClaims, iat: DIRECT_NOW + VAPID_CLOCK_SKEW_SECONDS + 1 })}, k=${vapidPublicKey}`,
        ),
      { statusCode: 401, code: "issued_in_future" },
    );
    expectReceiverError(
      () =>
        verify(
          `vapid t=${token({ ...baseClaims, nbf: DIRECT_NOW + VAPID_CLOCK_SKEW_SECONDS + 1 })}, k=${vapidPublicKey}`,
        ),
      { statusCode: 401, code: "not_yet_valid" },
    );
    // Within the documented 60s skew remains accepted.
    expect(
      verify(
        `vapid t=${token({
          ...baseClaims,
          iat: DIRECT_NOW + VAPID_CLOCK_SKEW_SECONDS,
          nbf: DIRECT_NOW + VAPID_CLOCK_SKEW_SECONDS,
        })}, k=${vapidPublicKey}`,
      ),
    ).toMatchObject({ claims: baseClaims });
  });

  it("rejects missing or invalid sub values", () => {
    const missingSub = { aud: FCM_ORIGIN, exp: DIRECT_NOW + 3600 };
    expectReceiverError(
      () =>
        verify(
          `vapid t=${token(missingSub)}, k=${vapidPublicKey}`,
        ),
      { statusCode: 401, code: "invalid_subject" },
    );
    expectReceiverError(
      () =>
        verify(
          `vapid t=${token({ ...baseClaims, sub: "ftp://example.com" })}, k=${vapidPublicKey}`,
        ),
      { statusCode: 401, code: "invalid_subject" },
    );
    expectReceiverError(
      () =>
        verify(
          `vapid t=${token({ ...baseClaims, sub: "not a url" })}, k=${vapidPublicKey}`,
        ),
      { statusCode: 401, code: "invalid_subject" },
    );
  });

  it("rejects tampered ciphertext/tag, truncated header, and missing/wrong padding delimiter", () => {
    const subscription = subscriptionForReceiver();
    const body = realEncryptedBody(config, subscription);
    expect(
      JSON.parse(decryptAes128GcmPayload(body, subscription).toString("utf8")),
    ).toEqual({ title: "Direct helper payload" });

    const headerLength = 21 + (body[20] ?? 0);
    const tamperedCiphertext = Buffer.from(body);
    tamperedCiphertext[headerLength] =
      tamperedCiphertext[headerLength]! ^ 0xff;
    expectReceiverError(
      () => decryptAes128GcmPayload(tamperedCiphertext, subscription),
      { statusCode: 400, code: "decrypt_failed" },
    );

    const tamperedTag = Buffer.from(body);
    tamperedTag[tamperedTag.length - 1] =
      tamperedTag[tamperedTag.length - 1]! ^ 0xff;
    expectReceiverError(
      () => decryptAes128GcmPayload(tamperedTag, subscription),
      { statusCode: 400, code: "decrypt_failed" },
    );

    expectReceiverError(
      () => decryptAes128GcmPayload(body.subarray(0, 20), subscription),
      { statusCode: 400, code: "truncated_payload" },
    );

    const missingDelimiter = encryptTestAes128GcmPayload(
      JSON.stringify({ title: "No delimiter" }),
      subscription,
      null,
    );
    expectReceiverError(
      () => decryptAes128GcmPayload(missingDelimiter, subscription),
      { statusCode: 400, code: "invalid_padding" },
    );

    const wrongLastDelimiter = encryptTestAes128GcmPayload(
      JSON.stringify({ title: "Wrong final delimiter" }),
      subscription,
      1,
    );
    expectReceiverError(
      () => decryptAes128GcmPayload(wrongLastDelimiter, subscription),
      { statusCode: 400, code: "invalid_padding" },
    );
  });

  it("rejects http subscription endpoints at receiver construction", () => {
    const subscription = subscriptionForReceiver();
    expect(() =>
      createPushReceiver({
        vapidPublicKey,
        subscriptions: [
          {
            id: SUB_ID,
            endpoint: "http://fcm.googleapis.com/fcm/send/local-http-test",
            p256dh: subscription.p256dh,
            privateKey: subscription.privateKey,
            auth: subscription.auth,
          },
        ],
      }),
    ).toThrow(/must be https:/i);
  });

  it("createPushReceiver honors numeric nowSeconds epoch values", async () => {
    const subscription = subscriptionForReceiver();
    const receiver = createPushReceiver({
      vapidPublicKey,
      subscriptions: [
        {
          id: SUB_ID,
          endpoint: FCM_ENDPOINT,
          p256dh: subscription.p256dh,
          privateKey: subscription.privateKey,
          auth: subscription.auth,
        },
      ],
      nowSeconds: DIRECT_NOW,
    }) as ReceiverHandle;
    const jwt = signVapidJwt(vapidPrivateKey, { typ: "JWT", alg: "ES256" }, {
      ...baseClaims,
      exp: DIRECT_NOW + 3600,
    });
    const encrypted = encryptTestAes128GcmPayload(
      JSON.stringify({ title: "Fixed clock" }),
      subscription,
      2,
    );
    const response = await invokeReceiverHandler(receiver, {
      method: "POST",
      url: ENDPOINT_PATH,
      headers: {
        authorization: `vapid t=${jwt}, k=${vapidPublicKey}`,
        "content-encoding": "aes128gcm",
        host: "fcm.googleapis.com",
      },
      body: encrypted,
    });
    expect(response.statusCode).toBe(201);
    expect(receiver.getNotifications()).toHaveLength(1);
    expect(receiver.getNotifications()[0]!.payload).toEqual({
      title: "Fixed clock",
    });
  });
});

// ---------------------------------------------------------------------------
// Standalone HTTP handler + CLI behavior
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const PUSH_RECEIVER_SCRIPT = path.join(REPO_ROOT, "scripts", "push-receiver.mjs");

async function requestLocalReceiver(
  port: number,
  request: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: Buffer | string;
  },
): Promise<{
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: Record<string, unknown> | null;
}> {
  const headers: Record<string, string> = { ...(request.headers ?? {}) };
  if (
    request.body !== undefined &&
    headers["content-length"] === undefined &&
    headers["Content-Length"] === undefined
  ) {
    headers["content-length"] = String(Buffer.byteLength(request.body));
  }
  return await new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "127.0.0.1",
        port,
        path: request.path ?? "/",
        method: request.method ?? "GET",
        headers,
        ca: TLS_FIXTURE.cert,
        servername: "localhost",
        rejectUnauthorized: true,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> | null = null;
          try {
            json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
          } catch {
            json = null;
          }
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json,
          });
        });
      },
    );
    req.setTimeout(5_000, () => {
      req.destroy(new Error("local receiver request timed out"));
    });
    req.on("error", reject);
    if (request.body !== undefined) req.write(request.body);
    req.end();
  });
}

function runPushReceiverCli(
  args: string[],
  options: { timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const env = { ...process.env };
  delete env.VAPID_PUBLIC_KEY;
  for (const key of Object.keys(env)) {
    if (key.startsWith("PUSH_RECEIVER_")) delete env[key];
  }
  Object.assign(env, options.env);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PUSH_RECEIVER_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`push-receiver CLI timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

describe("local receiver HTTP handler behavior (live HTTPS server)", () => {
  const config = validPushConfig();
  const vapidPublicKey = config.publicKey!;
  const vapidPrivateKey = config.privateKey!;
  const subscription = subscriptionForReceiver();
  const directClaims = {
    aud: FCM_ORIGIN,
    exp: DIRECT_NOW + 3600,
    sub: "mailto:test@example.com",
  };

  function validJwt(overrides: Record<string, unknown> = {}): string {
    return signVapidJwt(
      vapidPrivateKey,
      { typ: "JWT", alg: "ES256" },
      { ...directClaims, ...overrides },
    );
  }

  function validAuthorization(): string {
    return `vapid t=${validJwt()}, k=${vapidPublicKey}`;
  }

  function baseSubscriptions(): Array<Record<string, unknown>> {
    return [
      {
        id: SUB_ID,
        endpoint: FCM_ENDPOINT,
        p256dh: subscription.p256dh,
        privateKey: subscription.privateKey,
        auth: subscription.auth,
      },
    ];
  }

  async function startHandlerReceiver(
    subscriptions: Array<Record<string, unknown>> = baseSubscriptions(),
  ): Promise<LocalReceiver> {
    return startLocalReceiver({
      vapidPublicKey,
      subscriptions,
      nowSeconds: DIRECT_NOW,
    });
  }

  it("returns 401 for missing/malformed Authorization and missing/wrong VAPID key", async () => {
    const local = await startHandlerReceiver();
    const validBody = encryptTestAes128GcmPayload(
      JSON.stringify({ title: "Auth checks" }),
      subscription,
      2,
    );
    const baseHeaders = { "content-encoding": "aes128gcm" };

    let res = await requestLocalReceiver(local.port, {
      method: "POST",
      path: ENDPOINT_PATH,
      headers: baseHeaders,
      body: validBody,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json).toMatchObject({ code: "missing_authorization" });

    res = await requestLocalReceiver(local.port, {
      method: "POST",
      path: ENDPOINT_PATH,
      headers: { ...baseHeaders, authorization: "Bearer not-vapid" },
      body: validBody,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json).toMatchObject({ code: "invalid_authorization" });

    res = await requestLocalReceiver(local.port, {
      method: "POST",
      path: ENDPOINT_PATH,
      headers: { ...baseHeaders, authorization: "vapid malformed" },
      body: validBody,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json).toMatchObject({ code: "invalid_authorization" });

    res = await requestLocalReceiver(local.port, {
      method: "POST",
      path: ENDPOINT_PATH,
      headers: {
        ...baseHeaders,
        authorization: `vapid t=${validJwt()}`,
      },
      body: validBody,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json).toMatchObject({ code: "invalid_authorization" });

    const wrongKey = validPushConfig().publicKey!;
    res = await requestLocalReceiver(local.port, {
      method: "POST",
      path: ENDPOINT_PATH,
      headers: {
        ...baseHeaders,
        authorization: `vapid t=${validJwt()}, k=${wrongKey}`,
      },
      body: validBody,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json).toMatchObject({ code: "vapid_key_mismatch" });

    expect(local.receiver.getNotifications()).toEqual([]);
    expect(local.receiver.getAttempts()).toHaveLength(5);
    expect(
      local.receiver
        .getAttempts()
        .every((attempt) => attempt.statusCode === 401 && !attempt.accepted),
    ).toBe(true);
  });

  it("returns 404 for an unknown subscription path and 409 for an ambiguous one", async () => {
    const local = await startHandlerReceiver([
      {
        id: "ambiguous-a",
        endpoint: FCM_ENDPOINT,
        p256dh: subscription.p256dh,
        privateKey: subscription.privateKey,
        auth: subscription.auth,
      },
      {
        id: "ambiguous-b",
        endpoint: FCM_ENDPOINT,
        p256dh: subscription.p256dh,
        privateKey: subscription.privateKey,
        auth: subscription.auth,
      },
      {
        id: "other",
        endpoint: "https://fcm.googleapis.com/fcm/send/other-local-sub",
        p256dh: subscription.p256dh,
        privateKey: subscription.privateKey,
        auth: subscription.auth,
      },
    ]);

    let res = await requestLocalReceiver(local.port, {
      method: "POST",
      path: "/fcm/send/not-configured",
      headers: {},
      body: Buffer.alloc(0),
    });
    expect(res.statusCode).toBe(404);
    expect(res.json).toMatchObject({ code: "unknown_subscription" });

    res = await requestLocalReceiver(local.port, {
      method: "POST",
      path: ENDPOINT_PATH,
      headers: {},
      body: Buffer.alloc(0),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json).toMatchObject({ code: "ambiguous_subscription" });
    expect(local.receiver.getNotifications()).toEqual([]);
  });

  it("returns 415 for unsupported Content-Encoding and 400 for non-JSON plaintext", async () => {
    const local = await startHandlerReceiver();
    const authorization = validAuthorization();

    let res = await requestLocalReceiver(local.port, {
      method: "POST",
      path: ENDPOINT_PATH,
      headers: {
        authorization,
        "content-encoding": "gzip",
      },
      body: Buffer.from("not-gzip"),
    });
    expect(res.statusCode).toBe(415);
    expect(res.json).toMatchObject({ code: "unsupported_content_encoding" });

    const nonJsonBody = encryptTestAes128GcmPayload(
      "this is not JSON",
      subscription,
      2,
    );
    res = await requestLocalReceiver(local.port, {
      method: "POST",
      path: ENDPOINT_PATH,
      headers: {
        authorization,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
      },
      body: nonJsonBody,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json).toMatchObject({ code: "invalid_payload_json" });
    expect(local.receiver.getNotifications()).toEqual([]);
    expect(local.receiver.getAttempts()).toHaveLength(2);
  });

  it("returns 413 for payloads larger than 1 MiB", async () => {
    const local = await startHandlerReceiver();
    const res = await requestLocalReceiver(local.port, {
      method: "POST",
      path: ENDPOINT_PATH,
      headers: {
        authorization: validAuthorization(),
        "content-encoding": "aes128gcm",
      },
      body: Buffer.alloc(1024 * 1024 + 1, 0x41),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json).toMatchObject({ code: "payload_too_large" });
    expect(local.receiver.getNotifications()).toEqual([]);
    expect(local.receiver.getAttempts()).toHaveLength(1);
    expect(local.receiver.getAttempts()[0]).toMatchObject({
      statusCode: 413,
      accepted: false,
    });
  });

  it("returns 405 for unsupported methods and serves /healthz, /__received GET/DELETE", async () => {
    const local = await startHandlerReceiver();

    let res = await requestLocalReceiver(local.port, {
      method: "PUT",
      path: ENDPOINT_PATH,
      headers: {},
      body: Buffer.from("ignored"),
    });
    expect(res.statusCode).toBe(405);
    expect(res.headers.allow).toBe("GET, HEAD, POST, DELETE");

    res = await requestLocalReceiver(local.port, {
      method: "GET",
      path: "/healthz",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json).toMatchObject({
      ok: true,
      received: 0,
      subscriptions: [{ id: SUB_ID, path: ENDPOINT_PATH, endpoint: FCM_ENDPOINT }],
    });
    expect(res.text).not.toContain(subscription.p256dh);
    expect(res.text).not.toContain(subscription.auth);

    // Content-Type is optional by design; Content-Encoding + VAPID + decryption
    // are what the local receiver requires.
    const encrypted = encryptTestAes128GcmPayload(
      JSON.stringify({ title: "No content type" }),
      subscription,
      2,
    );
    res = await requestLocalReceiver(local.port, {
      method: "POST",
      path: ENDPOINT_PATH,
      headers: {
        authorization: validAuthorization(),
        "content-encoding": "aes128gcm",
      },
      body: encrypted,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json).toEqual({ id: 1 });

    res = await requestLocalReceiver(local.port, {
      method: "GET",
      path: "/healthz",
    });
    expect(res.json).toMatchObject({ ok: true, received: 1 });

    res = await requestLocalReceiver(local.port, {
      method: "GET",
      path: "/__received",
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json).toMatchObject({ count: 1 });
    expect(
      (res.json!.notifications as Array<Record<string, unknown>>)[0]!.payload,
    ).toEqual({ title: "No content type" });

    res = await requestLocalReceiver(local.port, {
      method: "DELETE",
      path: "/__received",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json).toEqual({ cleared: 1 });
    expect(local.receiver.getNotifications()).toEqual([]);
    expect(local.receiver.getAttempts()).toEqual([]);

    res = await requestLocalReceiver(local.port, {
      method: "GET",
      path: "/__received",
    });
    expect(res.json).toEqual({ count: 0, notifications: [] });
  });
});

describe("local receiver CLI behavior", () => {
  it("prints usage for --help and -h", async () => {
    for (const flag of ["--help", "-h"]) {
      const result = await runPushReceiverCli([flag]);
      expect(result.code, flag).toBe(0);
      expect(result.stderr, flag).toBe("");
      expect(result.stdout, flag).toContain("Local Web Push receiver");
      expect(result.stdout, flag).toContain("--vapid-public-key");
      expect(result.stdout, flag).toContain("Never binds non-loopback hosts");
    }
  });

  it("exits 2 for invalid CLI arguments", async () => {
    for (const args of [
      ["--not-a-real-flag"],
      ["--port"],
      ["--help=1"],
      ["positional"],
    ]) {
      const result = await runPushReceiverCli(args);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.stderr, args.join(" ")).toContain("Usage:");
    }
  });

  it("refuses to bind a non-loopback host", async () => {
    const result = await runPushReceiverCli(["--host", "0.0.0.0"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Refusing to bind non-loopback host");
  });

  it("prints a valid generated VAPID + subscription key shape", async () => {
    const result = await runPushReceiverCli(["--generate-keys"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const output = JSON.parse(result.stdout) as {
      vapidPublicKey: string;
      vapidPrivateKey: string;
      subscription: { p256dh: string; privateKey: string; auth: string };
      note: string;
    };
    expect(Buffer.from(output.vapidPublicKey, "base64url")).toHaveLength(65);
    expect(Buffer.from(output.vapidPrivateKey, "base64url")).toHaveLength(32);
    expect(Buffer.from(output.subscription.p256dh, "base64url")).toHaveLength(65);
    expect(Buffer.from(output.subscription.privateKey, "base64url")).toHaveLength(
      32,
    );
    expect(Buffer.from(output.subscription.auth, "base64url")).toHaveLength(16);
    const curve = crypto.createECDH("prime256v1");
    curve.setPrivateKey(Buffer.from(output.subscription.privateKey, "base64url"));
    expect(curve.getPublicKey().toString("base64url")).toBe(
      output.subscription.p256dh,
    );
    expect(output.note).toContain("Local test keys only");
  });

  it("reports malformed subscription arguments and rejects non-HTTPS endpoints", async () => {
    const config = validPushConfig();
    const subscription = subscriptionForReceiver();

    let result = await runPushReceiverCli([
      "--vapid-public-key",
      config.publicKey!,
      "--subscriptions",
      "[{not-json",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr.length).toBeGreaterThan(0);

    result = await runPushReceiverCli([
      "--vapid-public-key",
      config.publicKey!,
      "--subscriptions",
      JSON.stringify([
        {
          id: "missing-private-key",
          endpoint: FCM_ENDPOINT,
          auth: subscription.auth,
        },
      ]),
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("requires privateKey");

    result = await runPushReceiverCli([
      "--vapid-public-key",
      config.publicKey!,
      "--subscriptions",
      JSON.stringify([
        {
          id: "http-endpoint",
          endpoint: "http://fcm.googleapis.com/fcm/send/http-cli-test",
          p256dh: subscription.p256dh,
          privateKey: subscription.privateKey,
          auth: subscription.auth,
        },
      ]),
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("must be https");
  });

  it("treats blank receiver environment variables as unset", async () => {
    const config = validPushConfig();
    let result = await runPushReceiverCli([], {
      env: { PUSH_RECEIVER_HOST: "" },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Missing VAPID public key");
    expect(result.stderr).not.toContain("Refusing to bind");

    result = await runPushReceiverCli([], {
      env: {
        PUSH_RECEIVER_VAPID_PUBLIC_KEY: "",
        VAPID_PUBLIC_KEY: config.publicKey!,
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Missing subscriptions");
    expect(result.stderr).not.toContain("Missing VAPID public key");
  });

  it("normalizes bracket-wrapped IPv6 loopback hosts for binding", async () => {
    const config = validPushConfig();
    const subscription = subscriptionForReceiver();
    const env = { ...process.env };
    delete env.VAPID_PUBLIC_KEY;
    for (const key of Object.keys(env)) {
      if (key.startsWith("PUSH_RECEIVER_")) delete env[key];
    }
    const child = spawn(
      process.execPath,
      [
        PUSH_RECEIVER_SCRIPT,
        "--host",
        "[::1]",
        "--port",
        "0",
        "--vapid-public-key",
        config.publicKey!,
        "--subscriptions",
        JSON.stringify([
          {
            id: "ipv6-loopback",
            endpoint: FCM_ENDPOINT,
            p256dh: subscription.p256dh,
            privateKey: subscription.privateKey,
            auth: subscription.auth,
          },
        ]),
      ],
      { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    try {
      const listening = await new Promise<{ url: string }>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(
              new Error(
                `receiver did not report listening; stdout=${stdout} stderr=${stderr}`,
              ),
            );
          }
        }, 10_000);
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn();
        };
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          for (const line of stdout.split("\n")) {
            if (!line.trim()) continue;
            try {
              const parsed = JSON.parse(line) as {
                event?: string;
                url?: string;
              };
              if (parsed.event === "listening" && parsed.url) {
                finish(() => resolve({ url: parsed.url! }));
                return;
              }
            } catch {
              // Partial line still streaming.
            }
          }
        });
        child.once("error", (error) => finish(() => reject(error)));
        child.once("close", (code) => {
          finish(() =>
            reject(
              new Error(
                `receiver exited early (${code}); stdout=${stdout} stderr=${stderr}`,
              ),
            ),
          );
        });
      });
      expect(listening.url).toMatch(/^http:\/\/\[::1\]:\d+$/);
    } finally {
      if (child.exitCode === null) {
        const exited = new Promise<void>((resolve) => {
          child.once("close", () => resolve());
        });
        child.kill("SIGTERM");
        await Promise.race([
          exited,
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    }
  });
});
