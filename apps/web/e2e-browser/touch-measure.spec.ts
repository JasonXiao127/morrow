// Touch-target size gate (mobile project, 390px coarse-pointer viewport,
// plus a desktop fine-pointer branch at the 24px floor).
//
// This was a temporary measurement harness that swallowed every failure into
// a JSON file. It is now a real assertion spec:
//
// - The mobile test runs only in the `mobile` Playwright project: every
//   measured control must be VISIBLE and have a bounding box at least 24px
//   wide and 44px tall. The 24px width floor is the WCAG 2.5.8 (AA)
//   minimum target size; the 44px height floor is the coarse-pointer
//   target asserted here. A missing/unmeasurable control fails loudly
//   instead of recording null.
// - The desktop test runs only in the `desktop` project with a
//   fine-pointer context (no touch emulation) and asserts the same
//   measured controls at the 24px height floor for mouse density; the
//   24px width floor is unchanged.
// - Controls narrower than 44px pass the width floor but are REPORTED
//   (console + test annotation) as sub-44 measurements for visibility.
//   The report keys off width only; height is asserted per branch above.
//
// Both branches share one measurement body so the control list cannot
// drift between pointer types.
import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "./fixtures";

const TASK_ID = "01900000-0000-7000-8000-00000000c012";
const TITLE = "Touch measure task alpha";

/** WCAG 2.5.8 AA width floor asserted in both branches. */
const MIN_WIDTH_PX = 24;
/** Coarse-pointer (mobile) height floor. */
const MOBILE_MIN_HEIGHT_PX = 44;
/** Fine-pointer (desktop) height floor. */
const DESKTOP_MIN_HEIGHT_PX = 24;
const REPORT_BELOW_PX = 44;

async function measureKeyControls(
  page: Page,
  testInfo: TestInfo,
  minHeightPx: number,
): Promise<void> {
  const sub44: string[] = [];
  const measure = async (
    name: string,
    locator: ReturnType<typeof page.locator>,
  ) => {
    const target = locator.first();
    await expect(target, `${name} should be visible`).toBeVisible({
      timeout: 10_000,
    });
    const box = await target.boundingBox();
    expect(box, `${name} should have a bounding box`).not.toBeNull();
    const { width, height } = box!;
    expect(
      width,
      `${name} width ${width}px is below the ${MIN_WIDTH_PX}px minimum`,
    ).toBeGreaterThanOrEqual(MIN_WIDTH_PX);
    expect(
      height,
      `${name} height ${height}px is below the ${minHeightPx}px minimum`,
    ).toBeGreaterThanOrEqual(minHeightPx);
    if (width < REPORT_BELOW_PX) {
      sub44.push(
        `${name} ${Math.round(width * 10) / 10}x${Math.round(height * 10) / 10}px`,
      );
    }
    return box!;
  };

  const { ensureAuth } = await import("./auth");
  await ensureAuth(page);

  await page.evaluate(
    async ([id, title]) => {
      const res = await fetch("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id,
          title,
          notes: "Measure note body text.",
          dueAt: new Date().toISOString(),
        }),
      });
      if (!res.ok) throw new Error(`seed ${res.status}: ${await res.text()}`);
    },
    [TASK_ID, TITLE] as const,
  );

  // --- Today: date eyebrow button, quick-add chips + Add, task title ---
  await page.goto("/today");
  await expect(page.getByRole("button", { name: TITLE, exact: true })).toBeVisible();
  await measure("todayDateButton", page.locator("button.serif.text-17"));
  await measure(
    "taskTitleButton",
    page.getByRole("button", { name: TITLE, exact: true }),
  );

  const quickInput = page.getByLabel("Quick add title");
  await quickInput.click();
  await expect(page.locator(".chip").first()).toBeVisible();
  const chipCount = await page.locator(".chip").count();
  expect(chipCount, "quick-add should show at least one chip").toBeGreaterThan(0);
  for (let i = 0; i < chipCount; i++) {
    await measure(`quickAddChip[${i}]`, page.locator(".chip").nth(i));
  }
  await measure(
    "quickAddAddButton",
    page.getByRole("button", { name: "Add", exact: true }),
  );

  // --- Upcoming segmented control ---
  await page.goto("/upcoming");
  await expect(page.locator(".segmented-item").first()).toBeVisible();
  await measure("segmentedItemFirst", page.locator(".segmented-item").first());

  // --- TaskDetail notes-header buttons (page variant) ---
  await page.goto(`/tasks/${TASK_ID}`);
  await expect(page.getByRole("button", { name: /extract tasks/i })).toBeVisible();
  await measure("notesExtract", page.getByRole("button", { name: /extract tasks/i }));
  await measure("notesAskHermes", page.getByRole("button", { name: /ask hermes/i }));
  await measure(
    "notesEditAdd",
    page.getByRole("button", { name: /^(edit|add) note$/i }),
  );

  // --- Rail tabs + mini-calendar prev/next (panel variant) ---
  await page.goto("/today");
  await expect(page.getByRole("button", { name: TITLE, exact: true })).toBeVisible();
  await page.getByRole("button", { name: TITLE, exact: true }).click();
  const tab = page.getByRole("tab", { name: /calendar/i }).first();
  await expect(tab).toBeVisible({ timeout: 10_000 });
  await measure("railTabCalendar(panel)", tab);
  await tab.click();
  const prevMonth = page.locator('[aria-label="Previous month"]').last();
  await expect(prevMonth).toBeVisible({ timeout: 10_000 });
  await measure("miniCalPrev(panel)", prevMonth);
  await measure(
    "miniCalNext(panel)",
    page.locator('[aria-label="Next month"]').last(),
  );
  await page.keyboard.press("Escape");

  // --- Toast: complete the task, measure Close + Undo ---
  await page.goto("/today");
  await expect(page.getByRole("button", { name: `Complete: ${TITLE}` })).toBeVisible();
  await page.getByRole("button", { name: `Complete: ${TITLE}` }).click();
  const closeBtn = page.locator("[data-sonner-toast] [data-close-button]");
  const undoBtn = page.locator("[data-sonner-toast] [data-button]");
  await expect(closeBtn.first()).toBeVisible({ timeout: 10_000 });
  await measure("toastClose", closeBtn.first());
  await measure("toastUndo", undoBtn.first());

  if (sub44.length > 0) {
    const description = `Width below 44px (passes the 24px AA floor; height asserted at ${minHeightPx}px): ${sub44.join(", ")}`;
    console.log(`TOUCH_TARGETS_SUB44 ${description}`);
    testInfo.annotations.push({ type: "sub-44px-targets", description });
  }
}

test.describe("mobile touch targets", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("key mobile controls meet the 24px width and 44px height minimums", async (
    { page },
    testInfo,
  ) => {
    test.skip(
      testInfo.project.name !== "mobile",
      "Touch-target sizes are asserted in the mobile project only.",
    );
    test.setTimeout(120_000);
    await measureKeyControls(page, testInfo, MOBILE_MIN_HEIGHT_PX);
  });
});

test.describe("desktop fine-pointer targets", () => {
  test.use({ viewport: { width: 1280, height: 800 }, hasTouch: false });

  test("key desktop controls meet the 24px width and 24px height minimums", async (
    { page },
    testInfo,
  ) => {
    test.skip(
      testInfo.project.name !== "desktop",
      "Fine-pointer target sizes are asserted in the desktop project only.",
    );
    test.setTimeout(120_000);
    await measureKeyControls(page, testInfo, DESKTOP_MIN_HEIGHT_PX);
  });
});
