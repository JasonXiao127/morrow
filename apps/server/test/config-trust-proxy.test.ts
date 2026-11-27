import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, resetConfigCache } from "../src/config.js";

const TOUCHED = ["SETUP_MODE", "TRUST_PROXY", "SECRETS_DIR"] as const;
const saved = new Map<string, string | undefined>();
let dir: string;

beforeEach(() => {
  saved.clear();
  for (const key of TOUCHED) saved.set(key, process.env[key]);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-trust-proxy-"));
  process.env["SECRETS_DIR"] = dir;
  process.env["SETUP_MODE"] = "open";
  delete process.env["TRUST_PROXY"];
  resetConfigCache();
});

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("TRUST_PROXY validation", () => {
  it("accepts exact IPv4 and IPv6 proxy CIDRs", () => {
    process.env["TRUST_PROXY"] = "172.22.0.0/16,fd00::/8";
    const cfg = loadConfig();
    expect(cfg.trustProxy).toEqual(["172.22.0.0/16", "fd00::/8"]);
  });

  it("rejects wildcards, invalid addresses, and out-of-range prefixes", () => {
    for (const value of [
      "true",
      "*",
      "0.0.0.0/0",
      "::/0",
      "999.1.1.1/24",
      "10.0.0.0/33",
      "fd00::/129",
      "not-a-cidr",
    ]) {
      process.env["TRUST_PROXY"] = value;
      resetConfigCache();
      expect(() => loadConfig(), value).toThrow(/TRUST_PROXY/);
    }
  });
});
