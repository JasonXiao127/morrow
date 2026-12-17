/**
 * Playwright worker isolation.
 *
 * Every worker gets its own app-server process, port, and fresh temp SQLite
 * database. The normal `test` starts a provisioned owner; `freshTest` starts a
 * zero-user server for the first-run pack. No test talks to the developer's
 * ./data directory or a running deployment. Shared deterministic oracles live
 * in `oracles.ts` and are installed automatically by the `oracleGuard` fixture.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test as base, expect } from "@playwright/test";
import {
  DEFAULT_EXPECTED_STATUSES,
  expectApiUiTaskParity,
  installOracles,
} from "./oracles";

export const E2E_PASSWORD =
  process.env["E2E_PASSWORD"] ?? "e2e-password-12345";
export const E2E_TIMEZONE = "UTC";

export interface AppServer {
  url: string;
  dbPath: string;
  dir: string;
  close: () => Promise<void>;
}

function repoRoot(): string {
  const cwd = process.cwd();
  if (fs.existsSync(path.join(cwd, "apps", "server", "dist", "index.js"))) {
    return cwd;
  }
  return path.resolve(cwd, "..", "..");
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(url: string, proc: ChildProcess): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`app server exited during startup (code ${proc.exitCode})`);
    }
    try {
      const response = await fetch(`${url}/healthz`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) return;
    } catch {
      // retry
    }
    await sleep(100);
  }
  throw new Error(`app server did not become healthy at ${url}`);
}

export async function startAppServer(options: {
  setup: boolean;
}): Promise<AppServer> {
  const root = repoRoot();
  const entry = path.join(root, "apps", "server", "dist", "index.js");
  if (!fs.existsSync(entry)) {
    throw new Error("apps/server/dist/index.js is missing; run pnpm build");
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-e2e-worker-"));
  const secrets = path.join(dir, "secrets");
  const backups = path.join(dir, "backups");
  const attachments = path.join(dir, "attachments");
  const homeDir = path.join(dir, "home");
  const tmpDir = path.join(dir, "tmp");
  for (const sub of [secrets, backups, attachments, homeDir, tmpDir]) {
    fs.mkdirSync(sub, { recursive: true, mode: 0o700 });
  }
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const dbPath = path.join(dir, "morrow.db");
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    // Explicit allowlist: ambient HERMES_*/VAPID_*/PUSH_*/BACKUP_*/TRUST_PROXY
    // values from a developer or CI shell must not reach this throwaway server.
    env: {
      PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: homeDir,
      TMPDIR: tmpDir,
      NODE_ENV: "test",
      HOST: "127.0.0.1",
      PORT: String(port),
      APP_URL: url,
      DATABASE_PATH: dbPath,
      SECRETS_DIR: secrets,
      BACKUP_DIR: backups,
      ATTACHMENTS_DIR: attachments,
      SETUP_MODE: "open",
      MCP_ENABLED: "false",
      LOG_LEVEL: "error",
      TZ: "UTC",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  try {
    await waitForHealth(url, child);
    if (options.setup) {
      const response = await fetch(`${url}/api/setup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          password: E2E_PASSWORD,
          timezone: E2E_TIMEZONE,
        }),
      });
      if (response.status !== 201 && response.status !== 409) {
        throw new Error(
          `setup failed (${response.status}): ${await response.text()}`,
        );
      }
    }
  } catch (error) {
    child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${stderr}`,
    );
  }

  const close = async (): Promise<void> => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      const deadline = Date.now() + 10_000;
      while (child.exitCode === null && Date.now() < deadline) {
        await sleep(50);
      }
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { url, dbPath, dir, close };
}

type TestFixtures = {
  baseURL: string;
  expectedStatuses: number[];
  oracleGuard: void;
};

type WorkerFixtures = {
  server: AppServer;
};

type FreshWorkerFixtures = {
  freshServer: AppServer;
};

export const test = base.extend<TestFixtures, WorkerFixtures>({
  server: [
    async ({}, use) => {
      const server = await startAppServer({ setup: true });
      try {
        await use(server);
      } finally {
        await server.close();
      }
    },
    { scope: "worker" },
  ],
  baseURL: async ({ server }, use) => {
    await use(server.url);
  },
  expectedStatuses: [DEFAULT_EXPECTED_STATUSES, { option: true }],
  oracleGuard: [
    async ({ page, expectedStatuses }, use, testInfo) => {
      const assertOracles = installOracles(page, testInfo, {
        expectedStatuses,
      });
      await use();
      await assertOracles();
    },
    { auto: true },
  ],
});

export const freshTest = base.extend<TestFixtures, FreshWorkerFixtures>({
  freshServer: [
    async ({}, use) => {
      const server = await startAppServer({ setup: false });
      try {
        await use(server);
      } finally {
        await server.close();
      }
    },
    { scope: "worker" },
  ],
  baseURL: async ({ freshServer }, use) => {
    await use(freshServer.url);
  },
  expectedStatuses: [DEFAULT_EXPECTED_STATUSES, { option: true }],
  oracleGuard: [
    async ({ page, expectedStatuses }, use, testInfo) => {
      const assertOracles = installOracles(page, testInfo, {
        expectedStatuses,
      });
      await use();
      await assertOracles();
    },
    { auto: true },
  ],
});

export { expect, expectApiUiTaskParity };
