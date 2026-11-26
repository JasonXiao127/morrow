import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, resetConfigCache } from "../src/config.js";

const TOUCHED = ["SETUP_MODE", "SETUP_TOKEN", "SECRETS_DIR"] as const;
const saved = new Map<string, string | undefined>();
let dir: string;

beforeEach(() => {
  saved.clear();
  for (const key of TOUCHED) saved.set(key, process.env[key]);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-setup-mode-"));
  process.env["SECRETS_DIR"] = dir;
  delete process.env["SETUP_MODE"];
  delete process.env["SETUP_TOKEN"];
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

describe("SETUP_MODE fail-closed default", () => {
  it("refuses to boot when mode and token are both unset", () => {
    expect(() => loadConfig()).toThrow(/SETUP_MODE=token requires SETUP_TOKEN/);
  });

  it("defaults to token mode when only SETUP_TOKEN is set", () => {
    process.env["SETUP_TOKEN"] = "explicit-test-token";
    expect(loadConfig().setupMode).toBe("token");
  });

  it("keeps open mode as an explicit opt-in", () => {
    process.env["SETUP_MODE"] = "open";
    const cfg = loadConfig();
    expect(cfg.setupMode).toBe("open");
    expect(cfg.setupToken).toBeNull();
  });

  it("accepts token mode with a configured token", () => {
    process.env["SETUP_MODE"] = "token";
    process.env["SETUP_TOKEN"] = "explicit-test-token";
    const cfg = loadConfig();
    expect(cfg.setupMode).toBe("token");
    expect(cfg.setupToken).toBe("explicit-test-token");
  });
});
