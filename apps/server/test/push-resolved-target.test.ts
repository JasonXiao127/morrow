/**
 * Resolved-address threading for push sends.
 *
 * The send-time SSRF guard resolves an endpoint host once and classifies
 * every answer. That validated `{ address, family }` must reach the
 * transport (`PushTransportRequest.resolvedTarget`) so the connection is
 * pinned to the address that was checked: a rebinding second DNS answer
 * must not be able to change the destination, for the default transport
 * or for a custom one.
 *
 * The mocked DNS flips after the first answer: either to a different
 * public address (a threaded target is then distinguishable from a
 * re-resolution) or to loopback (a re-resolution would be blocked / would
 * move the destination). Every test asserts the exact lookup count.
 */
import { EventEmitter } from "node:events";
import https from "node:https";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import webpushDefault from "web-push";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import { newId } from "@morrow/shared";
import { claimDeliveries, type ClaimedDelivery } from "../src/scheduler.js";
import {
  processDelivery,
  resetPushConfigCache,
  sendClaimedDeliveries,
  sendDirectPush,
  sendTestPush,
  type PushConfig,
  type PushTransport,
  type PushTransportRequest,
} from "../src/push.js";

const dnsState = vi.hoisted(() => ({
  calls: [] as string[],
  mode: "flip-other-public" as
    | "flip-other-public"
    | "flip-private"
    | "always-public",
}));

vi.mock("node:dns/promises", () => ({
  default: {
    lookup: vi.fn(async (host: string) => {
      dnsState.calls.push(host);
      const first = dnsState.calls.length === 1;
      const address =
        first || dnsState.mode === "always-public"
          ? "93.184.216.34"
          : dnsState.mode === "flip-private"
            ? "127.0.0.1"
            : "8.8.8.8";
      return [{ address, family: 4 }];
    }),
  },
}));

const USER_ID = "01900000-0000-7000-8000-000000000001";
const SUB_ID = "01900000-0000-7000-8000-0000000000aa";
const CUSTOM_ENDPOINT = "https://push.example.com/fcm/send/custom-test";
const FCM_ENDPOINT =
  "https://fcm.googleapis.com/fcm/send/morrow-resolved-target-test";
const FIRST_ADDRESS = "93.184.216.34";

const PUSH_CONFIG: PushConfig = {
  enabled: true,
  publicKey: "BPublicKeyForTestsOnly",
  privateKey: "PrivateKeyForTestsOnly",
  subject: "mailto:test@example.com",
};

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
let captured: Array<{ options: https.RequestOptions }> = [];

/** Minimal fake ClientRequest for the one call `web-push` makes. */
class FakePushRequest extends EventEmitter {
  constructor(
    private readonly onResponse: (
      response: EventEmitter & {
        statusCode: number;
        headers: Record<string, string>;
      },
    ) => void,
  ) {
    super();
  }

  write(): boolean {
    return true;
  }

  end(): void {
    const response = new EventEmitter() as EventEmitter & {
      statusCode: number;
      headers: Record<string, string>;
    };
    response.statusCode = 201;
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
    captured.push({ options });
    return new FakePushRequest(callback as (response: never) => void);
  }) as typeof https.request;
}

function recordingTransport(): {
  transport: PushTransport;
  calls: PushTransportRequest[];
} {
  const calls: PushTransportRequest[] = [];
  return {
    calls,
    transport: {
      async send(request) {
        calls.push({ ...request });
        return { statusCode: 201 };
      },
    },
  };
}

function setupDatabase(
  endpoint: string,
  subscriptionP256dh = "p256dh-test",
): { db: MorrowDatabase; claimed: ClaimedDelivery } {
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
       VALUES (?, ?, NULL, 'Resolved target reminder', 'open', 1, 0, 'UTC', ?, NULL,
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
      endpoint,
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
  return { db, claimed: claimed[0]! };
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // Custom/any-public relay: the send-time DNS guard must run.
  process.env["PUSH_ALLOW_ANY_PUBLIC_ENDPOINT"] = "1";
  resetPushConfigCache();
  dnsState.calls.length = 0;
  dnsState.mode = "flip-other-public";
  stubHttpsRequest();
});

