import { expect, test } from "./fixtures";
import { ensureAuth } from "./auth";

test.use({ viewport: { width: 390, height: 844 } });

test("bottomsheet @390: keyboard visualViewport shrink keeps panel + focused field reachable", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "mobile BottomSheet only");

  // Replace visualViewport before any app script runs, so BottomSheet
  // subscribes to the mock. Software-keyboard open is simulated by
  // shrinking its height and dispatching resize (headless Chromium has
  // no on-screen keyboard).
  await page.addInitScript(() => {
    class MockVisualViewport extends EventTarget {
      width = window.innerWidth;
      height = window.innerHeight;
      offsetTop = 0;
      offsetLeft = 0;
      pageLeft = 0;
      pageTop = 0;
      scale = 1;
    }
    const vv = new MockVisualViewport();
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: vv,
    });
    (window as unknown as { __mockVV: MockVisualViewport }).__mockVV = vv;
  });

  await ensureAuth(page);

  const seeded = await page.evaluate(async () => {
    const response = await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "VV keyboard target",
        dueAt: new Date().toISOString(),
      }),
    });
    const task = (await response.json()) as { id: string };
    return { taskId: task.id, status: response.status };
  });
  expect(seeded.status).toBe(201);

  // `/tasks/:id` is the full page; the mobile sheet opens by selecting
  // the task row on Today.
  await page.goto("/today");
  await page
    .getByRole("button", { name: "VV keyboard target", exact: true })
    .click();
  const panel = page.getByRole("dialog");
  await expect(panel).toBeVisible({ timeout: 15_000 });

  // Inner scroller really resolves to overscroll-behavior: contain.
  const overscroll = await panel.evaluate((el) => {
    const scroller = el.querySelector(".overscroll-contain");
    return scroller ? getComputedStyle(scroller).overscrollBehavior : null;
  });
  expect(overscroll).toBe("contain");

  // Focus the notes field inside the sheet (scrolled into view), then
  // simulate the keyboard: visual height 844 -> 400.
  const notes = page.getByRole("textbox", { name: /Note for VV keyboard target/ });
  await notes.focus();
  await expect(notes).toBeFocused();

  await page.evaluate(() => {
    const vv = (
      window as unknown as { __mockVV: EventTarget & { height: number } }
    ).__mockVV;
    vv.height = 400;
    vv.dispatchEvent(new Event("resize"));
  });

  // Panel capped to the visible height and lifted above the keyboard.
  await expect(panel).toHaveCSS("max-height", "400px");
  const panelBox = await panel.boundingBox();
  expect(panelBox).not.toBeNull();
  expect(panelBox!.height).toBeLessThanOrEqual(400);
  expect(panelBox!.y).toBeGreaterThanOrEqual(0);
  expect(panelBox!.y + panelBox!.height).toBeLessThanOrEqual(401);

  // The focused field is reachable: a real keyboard opening makes the
  // browser scroll it into the visual viewport; with the fake vv we
  // apply that same scroll-into-view within the sheet's scroller.
  await notes.evaluate((el) => el.scrollIntoView({ block: "nearest" }));
  const notesBox = await notes.boundingBox();
  expect(notesBox).not.toBeNull();
  expect(notesBox!.y + notesBox!.height).toBeLessThanOrEqual(401);
  await expect(notes).toBeFocused();
});
