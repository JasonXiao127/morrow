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
    // Subpixel transforms can report 43.9999px for a 44px CSS target; round
    // to hundredths so only genuine undersized targets fail.
    const roundedWidth = Math.round(width * 100) / 100;
    const roundedHeight = Math.round(height * 100) / 100;
    expect(
      roundedWidth,
      `${name} width ${roundedWidth}px is below the ${MIN_WIDTH_PX}px minimum`,
    ).toBeGreaterThanOrEqual(MIN_WIDTH_PX);
    expect(
      roundedHeight,
      `${name} height ${roundedHeight}px is below the ${minHeightPx}px minimum`,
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
  await measure("todayDateButton", page.locator("button.today-date-btn"));
  await measure(
    "taskTitleButton",
    page.getByRole("button", { name: TITLE, exact: true }),
  );

  const quickInput = page.getByLabel("Quick add title");
  await quickInput.click();
  const quickChips = page.locator('form[aria-label="Quick add"] .chip');
  await expect(quickChips.first()).toBeVisible();
  const chipCount = await quickChips.count();
  expect(chipCount, "quick-add should show at least one chip").toBeGreaterThan(0);
  for (let i = 0; i < chipCount; i++) {
    await measure(`quickAddChip[${i}]`, quickChips.nth(i));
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
  await measure(
    "miniCalDay(panel)",
    page.locator("button[data-date-key]").first(),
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

type Box = { x: number; y: number; width: number; height: number };

function boxesOverlap(a: Box, b: Box): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

async function visibleBoxes(
  page: Page,
  selector: string,
): Promise<Box[]> {
  return page.locator(selector).evaluateAll((elements) =>
    elements.flatMap((element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        Number(style.opacity) === 0 ||
        rect.width === 0 ||
        rect.height === 0
      ) {
        return [];
      }
      return [
        {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
        },
      ];
    }),
  );
}

async function expectSingleToastClearOf(
  page: Page,
  closeControl: ReturnType<Page["locator"]>,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const closeBox = await closeControl.boundingBox();
        const toasts = await visibleBoxes(page, "[data-sonner-toast]");
        if (!closeBox || toasts.length !== 1) return false;
        const badgeBoxes = await visibleBoxes(
          page,
          "[data-sonner-toast] [data-close-button]",
        );
        const topVar = await page.evaluate(() =>
          document.documentElement.style
            .getPropertyValue("--morrow-dialog-toast-top")
            .trim(),
        );
        const topPx = Number.parseFloat(topVar);
        const expectedTop = closeBox.y + closeBox.height + 24;
        if (!Number.isFinite(topPx) || Math.abs(topPx - expectedTop) > 1.5) {
          return false;
        }
        const toast = toasts[0]!;
        if (toast.y < closeBox.y + closeBox.height) return false;
        if (boxesOverlap(toast, closeBox)) return false;
        return badgeBoxes.every((badge) => !boxesOverlap(badge, closeBox));
      },
      { timeout: 5000, intervals: [50, 100, 150] },
    )
    .toBe(true);
}

async function expectToastOffsetCleared(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() =>
        document.documentElement.style.getPropertyValue(
          "--morrow-dialog-toast-top",
        ),
      ),
    )
    .toBe("");
}

async function expectVisibleToasts(page: Page, count: number): Promise<void> {
  await expect
    .poll(async () => (await visibleBoxes(page, "[data-sonner-toast]")).length)
    .toBe(count);
}

