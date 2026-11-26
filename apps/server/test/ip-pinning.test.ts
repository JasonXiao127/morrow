/**
 * Phase 1B-3: outbound transports resolve once and pin the validated address.
 * A rebinding DNS answer cannot redirect a connection after the check.
 */
import http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sendNtfy } from "../src/ntfy.js";
import {
  classifyHost,
  pinnedLookupFor,
  resolveGuardedUrl,
} from "../src/urlGuard.js";

const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of ["NTFY_ALLOW_HTTP", "NTFY_ALLOW_PRIVATE", "NTFY_TOKEN"]) {
    savedEnv[key] = process.env[key];
  }
  process.env["NTFY_ALLOW_HTTP"] = "1";
  process.env["NTFY_ALLOW_PRIVATE"] = "1";
  delete process.env["NTFY_TOKEN"];
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("IP-pinned resolution", () => {
  it("resolves once and returns the first validated address", async () => {
    const answers = ["93.184.216.34", "127.0.0.1"];
    const resolveHost = vi.fn(async () => [answers.shift()!]);
    const target = await resolveGuardedUrl("https://rebind.test/hook", {
      resolveHost,
    });
    expect(resolveHost).toHaveBeenCalledTimes(1);
    expect(target.address).toBe("93.184.216.34");
    expect(target.family).toBe(4);
  });

  it("rejects the URL when the single answer is loopback", async () => {
    await expect(
      resolveGuardedUrl("https://rebind.test/hook", {
        resolveHost: async () => ["127.0.0.1"],
      }),
    ).rejects.toMatchObject({ code: "private_address" });
  });

  it("pinned lookup always returns the validated address", () => {
    const lookup = pinnedLookupFor("93.184.216.34");
    const seen: Array<{ address: string; family?: number }> = [];
    lookup("rebind.test", {}, (error, address, family) => {
      expect(error).toBeNull();
      seen.push({ address: String(address), ...(family ? { family } : {}) });
    });
    lookup("rebind.test", { all: true }, (error, address) => {
      expect(error).toBeNull();
      expect(address).toEqual([{ address: "93.184.216.34", family: 4 }]);
    });
    expect(seen).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(classifyHost("127.0.0.1")).toBe("loopback");
  });

  it("sends ntfy to the pinned local answer with one DNS resolution", async () => {
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        requests.push(`${req.method} ${req.url} ${body}`);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const resolveHost = vi.fn(async () => ["127.0.0.1"]);
    try {
      const result = await sendNtfy(
        {
          enabled: true,
          url: `http://rebind.test:${address.port}`,
          topic: "pinned-topic",
          priority: 3,
        },
        { title: "Pinned", body: "one resolution only" },
        { resolveHost, timeoutMs: 3_000 },
      );
      expect(result).toEqual({ ok: true, statusCode: 200 });
      expect(resolveHost).toHaveBeenCalledTimes(1);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain("/pinned-topic");
      expect(requests[0]).toContain("one resolution only");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
