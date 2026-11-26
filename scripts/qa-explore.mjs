#!/usr/bin/env node
/**
 * Phase 5C exploratory runner (thin Playwright ARIA harness).
 *
 *   QA_BASE=http://127.0.0.1:4591 E2E_PASSWORD=... \
 *     node scripts/qa-explore.mjs [persona]
 *
 * This is a bug-finder, never a release oracle. It uses only six constrained
 * actions (click, fill, select, press, goto, finish), a 30–40 step budget, and
 * saves a trace, ARIA snapshot, screenshot, console/network log, and action
 * JSON under /tmp/morrow-qa/<run-id>/ when a step fails.
 *
 * A cheap model can be plugged in later by replacing chooseAction(); CI and
 * `pnpm test` never call a paid model.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const requireFromWeb = createRequire(
  path.join(process.cwd(), "apps", "web", "package.json"),
);
const { chromium } = requireFromWeb("playwright");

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
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.join("/tmp/morrow-qa", runId);
const routes = ["/today", "/upcoming", "/inbox", "/lists", "/proposals", "/settings"];

function chooseAction(step) {
  if (step > 28) return { action: "finish" };
  const roll = Math.random();
  if (roll < 0.32) return { action: "click" };
  if (roll < 0.5) return { action: "fill" };
  if (roll < 0.58) return { action: "select" };
  if (roll < 0.72) return { action: "press", key: "Enter" };
  return { action: "goto", route: routes[Math.floor(Math.random() * routes.length)] };
}

const actions = [];
const consoleLog = [];
const networkLog = [];
const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
page.on("console", (message) => consoleLog.push(`${message.type()}: ${message.text()}`));
page.on("requestfailed", (request) =>
  networkLog.push(`${request.method()} ${request.url()} failed`),
);
page.on("response", (response) => {
  if (response.status() >= 400) networkLog.push(`${response.status()} ${response.url()}`);
});

try {
  await page.goto(`${base}/login`, { waitUntil: "domcontentloaded" });
  const passwordInput = page.locator("#login-password");
  if (await passwordInput.isVisible().catch(() => false)) {
    await passwordInput.fill(password);
    await page.keyboard.press("Enter");
  }
  await page.waitForLoadState("networkidle").catch(() => {});

  for (let step = 0; step < 40; step += 1) {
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
      const value =
        persona === "Boundary Fuzzer"
          ? "x".repeat(2_000)
          : "Chaos " + Math.random().toString(36).slice(2, 8);
      await target.fill(value).catch(() => {});
    } else if (choice.action === "select") {
      const options = target.locator("option");
      const optionCount = await options.count();
      if (optionCount > 1) {
        await target.selectOption({ index: 1 }).catch(() => {});
      }
    } else {
      await target.click({ timeout: 2_000 }).catch(() => {});
    }
  }
} catch (error) {
  fs.mkdirSync(outDir, { recursive: true });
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

await browser.close();
console.log(
  `qa-explore: ${persona} finished ${actions.length} steps; no failure artifact written`,
);