test.describe("mobile hover-only actions reachable on touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("sidebar list actions and Upcoming day add are visible 44px targets", async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "mobile",
      "Hover-only controls are asserted on touch in the mobile project only.",
    );
    test.setTimeout(120_000);
    const { ensureAuth } = await import("./auth");
    await ensureAuth(page);

    const listName = "Touch measure list";
    const upcomingTitle = "Touch measure upcoming";

    await page.goto("/today");
    await expect(
      page.getByRole("heading", { level: 1, name: "Today" }),
    ).toBeVisible();
    // Create the list through the UI so bootstrap/cache invalidation runs.
    await page.getByRole("button", { name: "Open navigation" }).click();
    await page.getByRole("button", { name: "New list" }).click();
    await page.getByLabel("Name", { exact: true }).fill(listName);
    await page.getByRole("button", { name: "Add list" }).click();

    const sidebarAction = page.getByRole("button", {
      name: `Sidebar actions for ${listName}`,
    });
    await expect(sidebarAction).toBeVisible({ timeout: 15_000 });
    await expect(sidebarAction).toHaveCSS("opacity", "1");
    const sidebarBox = await sidebarAction.boundingBox();
    expect(sidebarBox, "sidebar list action box").not.toBeNull();
    expect(sidebarBox!.width).toBeGreaterThanOrEqual(MOBILE_MIN_HEIGHT_PX);
    expect(sidebarBox!.height).toBeGreaterThanOrEqual(MOBILE_MIN_HEIGHT_PX);
    await page.getByRole("button", { name: "Close navigation" }).click();

    await page.goto("/upcoming");
    await expect(
      page.getByRole("heading", { level: 1, name: "Upcoming" }),
    ).toBeVisible();
    // Add a dated reminder through the page composer; "tomorrow" lands in
    // the upcoming bucket without depending on a stale cached bootstrap.
    await page.getByLabel("Quick add title").fill(`${upcomingTitle} tomorrow`);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByText(upcomingTitle).first()).toBeVisible({
      timeout: 15_000,
    });
    const dayAdd = page
      .getByRole("button", { name: /^Add a reminder for / })
      .first();
    await expect(dayAdd).toBeVisible();
    await expect(dayAdd).toHaveCSS("opacity", "1");
    const dayBox = await dayAdd.boundingBox();
    expect(dayBox, "Upcoming day add box").not.toBeNull();
    expect(dayBox!.width).toBeGreaterThanOrEqual(MOBILE_MIN_HEIGHT_PX);
    expect(dayBox!.height).toBeGreaterThanOrEqual(MOBILE_MIN_HEIGHT_PX);
  });
});

test.describe("tablet coarse-pointer hover-only actions reachable at md+", () => {
  test.use({ viewport: { width: 768, height: 1024 }, hasTouch: true });

  test("sidebar list actions and Upcoming day add stay visible 44px targets at 768px", async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "mobile",
      "Tablet touch media is asserted in the mobile project only.",
    );
    test.setTimeout(120_000);
    const { ensureAuth } = await import("./auth");
    await ensureAuth(page);

    const coarse = await page.evaluate(
      () =>
        window.matchMedia("(pointer: coarse)").matches ||
        window.matchMedia("(hover: none)").matches ||
        window.matchMedia("(any-pointer: coarse)").matches,
    );
    expect(coarse, "tablet emulation should be coarse/touch").toBe(true);

    await page.goto("/today");
    await expect(
      page.getByRole("heading", { level: 1, name: "Today" }),
    ).toBeVisible();
    const listName = "Tablet touch list";
    const upcomingTitle = "Tablet touch upcoming";
    // Below the 1180px desktop-layout breakpoint the navigation lives in
    // the SlideOver drawer, whose Sidebar is full-width and still gets the
    // md+ Tailwind opacity/size classes.
    await page.getByRole("button", { name: "Open navigation" }).click();
    await page.getByRole("button", { name: "New list" }).click();
    await page.getByLabel("Name", { exact: true }).fill(listName);
    await page.getByRole("button", { name: "Add list" }).click();
    const sidebarAction = page.getByRole("button", {
      name: `Sidebar actions for ${listName}`,
    });
    await expect(sidebarAction).toBeVisible({ timeout: 15_000 });
    await expect(sidebarAction).toHaveCSS("opacity", "1");
    const sidebarBox = await sidebarAction.boundingBox();
    expect(sidebarBox, "tablet sidebar list action box").not.toBeNull();
    expect(sidebarBox!.width).toBeGreaterThanOrEqual(MOBILE_MIN_HEIGHT_PX);
    expect(sidebarBox!.height).toBeGreaterThanOrEqual(MOBILE_MIN_HEIGHT_PX);
    await page.getByRole("button", { name: "Close navigation" }).click();

    await page.goto("/upcoming");
    await expect(
      page.getByRole("heading", { level: 1, name: "Upcoming" }),
    ).toBeVisible();
    await page.getByLabel("Quick add title").fill(`${upcomingTitle} tomorrow`);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByText(upcomingTitle).first()).toBeVisible({
      timeout: 15_000,
    });
    const dayAdd = page
      .getByRole("button", { name: /^Add a reminder for / })
      .first();
    await expect(dayAdd).toBeVisible();
    await expect(dayAdd).toHaveCSS("opacity", "1");
    const dayBox = await dayAdd.boundingBox();
    expect(dayBox, "tablet Upcoming day add box").not.toBeNull();
    expect(dayBox!.width).toBeGreaterThanOrEqual(MOBILE_MIN_HEIGHT_PX);
    expect(dayBox!.height).toBeGreaterThanOrEqual(MOBILE_MIN_HEIGHT_PX);
  });
});

