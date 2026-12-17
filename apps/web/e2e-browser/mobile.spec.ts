import { expect, expectApiUiTaskParity, test } from "./fixtures";
import { ensureAuth } from "./auth";

test.use({ viewport: { width: 390, height: 844 } });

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
  await expectApiUiTaskParity(page, taskId);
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

  // Bottom tabs (Today/Upcoming/Lists/Inbox) + capture FAB.
  const primaryNav = page.getByRole("navigation", { name: "Primary" });
  await expect(primaryNav.getByRole("link", { name: "Today" })).toBeVisible();
  await expect(primaryNav.getByRole("link", { name: "Upcoming" })).toBeVisible();
  await expect(primaryNav.getByRole("link", { name: "Lists" })).toBeVisible();
  await expect(primaryNav.getByRole("link", { name: "Inbox" })).toBeVisible();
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

test("mobile 390px: row Actions snooze items stay in viewport and snooze applies", async ({
  page,
}, testInfo) => {
  // This file already drives the mobile TaskRow Actions button at 390px
  // (seeded task + "Actions for ..." locator + FAB geometry above), so the
  // snooze-geometry case lives here rather than duplicating that setup in
  // polish.spec.ts.
  test.skip(testInfo.project.name !== "mobile", "mobile row actions menu");
  await ensureAuth(page);

  const taskId = "01900000-0000-7000-8000-00000000a1b3";
  const seeded = await page.evaluate(async (id) => {
    const response = await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id,
        title: "Mobile QA snooze geometry target",
        dueAt: new Date().toISOString(),
      }),
    });
    return response.status;
  }, taskId);
  expect(seeded).toBe(201);

  await page.goto("/today");
  const actions = page.getByRole("button", {
    name: "Actions for Mobile QA snooze geometry target",
  });
  await expect(actions).toBeVisible();
  await actions.click();

  // The snooze items are flattened into the root menu (no submenu that
  // opened off-screen at phone widths); each must sit fully inside the
  // 390px viewport horizontally.
  // Accessible names concatenate the label and time spans with no space
  // (e.g. "10 minutesSun 8:13 PM"), so anchor on the label prefix only.
  const snoozeItems = [
    ["10 minutes", page.getByRole("menuitem", { name: /^10 minutes/ })],
    ["1 hour", page.getByRole("menuitem", { name: /^1 hour/ })],
    [
      "Tomorrow, 9:00",
      page.getByRole("menuitem", { name: /^Tomorrow, 9:00/ }),
    ],
  ] as const;
  for (const [name, item] of snoozeItems) {
    await expect(item).toBeVisible();
    const box = await item.boundingBox();
    expect(box, name).not.toBeNull();
    expect(box!.x, name).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width, name).toBeLessThanOrEqual(390);
  }

  const snoozeStartedAt = Date.now();
  await snoozeItems[1][1].tap();
  await expect(
    page.locator("[data-sonner-toast]", { hasText: "Snoozed." }).first(),
  ).toBeVisible();

  const task = await page.request.get(`/api/tasks/${taskId}`);
  expect(task.status()).toBe(200);
  // Raw API rows carry snake_case (snoozed_until); the web client
  // normalizes to snoozedUntil, but page.request sees the raw payload.
  const raw = (await task.json()) as {
    task?: { snoozedUntil?: string | null; snoozed_until?: string | null };
    snoozedUntil?: string | null;
    snoozed_until?: string | null;
  };
  const body = raw.task ?? raw;
  const snoozedUntil = body.snoozedUntil ?? body.snoozed_until;
  expect(snoozedUntil).toBeTruthy();
  expect(new Date(snoozedUntil!).getTime()).toBeGreaterThan(snoozeStartedAt);
});
