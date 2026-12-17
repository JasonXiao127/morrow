import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// Real browser gate (§4). The e2e-browser fixtures start a dedicated server +
// fresh temp DB per worker and override `baseURL`; this static value is only a
// fallback for ad-hoc specs that do not import fixtures.
const baseURL = process.env["E2E_BASE"] ?? "http://127.0.0.1:4591";
// Output artifacts can contain session state/screenshots: use the caller's
// private temp dir or a fresh 0700 mkdtemp directory, never a shared path.
const outputDir =
  process.env["E2E_OUTPUT_DIR"] ||
  fs.mkdtempSync(path.join(os.tmpdir(), "morrow-playwright-"));

export default defineConfig({
  testDir: "./e2e-browser",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  // Each worker owns a server + temp DB (see e2e-browser/fixtures.ts).
  fullyParallel: true,
  workers: Number.parseInt(process.env["E2E_WORKERS"] ?? "2", 10),
  retries: 0,
  reporter: [["list"]],
  outputDir,
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "mobile",
      use: { ...devices["Pixel 7"] },
    },
  ],
});
