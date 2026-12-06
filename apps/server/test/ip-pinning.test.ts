/**
 * Phase 1B-3: outbound transports resolve once and pin the validated address.
 * A rebinding DNS answer cannot redirect a connection after the check.
 */
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyHost,
  pinnedLookupFor,
  resolveGuardedUrl,
} from "../src/urlGuard.js";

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

  it("connects to the pinned local answer with one DNS resolution", async () => {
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
      const target = await resolveGuardedUrl(
        `http://rebind.test:${address.port}/hook`,
        { allowHttp: true, allowPrivate: true, resolveHost },
      );
      expect(resolveHost).toHaveBeenCalledTimes(1);

      await new Promise<void>((resolve, reject) => {
        const request = http.get(
          {
            hostname: "rebind.test",
            port: address.port,
            path: "/hook",
            lookup: pinnedLookupFor(target.address),
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve());
          },
        );
        request.on("error", reject);
      });

      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain("GET /hook");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
