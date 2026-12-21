// Desktop keyboard contracts for the right rail panels: APG tablist manual
// activation, inspector Escape focus restore, and MiniCalendar grid arrows.
// The harness has no clock control, so the MiniCalendar month-boundary case
// focuses the last in-month day of the displayed grid directly instead of
// seeding a date near month end.
import { expect, test } from "./fixtures";
import { ensureAuth } from "./auth";

function addDaysToKey(key: string, days: number): string {
  const [year, month, day] = key.split("-").map(Number);
  const date = new Date(Date.UTC(year!, month! - 1, day! + days));
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(
    date.getUTCDate(),
  )}`;
}

function monthEndKey(key: string): string {
  const [year, month] = key.split("-").map(Number);
  // Day 0 of the next month (index month, 1-based source month) is this
  // month's last day.
  const date = new Date(Date.UTC(year!, month!, 0));
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(
    date.getUTCDate(),
  )}`;
}

async function openCalendarRail(page: import("@playwright/test").Page) {
  // /today arrives with the rail collapsed on desktop; the single TopBar
  // panel toggle (aria-label "Contextual panel") opens it on the Calendar tab.
  await page
    .getByRole("button", { name: "Contextual panel", exact: true })
    .click();
  await expect(page.locator("#rail-panel-calendar")).toBeVisible({
    timeout: 15_000,
  });
}

test("keyboard panels: rail tab ArrowRight moves focus without activating, Enter activates", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop rail tabs");
  await ensureAuth(page);
  await page.goto("/today");
  await openCalendarRail(page);

  const calendarTab = page.getByRole("tab", { name: "Calendar", exact: true });
  const hermesTab = page.getByRole("tab", { name: "Hermes", exact: true });
  await expect(calendarTab).toHaveAttribute("aria-selected", "true");
  await expect(hermesTab).toHaveAttribute("aria-selected", "false");
  await expect(page.locator("#rail-panel-calendar")).toBeVisible();
  await expect(page.locator("#rail-panel-hermes")).toHaveCount(0);

  await calendarTab.focus();
  await expect(calendarTab).toBeFocused();
  await page.keyboard.press("ArrowRight");

  // Manual activation: focus moved, selection and panel did not.
  await expect(hermesTab).toBeFocused();
  await expect(calendarTab).toHaveAttribute("aria-selected", "true");
  await expect(hermesTab).toHaveAttribute("aria-selected", "false");
  await expect(page.locator("#rail-panel-calendar")).toBeVisible();
  await expect(page.locator("#rail-panel-hermes")).toHaveCount(0);

  await page.keyboard.press("Enter");

  await expect(page.locator("#rail-panel-hermes")).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.locator("#rail-panel-calendar")).toHaveCount(0);
  await expect(hermesTab).toHaveAttribute("aria-selected", "true");
  await expect(calendarTab).toHaveAttribute("aria-selected", "false");
});

test("keyboard panels: Enter on a task row opens the inspector, Escape restores focus to the title button", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop inspector rail");
  await ensureAuth(page);

  const title = `Keyboard inspector target ${Date.now()}`;
  const seeded = await page.evaluate(async (taskTitle) => {
    const response = await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: taskTitle,
        dueAt: new Date().toISOString(),
      }),
    });
    return response.status;
  }, title);
  expect(seeded).toBe(201);

  await page.goto("/today");
  const titleButton = page.getByRole("button", { name: title, exact: true });
  await expect(titleButton).toBeVisible();
  await titleButton.focus();
  await expect(titleButton).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(page.locator("#rail-panel-task")).toBeVisible({ timeout: 15_000 });
  await expect(
    page.getByRole("tab", { name: "Inspector", exact: true }),
  ).toHaveAttribute("aria-selected", "true");

  // Wait until focus has actually moved inside the inspector panel, so
  // Escape exercises the panel-restore path rather than the row staying
  // focused by default.
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const active = document.activeElement;
          const panel = document.querySelector("#rail-panel-task");
          return Boolean(
            active &&
              active !== document.body &&
              panel &&
              panel.contains(active),
          );
        }),
      { message: "focus should move inside the inspector panel" },
    )
    .toBe(true);

  await page.keyboard.press("Escape");

  await expect(page.locator("#rail-panel-task")).toHaveCount(0);
  await expect(titleButton).toBeFocused();
  const active = await page.evaluate(() => {
    const el = document.activeElement;
    return {
      text: el?.textContent?.trim() ?? "",
      inTaskRow: Boolean(el?.closest("[data-task-id]")),
    };
  });
  expect(active.inTaskRow).toBe(true);
  expect(active.text).toBe(title);
});

test("keyboard panels: MiniCalendar arrows move within the week, by a week, and across the month boundary", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop mini calendar");
  await ensureAuth(page);
  await page.goto("/today");
  await openCalendarRail(page);

  const calendarGroup = page
    .locator("#rail-panel-calendar")
    .getByRole("group", { name: "Calendar" });
  await expect(calendarGroup).toBeVisible();
  const todayButton =
    calendarGroup.locator('button[data-date-key][aria-current="date"]');
  await expect(todayButton).toBeVisible();
  const todayKey = await todayButton.getAttribute("data-date-key");
  expect(todayKey).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  const activeInfo = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      return {
        key: el?.getAttribute("data-date-key"),
        inGroup: Boolean(
          el?.closest('[role="group"][aria-label="Calendar"]'),
        ),
        isMain:
          el instanceof HTMLElement &&
          (el.tagName === "MAIN" || el.id === "main"),
      };
    });
  const expectActiveKey = async (expectedKey: string) => {
    await expect
      .poll(async () => (await activeInfo()).key, {
        message: `active day should become ${expectedKey}`,
      })
      .toBe(expectedKey);
    const info = await activeInfo();
    expect(
      info.inGroup,
      `active day ${expectedKey} should be inside the group`,
    ).toBe(true);
    expect(info.isMain, "focus must never land on <main>").toBe(false);
  };

  await todayButton.focus();
  await expect(todayButton).toBeFocused();

  // Within-week move: one day right.
  const afterRight = addDaysToKey(todayKey!, 1);
  await page.keyboard.press("ArrowRight");
  await expectActiveKey(afterRight);

  // Week move: one week down from there.
  const afterDown = addDaysToKey(afterRight, 7);
  await page.keyboard.press("ArrowDown");
  await expectActiveKey(afterDown);

  // Month boundary: ArrowRight from the last in-month day of the
  // displayed month lands on the first day of the next month.
  const boundaryFrom = monthEndKey(todayKey!);
  const boundaryButton = calendarGroup.locator(
    `button[data-date-key="${boundaryFrom}"]`,
  );
  await expect(boundaryButton).toBeVisible();
  await boundaryButton.focus();
  await expectActiveKey(boundaryFrom);
  const acrossBoundary = addDaysToKey(boundaryFrom, 1);
  expect(acrossBoundary.slice(0, 7)).not.toBe(boundaryFrom.slice(0, 7));
  await page.keyboard.press("ArrowRight");
  await expectActiveKey(acrossBoundary);
});