test.describe("mobile toast geometry over open sheets", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("persistent/expanded toasts stay clear of sheet, bottom-sheet, and nav-drawer close buttons", async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "mobile",
      "Toast-over-sheet geometry is asserted in the mobile project only.",
    );
    test.setTimeout(120_000);
    const { ensureAuth } = await import("./auth");
    await ensureAuth(page);

    const title = "Toast geometry target";
    const taskId = "01900000-0000-7000-8000-00000000c014";
    const seeded = await page.evaluate(
      async ({ id, text }) => {
        const res = await fetch("/api/tasks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, title: text, dueAt: new Date().toISOString() }),
        });
        return res.status;
      },
      { id: taskId, text: title },
    );
    expect(seeded).toBe(201);

    await page.goto("/today");
    await expect(
      page.getByRole("button", { name: title, exact: true }),
    ).toBeVisible({ timeout: 15_000 });

    // Queue three persistent "new version" toasts (Infinity duration); with
    // Sonner's `expand` prop all three would otherwise paint fully stacked.
    await page.evaluate(() => {
      for (let index = 0; index < 3; index += 1) {
        window.dispatchEvent(
          new CustomEvent("morrow:sw-update", {
            detail: { registration: {} },
          }),
        );
      }
    });
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(3);

    // Full-height capture sheet: top toaster must be pushed below its header.
    await page
      .getByRole("button", { name: "Add a reminder", exact: true })
      .click();
    const captureClose = page.getByRole("button", { name: "Close capture" });
    await expect(captureClose).toBeVisible();
    await expect(
      page.locator(".sheet-content[data-state='open']"),
    ).toBeVisible();
    await expectSingleToastClearOf(page, captureClose);
    await captureClose.click();
    await expect(
      page.locator('[role="dialog"][data-state="open"]'),
    ).toHaveCount(0);
    await expectToastOffsetCleared(page);
    await expectVisibleToasts(page, 3);

    // BottomSheet sits directly below the 12px top slot: the single-front
    // cap keeps a 3-toast stack from marching down over its close button.
    await page.getByRole("button", { name: title, exact: true }).click();
    const panelClose = page.getByRole("button", { name: "Close task details" });
    await expect(panelClose).toBeVisible({ timeout: 15_000 });
    await expectSingleToastClearOf(page, panelClose);
    await panelClose.click();
    await expect(
      page.locator('[role="dialog"][data-state="open"]'),
    ).toHaveCount(0);
    await expectToastOffsetCleared(page);
    await expectVisibleToasts(page, 3);

    // Mobile navigation drawer (SlideOver) also gets the offset below its
    // header close button while the toaster is at the top.
    await page.getByRole("button", { name: "Open navigation" }).click();
    const navClose = page.getByRole("button", { name: "Close navigation" });
    await expect(navClose).toBeVisible({ timeout: 15_000 });
    await expectSingleToastClearOf(page, navClose);
    await navClose.click();
    await expect(
      page.locator('[role="dialog"][data-state="open"]'),
    ).toHaveCount(0);
    await expectToastOffsetCleared(page);
    await expectVisibleToasts(page, 3);
  });
});