afterEach(() => {
  if (originalHttpsRequest) https.request = originalHttpsRequest;
  originalHttpsRequest = null;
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

describe("resolved push target threading (custom transport)", () => {
  it("sendClaimedDeliveries threads the single guarded resolution to the transport", async () => {
    const { db, claimed } = setupDatabase(CUSTOM_ENDPOINT);
    const { transport, calls } = recordingTransport();

    const results = await sendClaimedDeliveries(db.sqlite, [claimed], {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config: PUSH_CONFIG,
      transport,
    });

    expect(results).toMatchObject([{ id: claimed.id, status: "sent" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.resolvedTarget).toEqual({
      address: FIRST_ADDRESS,
      family: 4,
    });
    // Guard resolved exactly once; a second lookup would have returned the
    // flipped 8.8.8.8 answer.
    expect(dnsState.calls).toEqual(["push.example.com"]);
  });

  it("sendTestPush threads the single guarded resolution to the transport", async () => {
    const { db } = setupDatabase(CUSTOM_ENDPOINT);
    const { transport, calls } = recordingTransport();

    const result = await sendTestPush(db.sqlite, USER_ID, {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config: PUSH_CONFIG,
      transport,
    });

    expect(result).toMatchObject({ sent: 1, failed: 0, disabled: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.resolvedTarget).toEqual({
      address: FIRST_ADDRESS,
      family: 4,
    });
    expect(dnsState.calls).toEqual(["push.example.com"]);
  });

  it("sendDirectPush threads the single guarded resolution to the transport", async () => {
    const { db } = setupDatabase(CUSTOM_ENDPOINT);
    const { transport, calls } = recordingTransport();

    const result = await sendDirectPush(
      db.sqlite,
      USER_ID,
      {
        title: "Digest",
        body: "While you were away",
        url: "/today",
        taskId: null,
        badgeCount: 1,
        kind: "digest",
      },
      {
        now: new Date("2026-11-02T12:00:01.000Z"),
        config: PUSH_CONFIG,
        transport,
      },
    );

    expect(result).toMatchObject({ sent: 1, failed: 0, disabled: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.resolvedTarget).toEqual({
      address: FIRST_ADDRESS,
      family: 4,
    });
    expect(dnsState.calls).toEqual(["push.example.com"]);
  });

  it("threads a caller-supplied resolvedTarget with no DNS lookup on the known-provider path", async () => {
    delete process.env["PUSH_ALLOW_ANY_PUBLIC_ENDPOINT"];
    const { db } = setupDatabase(FCM_ENDPOINT);
    const { transport, calls } = recordingTransport();
    const resolvedTarget = {
      address: FIRST_ADDRESS,
      family: 4 as const,
      hostname: "fcm.googleapis.com",
    };

    const result = await sendDirectPush(
      db.sqlite,
      USER_ID,
      {
        title: "Digest",
        body: "While you were away",
        url: "/today",
        taskId: null,
        badgeCount: 1,
        kind: "digest",
      },
      {
        now: new Date("2026-11-02T12:00:01.000Z"),
        config: PUSH_CONFIG,
        transport,
        resolvedTarget,
      },
    );

    expect(result).toMatchObject({ sent: 1, failed: 0, disabled: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.resolvedTarget).toEqual(resolvedTarget);
    expect(dnsState.calls).toEqual([]);
  });

  it("blocks a caller-supplied private resolvedTarget before the transport", async () => {
    delete process.env["PUSH_ALLOW_ANY_PUBLIC_ENDPOINT"];
    const { db, claimed } = setupDatabase(FCM_ENDPOINT);
    const { transport, calls } = recordingTransport();

    const result = await processDelivery(db.sqlite, claimed, {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config: PUSH_CONFIG,
      transport,
      resolvedTarget: { address: "10.0.0.5", family: 4 },
    });

    expect(result).toMatchObject({ id: claimed.id, status: "dead" });
    expect(calls).toHaveLength(0);
    expect(dnsState.calls).toEqual([]);
    const subscription = db.sqlite
      .prepare("SELECT enabled FROM push_subscriptions WHERE id = ?")
      .get(SUB_ID) as { enabled: number };
    expect(subscription.enabled).toBe(0);
  });
});

describe("resolved push target threading (default transport)", () => {
  it("uses the threaded target without re-resolving; a rebinding flip cannot change the destination", async () => {
    dnsState.mode = "flip-private";
    const subscriber = webpushDefault.generateVAPIDKeys();
    const { db, claimed } = setupDatabase(
      CUSTOM_ENDPOINT,
      subscriber.publicKey,
    );
    const configKeys = webpushDefault.generateVAPIDKeys();
    const config: PushConfig = {
      enabled: true,
      publicKey: configKeys.publicKey,
      privateKey: configKeys.privateKey,
      subject: "mailto:test@example.com",
    };

    // No `transport`: the real default transport + real web-push client.
    // A second resolution by the transport would be answered with
    // 127.0.0.1 and blocked; succeeding here proves it pinned the
    // already-validated first answer instead.
    const result = await processDelivery(db.sqlite, claimed, {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config,
    });

    expect(result).toMatchObject({
      id: claimed.id,
      status: "sent",
      statusCode: 201,
    });
    expect(dnsState.calls).toEqual(["push.example.com"]);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.options.hostname).toBe("push.example.com");

    const agent = captured[0]!.options.agent as https.Agent;
    expect(agent).toBeInstanceOf(https.Agent);
    const lookup = (
      agent as unknown as {
        options: {
          lookup: (
            hostname: string,
            options: { all?: boolean },
            callback: (
              error: NodeJS.ErrnoException | null,
              address: string | Array<{ address: string; family: number }>,
              family?: number,
            ) => void,
          ) => void;
        };
      }
    ).options.lookup;
    const single = await new Promise<{ address: string; family?: number }>(
      (resolve, reject) => {
        lookup("push.example.com", {}, (error, address, family) => {
          if (error) reject(error);
          else resolve({ address: String(address), family });
        });
      },
    );
    expect(single).toEqual({ address: FIRST_ADDRESS, family: 4 });
    const all = await new Promise<Array<{ address: string; family: number }>>(
      (resolve, reject) => {
        lookup("push.example.com", { all: true }, (error, address) => {
          if (error) reject(error);
          else
            resolve(
              address as Array<{ address: string; family: number }>,
            );
        });
      },
    );
    expect(all).toEqual([{ address: FIRST_ADDRESS, family: 4 }]);
    // Pinning never consults DNS again, however often the agent asks.
    expect(dnsState.calls).toEqual(["push.example.com"]);
  });
});
