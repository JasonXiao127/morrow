import { expect, freshTest as test } from "./fixtures";

// Uses the `freshTest` fixture: a dedicated zero-user server with a fresh temp
// database. The other packs use `test`, whose worker server already has an
// owner.
test.describe("first run", () => {
  test("a zero-user instance opens setup, not login or session-expired", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "desktop-only gate");

    const status = await page.request.get("/api/setup/status");
    expect(status.ok()).toBe(true);
    expect(await status.json()).toMatchObject({
      setupRequired: true,
      tokenRequired: false,
    });

    await page.goto("/");
    await expect(page).toHaveURL(/\/setup$/);
    await expect(
      page.getByRole("heading", { name: "Make this place yours." }),
    ).toBeVisible();
    // Open first run: no token archaeology, just the owner account.
    await expect(page.locator("#setup-password")).toBeVisible();
    await expect(page.locator("#setup-token")).toHaveCount(0);

    // /login must not strand a first-run visitor either.
    await page.goto("/login");
    await expect(page).toHaveURL(/\/setup$/);

    // A token-prefill link must not leave the bootstrap secret in the address
    // bar or browser history.
    await page.goto("/setup?token=super-secret-setup-token");
    await expect(page.locator("#setup-password")).toBeVisible();
    expect(new URL(page.url()).searchParams.has("token")).toBe(false);
  });
});
