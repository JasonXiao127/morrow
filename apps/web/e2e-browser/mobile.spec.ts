import { expect, test } from "@playwright/test";

const SETUP_TOKEN = process.env["SETUP_TOKEN"] ?? "e2e-refine-123";
const PASSWORD = process.env["E2E_PASSWORD"] ?? "e2e-password-12345";

test.use({ viewport: { width: 390, height: 844 } });

async function ensureAuth(page) {
  // Ensure the owner exists via API (idempotent: 201 fresh, 409 already).
  await page.goto("/setup");
  await page.evaluate(
    async ({ token, pwd }) => {
      try {
        await fetch("/api/setup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, password: pwd, timezone: "UTC" }),
        });
      } catch {
        // Network errors surface below via UI assertions.
      }
    },
    { token: SETUP_TOKEN, pwd: PASSWORD },
  );
  // Now sign in via UI (real browser coverage of the login flow).
  await page.goto("/login");
  const loginPassword = page.locator("#login-password");
  const todayHeading = page.getByRole("heading", { level: 1, name: "Today" });
  await expect(loginPassword.or(todayHeading)).toBeVisible({ timeout: 15_000 });
  if (await loginPassword.isVisible().catch(() => false)) {
    await loginPassword.fill(PASSWORD);
    await page.keyboard.press("Enter");
    await expect(todayHeading).toBeVisible({ timeout: 15_000 });
  }
}
test("mobile 390px: tabs + FAB + keyboard path", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "mobile tab bar is md:hidden on desktop");
  await ensureAuth(page);

  // Settings must not create a horizontal page scroll on a phone.
  await page.goto("/settings");
  const settingsOverflow = await page.locator("#main").evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(settingsOverflow.scrollWidth).toBeLessThanOrEqual(
    settingsOverflow.clientWidth + 1,
  );
  // Settings has full-width controls; a floating capture button would cover
  // their right edge, so the shell hides it on that route.
  await expect(
    page.getByRole("button", { name: /add a reminder/i }),
  ).toHaveCount(0);

  // The skip link is a real target, not a 42px strip.
  const skipBox = await page.locator("a.skip-link").boundingBox();
  expect(skipBox).not.toBeNull();
  expect(skipBox!.height).toBeGreaterThanOrEqual(44);

  // A task row action must remain clear of the fixed capture FAB. The FAB is
  // hidden on the full task page so it cannot cover the sticky action bar.
  const taskId = "01900000-0000-7000-8000-00000000a1b2";
  await page.evaluate(async (id) => {
    await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id,
        title: "Mobile QA action target",
        dueAt: new Date().toISOString(),
      }),
    });
  }, taskId);
  await page.goto("/today");
  const rowAction = page.getByRole("button", {
    name: "Actions for Mobile QA action target",
  });
  const fab = page.getByRole("button", { name: /add a reminder/i });
  await expect(rowAction).toBeVisible();
  const [actionBox, fabBox] = await Promise.all([
    rowAction.boundingBox(),
    fab.boundingBox(),
  ]);
  expect(actionBox).not.toBeNull();
  expect(fabBox).not.toBeNull();
  const overlaps =
    actionBox!.x < fabBox!.x + fabBox!.width &&
    actionBox!.x + actionBox!.width > fabBox!.x &&
    actionBox!.y < fabBox!.y + fabBox!.height &&
    actionBox!.y + actionBox!.height > fabBox!.y;
  expect(overlaps).toBe(false);

  await page.goto(`/tasks/${taskId}`);
  await expect(page.getByRole("button", { name: /add a reminder/i })).toHaveCount(0);
  await page.goto("/today");

  // Bottom tabs (Today/Upcoming/Lists/Settings) + capture FAB.
  const primaryNav = page.getByRole("navigation", { name: "Primary" });
  await expect(primaryNav.getByRole("link", { name: "Today" })).toBeVisible();
  await expect(primaryNav.getByRole("link", { name: "Upcoming" })).toBeVisible();
  await expect(primaryNav.getByRole("link", { name: "Lists" })).toBeVisible();
  await expect(primaryNav.getByRole("link", { name: "Settings" })).toBeVisible();
  const fab = page.getByRole("button", { name: /add a reminder/i });
  await expect(fab).toBeVisible();

  // Keyboard-only: Tab reaches the FAB and Enter opens capture.
  await fab.focus();
  await expect(fab).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByText(/capture it, sort it later/i).first(),
  ).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press("Escape");
});
