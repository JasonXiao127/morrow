import { expect, test } from "./fixtures";
import { ensureAuth } from "./auth";

test.use({ viewport: { width: 390, height: 844 } });

test("dialogframe @390: keyboard visualViewport shrink keeps centered dialog + actions reachable", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "mobile DialogFrame only");

  // Replace visualViewport before any app script runs, so DialogFrame
  // subscribes to the mock. Software-keyboard open is simulated by
  // shrinking its height and dispatching resize (headless Chromium has
  // no on-screen keyboard). Same pattern as bottomsheet-keyboard.spec.ts.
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
  await page.goto("/today");

  // Open the new-list dialog from the mobile navigation drawer.
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("button", { name: "New list" }).click();

  const panel = page.getByRole("dialog");
  await expect(panel).toBeVisible({ timeout: 15_000 });
  const nameInput = page.getByLabel("Name", { exact: true });
  await expect(nameInput).toBeFocused();

  // Simulate the keyboard: visual height 844 -> 400.
  await page.evaluate(() => {
    const vv = (
      window as unknown as { __mockVV: EventTarget & { height: number } }
    ).__mockVV;
    vv.height = 400;
    vv.dispatchEvent(new Event("resize"));
  });

  // Centered panel capped to the visible height minus its 2rem margins
  // (400 - 32) and shifted so it sits inside the visible area.
  await expect(panel).toHaveCSS("max-height", "368px");
  const panelBox = await panel.boundingBox();
  expect(panelBox).not.toBeNull();
  expect(panelBox!.y).toBeGreaterThanOrEqual(0);
  expect(panelBox!.y + panelBox!.height).toBeLessThanOrEqual(401);

  // The dialog actions are reachable above the keyboard: scrolling the
  // panel's own overflow to the bottom brings "Add list" into the
  // visible area (it could previously sit behind the keyboard entirely).
  await panel.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const submit = page.getByRole("button", { name: "Add list" });
  const submitBox = await submit.boundingBox();
  expect(submitBox).not.toBeNull();
  expect(submitBox!.y).toBeGreaterThanOrEqual(0);
  expect(submitBox!.y + submitBox!.height).toBeLessThanOrEqual(401);
  await expect(nameInput).toBeFocused();
});
