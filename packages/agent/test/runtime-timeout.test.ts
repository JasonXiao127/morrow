/**
 * Runtime ceiling (E1).
 *
 * A sidecar that accepts a connection and never answers used to stall the
 * caller forever: only ping() and waitForIdle() had timeouts, so a hung
 * OpenCode process pinned the assistant run, the HTTP request and its
 * bookkeeping. Every client call must give up on its own.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OpenCodeAgentRuntime } from "../src/runtime.js";

let server: http.Server;
let baseUrl = "";

beforeAll(async () => {
  // Accept the request and never reply, and keep the socket open.
  server = http.createServer(() => {
    // Intentionally silent.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  // The timed-out requests leave keep-alive sockets open; close them so the
  // test server can shut down.
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function runtime(): OpenCodeAgentRuntime {
  return new OpenCodeAgentRuntime({
    baseUrl,
    password: "test-password",
    directory: "/workspace",
    timeouts: { metadata: 80, prompt: 80, generate: 80 },
  });
}

describe("OpenCode runtime timeouts", () => {
  it("gives up on a metadata call", async () => {
    await expect(runtime().listModels()).rejects.toThrow(/in time/);
  });

  it("gives up on a prompt", async () => {
    await expect(
      runtime().prompt("session-id", "hello"),
    ).rejects.toThrow(/in time/);
  });

  it("gives up on text generation", async () => {
    await expect(runtime().generateText("hi")).rejects.toThrow(/in time/);
  });

  it("treats interrupt as best effort", async () => {
    await expect(runtime().interrupt("session-id")).resolves.toBeUndefined();
  });
});
