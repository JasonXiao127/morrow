import { E2E_PASSWORD, expect } from "./fixtures";

/**
 * Provision the worker server if needed, then sign in through the real UI.
 * Checking /api/setup/status first avoids an intentional 409 on every test,
 * which Chromium otherwise reports as a console error.
 */
export async function ensureAuth(page): Promise<void> {
  const status = await page.request.get("/api/setup/status");
  expect(status.ok()).toBe(true);
  const body = (await status.json()) as { setupRequired?: boolean };
  if (body.setupRequired) {
    const setup = await page.request.post("/api/setup", {
      data: { password: E2E_PASSWORD, timezone: "UTC" },
    });
    expect(setup.status()).toBe(201);
  }

  await page.goto("/login");
  const loginPassword = page.locator("#login-password");
  const todayHeading = page.getByRole("heading", { level: 1, name: "Today" });
  await expect(loginPassword.or(todayHeading)).toBeVisible({ timeout: 15_000 });
  if (await loginPassword.isVisible().catch(() => false)) {
    await loginPassword.fill(E2E_PASSWORD);
    await page.keyboard.press("Enter");
    await expect(todayHeading).toBeVisible({ timeout: 15_000 });
  }
}
