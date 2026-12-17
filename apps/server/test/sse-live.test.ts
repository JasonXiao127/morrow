/**
 * Phase 4: pure post-commit SSE fan-out.
 *
 * The 1s catch-up poll is gone. A REST write must reach every open stream via
 * the domain activity hook without scheduling any short polling timer
 * (setInterval or a recursive/one-shot setTimeout loop). This test keeps
 * three real HTTP streams open, spies on timers, and asserts delivery happens
 * without any sub-5s poll timer; long-lived timers such as the 20s heartbeat
 * remain allowed.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import { connectedSseClients } from "../src/sse.js";

const PASSWORD = "correct-horse-battery-staple-sse-live-01";
const SETUP_TOKEN = "test-setup-token-sse-live-01";

let dir = "";
let app: FastifyInstance;
let baseUrl = "";
let cookie = "";
const savedEnv: Record<string, string | undefined> = {};

interface Stream {
  text: () => string;
  waitFor: (needle: string, timeoutMs?: number) => Promise<string>;
  destroy: () => void;
}

function openStream(): Stream {
  let buffer = "";
  const waiters = new Set<() => void>();
  const notify = () => {
    for (const waiter of [...waiters]) waiter();
  };
  const request = http.get(
    `${baseUrl}/api/events`,
    { headers: { cookie, accept: "text/event-stream" } },
    (response) => {
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        buffer += chunk;
        notify();
      });
    },
  );
  request.on("error", () => {
    // close() from afterAll is expected
  });
  const waitFor = (needle: string, timeoutMs = 5_000): Promise<string> => {
    if (buffer.includes(needle)) return Promise.resolve(buffer);
    return new Promise<string>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const check = () => {
        if (!buffer.includes(needle)) return;
        if (timer !== undefined) clearTimeout(timer);
        waiters.delete(check);
        resolve(buffer);
      };
      timer = setTimeout(() => {
        waiters.delete(check);
        reject(
          new Error(
            `stream did not receive ${needle}; got ${buffer.slice(0, 400)}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      waiters.add(check);
    });
  };
  return {
    text: () => buffer,
    waitFor,
    destroy: () => request.destroy(),
  };
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  expect(first).toBeTruthy();
  return String(first).split(";")[0] as string;
}

beforeAll(async () => {
  for (const key of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-sse-live-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://127.0.0.1:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  resetConfigCache();
  closeDb();
  app = await buildApp();
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  cookie = cookieOf(setup);
  baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
});

afterAll(async () => {
  try {
    await app.close();
  } catch {
    // ignore
  }
  closeDb();
  resetConfigCache();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("pure post-commit SSE", () => {
  it("delivers a REST write to every open stream without a poll", async () => {
    const intervalSpy = vi.spyOn(globalThis, "setInterval");
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const streams: Stream[] = [];
    try {
      streams.push(openStream(), openStream(), openStream());
      for (const stream of streams) {
        await stream.waitFor("event: hello");
      }
      expect(connectedSseClients()).toBe(3);

      const id = newId();
      const response = await app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: { cookie },
        payload: { id, title: "Live event" },
      });
      expect(response.statusCode).toBe(201);

      for (const stream of streams) {
        const text = await stream.waitFor(id);
        expect(text).toContain('"type":"task.create"');
        expect(text).toContain('"kind":"task"');
      }
      // The hook must deliver without scheduling the old 1s catch-up poll,
      // whether via setInterval or a recursive/one-shot setTimeout loop.
      // Short (<5s) timers are forbidden; the 20s stream heartbeat and
      // waitFor's own 5s timeout guard are allowed.
      const shortPollTimers = [
        ...intervalSpy.mock.calls.map(([, delay]) => ({
          kind: "setInterval",
          delay,
        })),
        ...timeoutSpy.mock.calls.map(([, delay]) => ({
          kind: "setTimeout",
          delay,
        })),
      ].filter(
        ({ delay }) =>
          typeof delay === "number" && delay > 0 && delay < 5_000,
      );
      expect(shortPollTimers).toEqual([]);
    } finally {
      for (const stream of streams) stream.destroy();
      timeoutSpy.mockRestore();
      intervalSpy.mockRestore();
    }
    await vi.waitFor(
      () => expect(connectedSseClients()).toBe(0),
      { timeout: 5_000 },
    );
  });
});
