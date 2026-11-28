import { E2E_PASSWORD, expect, test } from "./fixtures";
import { ensureAuth } from "./auth";

test("polish: route focus does not draw a page-wide error frame", async ({ page }) => {
  await ensureAuth(page);
  await page.goto("/today");
  await page.locator("#main").evaluate((element) => (element as HTMLElement).focus());
  const outline = await page.locator("#main").evaluate((element) => {
    const style = getComputedStyle(element);
    return { style: style.outlineStyle, width: style.outlineWidth };
  });
  expect(outline.style).toBe("none");
});

test("polish: capture clears the repeat-date error once a date is set", async ({ page }) => {
  await ensureAuth(page);
  await page.goto("/today");
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  const title = page.locator("#capture-title");
  await expect(title).toBeVisible();
  await title.fill("Polish stale capture error");
  await page.locator("#capture-repeat").selectOption("daily");
  await page.getByRole("button", { name: /^Capture$/ }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Choose a date or time before setting a repeat.",
  );

  await page.locator("#capture-when").fill("2026-11-28T09:00");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("polish: changing a custom reminder offset is saved", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop task detail");
  await ensureAuth(page);
  const created = await page.evaluate(async () => {
    const response = await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Custom offset polish",
        dueAt: "2030-01-02T12:00:00.000Z",
      }),
    });
    return { status: response.status, body: await response.json() };
  });
  expect(created.status).toBe(201);

  await page.goto(`/tasks/${created.body.id}`);
  await page.getByRole("button", { name: /edit task/i }).click();
  await page.locator("#task-reminder").selectOption("custom");
  const offset = page.locator(
    'input[aria-label="Custom reminder offset in minutes"]',
  );
  await offset.fill("-30");
  await page.getByRole("button", { name: /save changes/i }).click();
  await expect(page.getByText(/11:30 AM/).first()).toBeVisible();

  await page.getByRole("button", { name: /edit task/i }).click();
  await page.locator("#task-reminder").selectOption("custom");
  await page.locator('input[aria-label="Custom reminder offset in minutes"]').fill("-5");
  await page.getByRole("button", { name: /save changes/i }).click();
  await expect(page.getByText(/11:55 AM/).first()).toBeVisible();
  await expect(page.getByText(/11:30 AM/).first()).toHaveCount(0);
});

test("polish: calendar day targets and FAB do not collide on mobile", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "mobile calendar");
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureAuth(page);
  await page.goto("/calendar");

  const days = await page.locator("button[aria-label]").evaluateAll((buttons) =>
    buttons
      .filter((button) =>
        /^\d{4}-\d{2}-\d{2}, \d+ tasks?$/.test(
          button.getAttribute("aria-label") ?? "",
        ),
      )
      .map((button) => {
        const rect = button.getBoundingClientRect();
        return {
          label: button.getAttribute("aria-label"),
          width: rect.width,
          height: rect.height,
        };
      }),
  );
  expect(days.length).toBeGreaterThanOrEqual(28);
  for (const day of days) {
    expect(day.width, day.label ?? "").toBeGreaterThanOrEqual(44);
    expect(day.height, day.label ?? "").toBeGreaterThanOrEqual(44);
  }

  const today = await page
    .getByRole("button", { name: "Today", exact: true })
    .boundingBox();
  expect(today).not.toBeNull();
  expect(today!.height).toBeGreaterThanOrEqual(44);

  await expect(
    page.getByRole("button", { name: /add a reminder/i }),
  ).toHaveCount(0);
});

test("polish: task-detail tag and attachment controls meet the touch target", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "mobile task detail");
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureAuth(page);

  const seeded = await page.evaluate(async () => {
    const taskResponse = await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Touch target task", dueAt: new Date().toISOString() }),
    });
    const task = await taskResponse.json();
    return { taskId: task.id as string, taskStatus: taskResponse.status };
  });
  expect(seeded.taskStatus).toBe(201);

  await page.goto(`/tasks/${seeded.taskId}`);
  await expect(page.getByRole("heading", { name: "Tags", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "New tag", exact: true }).click();
  await page.getByPlaceholder("Tag name").fill("deep-work");
  await page.getByPlaceholder("Tag name").press("Enter");
  await expect(page.getByRole("button", { name: /deep-work/ })).toBeVisible();

  const targets = [
    ["New tag", page.getByRole("button", { name: "New tag", exact: true })],
    ["deep-work", page.getByRole("button", { name: /deep-work/ })],
    ["Add file", page.getByRole("button", { name: "Add file", exact: true })],
  ] as const;
  for (const [name, locator] of targets) {
    const box = await locator.boundingBox();
    expect(box, name).not.toBeNull();
    expect(box!.height, name).toBeGreaterThanOrEqual(44);
    expect(box!.width, name).toBeGreaterThanOrEqual(44);
  }
});

