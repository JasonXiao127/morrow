#!/usr/bin/env node
/**
 * Phase 5C exploratory runner (thin Playwright ARIA harness).
 *
 *   QA_BASE=http://127.0.0.1:4591 E2E_PASSWORD=... \
 *     node scripts/qa-explore.mjs "Flaky Commuter"
 *
 * This is a bug-finder, never a release oracle. The action space is deliberately
 * six operations (click, fill, select, press, goto, finish); each persona only
 * changes the weighting and the values it enters. A 30–40 step budget applies.
 * On any console error, page error, 5xx, or unexpected 4xx it saves a trace,
 * ARIA snapshot, screenshot, console/network log, and action JSON in a
 * private mkdtemp directory under the system temp dir.
 *
 * A cheap model can be plugged in later by replacing chooseAction(); CI and
 * `pnpm test` never call a paid model.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const requireFromWeb = createRequire(
  path.join(process.cwd(), "apps", "web", "package.json"),
);
const { chromium } = requireFromWeb("@playwright/test");

const base = (process.env["QA_BASE"] ?? "http://127.0.0.1:4591").replace(/\/+$/, "");
const password = process.env["E2E_PASSWORD"] ?? "e2e-password-12345";
const personas = [
  "Impatient Double-Clicker",
  "Flaky Commuter",
  "Boundary Fuzzer",
  "Nosy Member",
  "Keyboard-Only User",
];
const persona = process.argv[2] ?? personas[0];
if (!personas.includes(persona)) {
  console.error(`unknown persona: ${persona}`);
  process.exit(2);
}
function positiveEnvInteger(raw, fallback) {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return fallback;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
const steps = Math.min(
  40,
  Math.max(30, positiveEnvInteger(process.env["QA_STEPS"], 40)),
);
const routes = [
  "/today",
  "/upcoming",
  "/inbox",
  "/lists",
  "/proposals",
  "/settings",
  "/trash",
  "/calendar",
];
const nosyRoutes = ["/settings", "/proposals", "/trash", "/install", "/assistant"];
const allowedStatuses = new Set([401, 403, 404, 409, 410, 412, 413, 428]);

function pick(values) {
  return values[Math.floor(Math.random() * values.length)];
}

function chooseAction(step) {
  if (step >= steps - 2) return { action: "finish" };
  const roll = Math.random();
  if (persona === "Impatient Double-Clicker") {
    if (roll < 0.55) return { action: "click", double: true };
    if (roll < 0.72) return { action: "press", key: "Enter" };
    if (roll < 0.88) return { action: "goto", route: pick(routes) };
    return { action: "click" };
  }
  if (persona === "Flaky Commuter") {
    if (roll < 0.34) return { action: "click", offline: true };
    if (roll < 0.54) return { action: "goto", route: pick(routes) };
    if (roll < 0.7) return { action: "press", key: "Enter" };
    if (roll < 0.84) return { action: "select" };
    return { action: "fill" };
  }
  if (persona === "Boundary Fuzzer") {
    if (roll < 0.48) return { action: "fill" };
    if (roll < 0.64) return { action: "press", key: pick(["Enter", "Escape", "Tab"]) };
    if (roll < 0.8) return { action: "select" };
    return { action: "goto", route: pick(routes) };
  }
  if (persona === "Nosy Member") {
    if (roll < 0.36) return { action: "goto", route: pick(nosyRoutes) };
    if (roll < 0.7) return { action: "click" };
    if (roll < 0.86) return { action: "press", key: pick(["Tab", "Enter"]) };
    return { action: "select" };
  }
  // Keyboard-Only User
  if (roll < 0.68) {
    return {
      action: "press",
      key: pick(["Tab", "Tab", "Tab", "Shift+Tab", "Enter", "Escape", "Space"]),
    };
  }
  if (roll < 0.86) return { action: "goto", route: pick(routes) };
  return { action: "press", key: "Enter" };
}

function fillValue() {
  if (persona === "Boundary Fuzzer") {
    return pick([
      "x".repeat(2_000),
      "   ",
      "<script>alert(1)</script>",
      "🔥".repeat(50),
      "-".repeat(20),
      "",
    ]);
  }
  if (persona === "Impatient Double-Clicker") return "ab";
  return "Chaos " + Math.random().toString(36).slice(2, 8);
}

const actions = [];
const consoleLog = [];
const networkLog = [];
const consoleErrors = [];
const pageErrors = [];
const serverErrors = [];
const unexpectedStatuses = [];
let offlineWindow = false;

function statusFromConsole(text) {
  const match = /status of (\d{3})/i.exec(text);
  return match ? Number.parseInt(match[1], 10) : null;
}

const browser = await chromium.launch();
const context = await browser.newContext();
await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
const page = await context.newPage();
page.on("console", (message) => {
  const text = message.text();
  consoleLog.push(`${message.type()}: ${text}`);
  if (message.type() !== "error") return;
  const status = statusFromConsole(text);
  if (status !== null && allowedStatuses.has(status)) return;
  if (offlineWindow && /net::ERR_/.test(text)) return;
  consoleErrors.push(`${text} (${message.location().url})`);
});
page.on("pageerror", (error) => {
  pageErrors.push(error.message);
  consoleLog.push(`pageerror: ${error.message}`);
});
page.on("requestfailed", (request) =>
  networkLog.push(`${request.method()} ${request.url()} failed`),
);
page.on("response", (response) => {
  const status = response.status();
  if (status >= 500) {
    serverErrors.push(`${status} ${response.url()}`);
  } else if (status >= 400 && !allowedStatuses.has(status)) {
    unexpectedStatuses.push(`${status} ${response.url()}`);
  }
  if (status >= 400) networkLog.push(`${status} ${response.url()}`);
});

async function toggleOffline(run) {
  offlineWindow = true;
  try {
    await run();
  } finally {
    try {
      await context.setOffline(false);
    } catch {
      // ignore
    }
    await page.waitForTimeout(150);
    offlineWindow = false;
  }
}

try {
  const setup = await page.request.get(`${base}/api/setup/status`);
  if (setup.ok()) {
    const status = await setup.json();
    if (status.setupRequired) {
      const created = await page.request.post(`${base}/api/setup`, {
        data: { password, timezone: "UTC" },
      });
      if (created.status() !== 201 && created.status() !== 409) {
        throw new Error(`setup failed: ${created.status()}`);
      }
    }
  }

  await page.goto(`${base}/login`, { waitUntil: "domcontentloaded" });
  const passwordInput = page.locator("#login-password");
  if (await passwordInput.isVisible().catch(() => false)) {
    await passwordInput.fill(password);
    await page.keyboard.press("Enter");
    await page
      .getByRole("heading", { level: 1, name: "Today" })
      .waitFor({ timeout: 15_000 });
  } else {
    await page.waitForTimeout(300);
  }

  if (persona === "Nosy Member") {
    // The persona must actually be a member, not the owner with a different
    // label. Create one through the owner UI session, sign in as that member,
    // then probe owner-only surfaces.
    const provision = await page.evaluate(async (ownerPassword) => {
      const step = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: ownerPassword }),
      });
      if (!step.ok) return { step: step.status, user: 0 };
      const user = await fetch("/api/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: "qa-member",
          password: ownerPassword,
          timezone: "UTC",
        }),
      });
      return { step: step.status, user: user.status };
    }, password);
    if (
      provision.step !== 200 ||
      (provision.user !== 201 && provision.user !== 409)
    ) {
      throw new Error(
        `could not provision member: step=${provision.step} user=${provision.user}`,
      );
    }
    await page.evaluate(async () => {
      await fetch("/api/logout", { method: "POST" });
    });
    await page.goto(`${base}/login`, { waitUntil: "domcontentloaded" });
    await page.locator("#login-username").fill("qa-member");
    await page.locator("#login-password").fill(password);
    await page.keyboard.press("Enter");
    await page
      .getByRole("heading", { level: 1, name: "Today" })
      .waitFor({ timeout: 15_000 });

    const probes = await page.evaluate(async () => {
      const paths = [
        "/api/mcp/status",
        "/api/backup/runs",
        "/api/diagnostics",
        "/api/users",
      ];
      return Promise.all(
        paths.map(async (path) => ({
          path,
          status: (await fetch(path)).status,
        })),
      );
    });
    for (const probe of probes) {
      if (probe.status !== 403) {
        throw new Error(
          `member probe ${probe.path} returned ${probe.status}, expected 403`,
        );
      }
    }
    const memberSettings = await page.evaluate(async () =>
      (await fetch("/api/settings")).json(),
    );
    if ("mcp.enabled" in memberSettings.settings) {
      throw new Error("member settings leaked mcp.enabled");
    }
  }

  for (let step = 0; step < steps; step += 1) {
    const choice = chooseAction(step);
    actions.push({ step, ...choice });
    if (choice.action === "finish") break;
    if (choice.action === "goto") {
      await page.goto(`${base}${choice.route}`, { waitUntil: "domcontentloaded" });
      continue;
    }
    if (choice.action === "press") {
      await page.keyboard.press(choice.key);
      continue;
    }
    const selector =
      choice.action === "fill"
        ? "input:visible, textarea:visible"
        : choice.action === "select"
          ? "select:visible"
          : "button:visible, a:visible, [role=button]:visible";
    const candidates = page.locator(selector);
    const count = await candidates.count();
    if (count === 0) continue;
    const target = candidates.nth(Math.floor(Math.random() * count));
    if (choice.action === "fill") {
      await target.fill(fillValue()).catch(() => {});
    } else if (choice.action === "select") {
      const options = target.locator("option");
      const optionCount = await options.count();
      if (optionCount > 1) {
        await target.selectOption({ index: 1 }).catch(() => {});
      }
    } else if (choice.double) {
      await target.dblclick({ timeout: 2_000 }).catch(() => {});
    } else if (choice.offline) {
      await toggleOffline(async () => {
        await context.setOffline(true);
        await target.click({ timeout: 2_000 }).catch(() => {});
      });
    } else {
      await target.click({ timeout: 2_000 }).catch(() => {});
    }
  }

  await page.waitForTimeout(300);
  const issues = [
    ...consoleErrors.map((text) => `console: ${text}`),
    ...pageErrors.map((text) => `pageerror: ${text}`),
    ...serverErrors.map((text) => `5xx: ${text}`),
    ...unexpectedStatuses.map((text) => `4xx: ${text}`),
  ];
  if (issues.length > 0) {
    throw new Error(issues.join("\n"));
  }
} catch (error) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-qa-"));
  await page.screenshot({ path: path.join(outDir, "failure.png") }).catch(() => {});
  const aria = await page.locator("body").ariaSnapshot().catch(() => "");
  fs.writeFileSync(path.join(outDir, "aria.txt"), aria);
  fs.writeFileSync(path.join(outDir, "actions.json"), JSON.stringify(actions, null, 2));
  fs.writeFileSync(
    path.join(outDir, "console.log"),
    consoleLog.join("\n"),
  );
  fs.writeFileSync(
    path.join(outDir, "network.log"),
    networkLog.join("\n"),
  );
  await context.tracing.stop({ path: path.join(outDir, "trace.zip") }).catch(() => {});
  console.error(`QA failure saved to ${outDir}`);
  console.error(error instanceof Error ? error.message : error);
  await browser.close();
  process.exit(1);
}

await context.tracing.stop().catch(() => {});
await browser.close();
console.log(
  `qa-explore: ${persona} finished ${actions.length} steps; no failure artifact written`,
);
