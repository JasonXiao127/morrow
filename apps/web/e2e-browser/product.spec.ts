import { expect, expectApiUiTaskParity, test } from "./fixtures";
import { ensureAuth } from "./auth";

test("product: tag, subtask, attachment, calendar, integrations", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop-only; mobile covered by mobile.spec.ts");
  await ensureAuth(page);

  const title = `Product browser ${Date.now()}`;
  const tagName = `e2e-${Date.now()}`;
  const created = await page.evaluate(
    async ({ t }) => {
      const task = await fetch("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: t,
          dueDate: new Date().toISOString().slice(0, 10),
          allDay: true,
        }),
      });
      return await task.json();
    },
    { t: title },
  );

  await page.goto(`/tasks/${created.id}`);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await expectApiUiTaskParity(page, created.id);
  const tagsRegion = page.getByRole("region", { name: "Tags" });
  await tagsRegion.getByRole("button", { name: "New tag" }).click();
  await tagsRegion.getByPlaceholder("Tag name").fill(tagName);
  await tagsRegion.getByRole("button", { name: "Add" }).click();
  await expect(tagsRegion.getByText(tagName)).toBeVisible({ timeout: 15_000 });

  const subtaskTitle = `Subtask ${Date.now()}`;
  await page.getByPlaceholder("Add a subtask").fill(subtaskTitle);
  await page.getByPlaceholder("Add a subtask").press("Enter");
  await expect(page.getByText(subtaskTitle)).toBeVisible({ timeout: 15_000 });

  await page.setInputFiles('input[type="file"]', {
    name: "e2e.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("e2e attachment"),
  });
  await expect(
    page.getByRole("link", { name: "e2e.txt", exact: true }),
  ).toBeVisible({ timeout: 15_000 });

  await page.goto("/upcoming?view=month");
  await expect(page.getByRole("heading", { level: 1, name: "Upcoming" })).toBeVisible();
  // Month cells render only the first 3 chips, so a busy day can hide this title in overflow.
  const todayKey = new Date().toISOString().slice(0, 10);
  const todayCell = page.getByRole("button", { name: new RegExp(`^${todayKey},`) });
  // Wait for bootstrap/live tasks to populate the cell; clicking before the
  // task payload arrives would treat today as an empty day and open capture.
  // This test creates via raw fetch (bypassing client invalidation), so a
  // persisted bootstrap snapshot restored on reload can remain within its 15s
  // staleTime before refetching; allow that designed window.
  await expect(todayCell).toHaveAccessibleName(
    new RegExp(`^${todayKey}, [1-9]\\d* task`),
    { timeout: 25_000 },
  );
  await todayCell.click();
  await expect(page.getByText(title).first()).toBeVisible();
  await page.goto("/upcoming?view=month");

  // Clicking a calendar day must seed the capture sheet on its first open
  // after a fresh load (the sheet's parser-clear effect used to wipe it).
  const seedDate = await page.evaluate(() => {
    const date = new Date();
    date.setDate(date.getDate() + 2);
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
  });
  await page
    .getByRole("button", { name: new RegExp(`^${seedDate},`) })
    .click();
  const captureWhen = page.locator("#capture-when");
  await expect(captureWhen).toBeVisible();
  await expect(captureWhen).toHaveValue(seedDate);
  await page.getByRole("button", { name: /close capture/i }).click();

  await page.goto("/settings?section=integrations");
  await expect(page.getByRole("heading", { name: "Integrations" })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Capture & CalDAV tokens" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Calendar (ICS / CalDAV)" }),
  ).toBeVisible();
});