test("polish: inline subtask rename persists after reload", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop task detail");
  await ensureAuth(page);

  const seeded = await page.evaluate(async () => {
    const taskResponse = await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Subtask rename polish", dueAt: new Date().toISOString() }),
    });
    const task = await taskResponse.json();
    const subtaskResponse = await fetch(`/api/tasks/${task.id}/subtasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Draft subtask" }),
    });
    const subtask = await subtaskResponse.json();
    return {
      taskId: task.id as string,
      taskStatus: taskResponse.status,
      subtaskStatus: subtaskResponse.status,
      subtaskId: subtask.id as string,
    };
  });
  expect(seeded.taskStatus).toBe(201);
  expect(seeded.subtaskStatus).toBe(201);

  await page.goto(`/tasks/${seeded.taskId}`);
  await page.getByRole("button", { name: "Rename Draft subtask" }).click();
  const input = page.getByRole("textbox", { name: "Subtask title" });
  await input.fill("  Renamed subtask  ");
  await input.press("Enter");
  await expect(page.getByText("Renamed subtask", { exact: true })).toBeVisible();

  await page.reload();
  await expect(page.getByText("Renamed subtask", { exact: true })).toBeVisible();
  const subtasks = await page.request.get(`/api/tasks/${seeded.taskId}/subtasks`);
  expect(subtasks.status()).toBe(200);
  const body = (await subtasks.json()) as { subtasks: Array<{ id: string; title: string }> };
  expect(body.subtasks.find((subtask) => subtask.id === seeded.subtaskId)?.title).toBe(
    "Renamed subtask",
  );

  await page.getByRole("button", { name: "Rename Renamed subtask" }).click();
  await page.getByRole("textbox", { name: "Subtask title" }).fill("Discarded edit");
  await page.getByRole("textbox", { name: "Subtask title" }).press("Escape");
  await expect(page.getByText("Renamed subtask", { exact: true })).toBeVisible();
});

test("polish: settings tag and token actions meet the touch target", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "mobile settings tabs");
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureAuth(page);

  const seeded = await page.evaluate(async () => {
    const tagName = `touch-${Date.now()}`;
    const tag = await fetch("/api/tags", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: tagName }),
    });
    const token = await fetch("/api/capture/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "touch-token", kind: "capture" }),
    });
    return { tagName, tagStatus: tag.status, tokenStatus: token.status };
  });
  expect(seeded.tagStatus).toBe(201);
  expect(seeded.tokenStatus).toBe(201);

  await page.goto("/settings?section=tags");
  const rename = page.getByRole("button", { name: "Rename", exact: true }).first();
  await expect(rename).toBeVisible();
  const tagTargets = [
    ["Rename", rename],
    ["Delete tag", page.getByRole("button", { name: new RegExp(`^Delete ${seeded.tagName}$`) })],
  ] as const;
  for (const [name, locator] of tagTargets) {
    const box = await locator.boundingBox();
    expect(box, name).not.toBeNull();
    expect(box!.height, name).toBeGreaterThanOrEqual(44);
    expect(box!.width, name).toBeGreaterThanOrEqual(44);
  }

  await page.goto("/settings?section=integrations");
  const revoke = page.getByRole("button", { name: "Revoke", exact: true }).first();
  await expect(revoke).toBeVisible();
  const box = await revoke.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  expect(box!.width).toBeGreaterThanOrEqual(44);
});

test("polish: settings session revoke meets the touch target", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "mobile settings");
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureAuth(page);

  // Create a second live session so the owner has another row to revoke.
  const login = await page.request.post("/api/login", {
    data: { username: "owner", password: E2E_PASSWORD },
  });
  expect(login.status()).toBe(200);

  await page.goto("/settings");
  const revoke = page.getByRole("button", { name: "Revoke", exact: true }).first();
  await expect(revoke).toBeVisible();
  const box = await revoke.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  expect(box!.width).toBeGreaterThanOrEqual(44);
});
