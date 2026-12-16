/**
 * Outbound URL guard (B4).
 *
 * Shared by provider base URLs and other owner-configured outbound endpoints;
 * both send credentials to a host the operator chooses. The old checks only
 * compared literal hostname prefixes, with no DNS resolution and no mapped
 * IPv6 handling, so a name resolving to loopback or a cloud metadata endpoint
 * was accepted.
 */
import { describe, expect, it } from "vitest";
import {
  UrlGuardError,
  classifyHost,
  guardUrl,
  resolveGuardedUrl,
} from "../src/urlGuard.js";

function code(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof UrlGuardError ? err.code : "not-guard-error";
  }
}

async function asyncCode(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return err instanceof UrlGuardError ? err.code : "not-guard-error";
  }
}

describe("classifyHost", () => {
  it("recognises metadata endpoints", () => {
    expect(classifyHost("169.254.169.254")).toBe("metadata");
    expect(classifyHost("100.100.100.200")).toBe("metadata");
    expect(classifyHost("metadata.google.internal")).toBe("metadata");
    expect(classifyHost("metadata")).toBe("metadata");
  });

  it("decodes IPv4-mapped IPv6 forms", () => {
    expect(classifyHost("::ffff:127.0.0.1")).toBe("loopback");
    expect(classifyHost("[::ffff:7f00:1]")).toBe("loopback");
    expect(classifyHost("[::ffff:a00:1]")).toBe("private");
    expect(classifyHost("[::ffff:a9fe:a9fe]")).toBe("metadata");
  });

  it("covers IPv6 ranges the old prefix check missed", () => {
    expect(classifyHost("::")).toBe("private");
    expect(classifyHost("fd00:ec2::254")).toBe("metadata");
    expect(classifyHost("fe90::1")).toBe("link_local");
    expect(classifyHost("feb0::1")).toBe("link_local");
    expect(classifyHost("ff02::1")).toBe("reserved");
  });

  it("treats CGNAT and single-label service names as private", () => {
    expect(classifyHost("100.64.1.1")).toBe("private");
    expect(classifyHost("100.127.255.254")).toBe("private");
    expect(classifyHost("db")).toBe("private");
    expect(classifyHost("app")).toBe("private");
    expect(classifyHost("printer.lan")).toBe("private");
    expect(classifyHost("router.home.arpa")).toBe("private");
  });

  it("blocks IPv4 transition and documentation ranges", () => {
    for (const host of [
      "64:ff9b::7f00:1",
      "2002:7f00:1::1",
      "2001:0:4136:e378::1",
      "2001::4136:e378:0:1",
      "2001:db8::1",
    ]) {
      expect(classifyHost(host)).toBe("reserved");
    }
    expect(classifyHost("192.0.2.10")).toBe("reserved");
    expect(classifyHost("198.18.0.1")).toBe("reserved");
    expect(classifyHost("198.51.100.10")).toBe("reserved");
    expect(classifyHost("203.0.113.10")).toBe("reserved");
  });

  it("leaves a public FQDN public", () => {
    expect(classifyHost("example.com")).toBe("public");
    expect(classifyHost("api.example.com")).toBe("public");
  });
});

describe("guardUrl", () => {
  it("rejects metadata even when private hosts are allowed", () => {
    expect(
      code(() =>
        guardUrl("https://169.254.169.254/latest/meta-data", {
          allowPrivate: true,
        }),
      ),
    ).toBe("blocked_metadata_url");
    expect(
      code(() =>
        guardUrl("https://metadata.google.internal/", { allowPrivate: true }),
      ),
    ).toBe("blocked_metadata_url");
  });

  it("rejects private hosts unless explicitly allowed", () => {
    expect(code(() => guardUrl("https://127.0.0.1:2586"))).toBe(
      "private_address",
    );
    expect(
      code(() => guardUrl("https://127.0.0.1:2586", { allowPrivate: true })),
    ).toBeNull();
  });

  it("requires https unless http is allowed", () => {
    expect(code(() => guardUrl("http://example.com"))).toBe(
      "invalid_protocol",
    );
    expect(
      code(() => guardUrl("http://example.com", { allowHttp: true })),
    ).toBeNull();
  });

  it("rejects credentials in the URL", () => {
    expect(code(() => guardUrl("https://user:pass@example.com"))).toBe(
      "url_credentials",
    );
  });

  it("rejects reserved targets even when private is allowed", () => {
    expect(
      code(() => guardUrl("https://224.0.0.1", { allowPrivate: true })),
    ).toBe("blocked_url");
  });
});

describe("resolveGuardedUrl", () => {
  it("rejects a public name that resolves to loopback", async () => {
    expect(
      await asyncCode(() =>
        resolveGuardedUrl("https://evil.example", {
          resolveHost: async () => ["127.0.0.1"],
        }),
      ),
    ).toBe("private_address");
  });

  it("rejects a name resolving to a metadata address even with private on", async () => {
    expect(
      await asyncCode(() =>
        resolveGuardedUrl("https://evil.example", {
          allowPrivate: true,
          resolveHost: async () => ["169.254.169.254"],
        }),
      ),
    ).toBe("blocked_metadata_url");
  });

  it("rejects a name resolving to link-local unless private is allowed", async () => {
    expect(
      await asyncCode(() =>
        resolveGuardedUrl("https://evil.example", {
          resolveHost: async () => ["169.254.1.1"],
        }),
      ),
    ).toBe("private_address");
    const target = await resolveGuardedUrl("https://evil.example", {
      allowPrivate: true,
      resolveHost: async () => ["169.254.1.1"],
    });
    expect(target.address).toBe("169.254.1.1");
  });

  it("rejects when any answer is private", async () => {
    expect(
      await asyncCode(() =>
        resolveGuardedUrl("https://mixed.example", {
          resolveHost: async () => ["93.184.216.34", "10.0.0.5"],
        }),
      ),
    ).toBe("private_address");
  });

  it("accepts a fully public answer", async () => {
    const target = await resolveGuardedUrl("https://example.com", {
      resolveHost: async () => ["93.184.216.34"],
    });
    expect(target.url).toBeInstanceOf(URL);
    expect(target.url.href).toBe("https://example.com/");
    expect(target.address).toBe("93.184.216.34");
    expect(target.family).toBe(4);
  });

  it("enforces the 443-only port policy when requested", async () => {
    expect(
      code(() =>
        guardUrl("https://fcm.googleapis.com:8443/fcm/send/x", {
          allowPort443Only: true,
        }),
      ),
    ).toBe("blocked_url");
    expect(
      code(() =>
        guardUrl("https://fcm.googleapis.com:443/fcm/send/x", {
          allowPort443Only: true,
        }),
      ),
    ).toBeNull();
    expect(
      await asyncCode(() =>
        resolveGuardedUrl("https://fcm.googleapis.com:8443/fcm/send/x", {
          allowPort443Only: true,
          resolveHost: async () => ["142.250.80.46"],
        }),
      ),
    ).toBe("blocked_url");
  });

  it("fails closed when DNS does not answer", async () => {
    expect(
      await asyncCode(() =>
        resolveGuardedUrl("https://nx.example", {
          resolveHost: async () => {
            throw new Error("ENOTFOUND");
          },
        }),
      ),
    ).toBe("dns_failed");
  });
});
