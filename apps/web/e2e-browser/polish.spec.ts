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

test("polish: capture anchors a repeat without a manual date to today", async ({ page }) => {
  await ensureAuth(page);
  await page.goto("/today");
  await expect(
    page.getByRole("heading", { level: 1, name: "Today" }),
  ).toBeVisible();
  // /today has no exact-"Add" capture opener: the inline quick-add "Add"
  // submits inline and never opens CaptureSheet. Open the sheet via the
  // command palette's "Add a task" action instead.
  await page.keyboard.press("Control+k");
  await page.getByRole("option", { name: /add a task/i }).click();
  const title = page.locator("#capture-title");
  await expect(title).toBeVisible();
  await title.fill(`Polish repeat default ${Date.now()}`);
  await page.locator("#capture-repeat").selectOption("daily");

  const today = await page.evaluate(() => new Date().toISOString().slice(0, 10));
  const when = page.locator("#capture-when");
  await expect(when).toHaveValue(today);
  await expect(page.getByRole("checkbox", { name: "All day" })).toBeChecked();

  await page.getByRole("button", { name: /^Capture$/ }).click();
  await expect(page.locator("#capture-title")).toHaveCount(0);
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

  // goto resolves before the month grid renders; wait for a day button
  // (same YYYY-MM-DD, N tasks accessible-name pattern as product.spec.ts)
  // to be visible before measuring, else evaluateAll races the render.
  const dayButtons = page.getByRole("button", {
    name: /^\d{4}-\d{2}-\d{2}, \d+ tasks?$/,
  });
  await dayButtons.first().waitFor({ state: "visible", timeout: 15_000 });

  const days = await dayButtons.evaluateAll((buttons) =>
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

  // Week-row pitch: a week row whose days all carry 0 tasks is compact -
  // the pitch to the next week row stays under 60px (44px day button plus
  // its 4px bottom margin and border), while a busy row grows with its
  // task chips. Rows are grouped by the month cell's offsetTop (the day
  // button itself is offsetTop 0 inside its relative wrapper, so the
  // cell - the grid item - is the row marker). Only empty rows are
  // asserted: the seeded fixture worker may hold tasks due today (rows
  // containing today are not compact), so pitch is checked on the empty
  // rows, which exist in the displayed month unless every row is busy;
  // in that case fall back to the next month, whose trailing rows are
  // empty in this fixture.
  type WeekRow = { offsetTop: number; empty: boolean; labels: string[] };
  const collectWeekRows = async (): Promise<WeekRow[]> =>
    dayButtons.evaluateAll((buttons) => {
      const rows = new Map<number, WeekRow>();
      for (const button of buttons) {
        const label = button.getAttribute("aria-label") ?? "";
        if (!/^\d{4}-\d{2}-\d{2}, \d+ tasks?$/.test(label)) continue;
        const cell = button.parentElement?.parentElement;
        const offsetTop = cell?.offsetTop ?? button.offsetTop;
        const row = rows.get(offsetTop) ?? {
          offsetTop,
          empty: true,
          labels: [] as string[],
        };
        row.labels.push(label);
        if (!label.endsWith(", 0 tasks")) row.empty = false;
        rows.set(offsetTop, row);
      }
      return [...rows.values()].sort((a, b) => a.offsetTop - b.offsetTop);
    });
  const emptyRowPitches = (rows: WeekRow[]): number[] =>
    rows.flatMap((row, index) =>
      row.empty && index < rows.length - 1
        ? [rows[index + 1]!.offsetTop - row.offsetTop]
        : [],
    );

  let weekRows = await collectWeekRows();
  let emptyPitches = emptyRowPitches(weekRows);
  if (emptyPitches.length === 0) {
    const firstLabelBefore = weekRows[0]?.labels[0];
    await page.getByRole("button", { name: "Next month", exact: true }).click();
    await expect
      .poll(
        async () =>
          (await collectWeekRows())[0]?.labels[0] ?? null,
        { message: "next month grid should render after Next month click" },
      )
      .not.toBe(firstLabelBefore);
    weekRows = await collectWeekRows();
    emptyPitches = emptyRowPitches(weekRows);
  }
  expect(weekRows.length).toBeGreaterThanOrEqual(5);
  expect(
    emptyPitches.length,
    "expected at least one empty week row with a following row to measure pitch",
  ).toBeGreaterThan(0);
  for (const pitch of emptyPitches) {
    expect(pitch, `empty week-row pitch ${pitch}px should be < 60px`).toBeLessThan(
      60,
    );
  }

  const today = await page
    .getByRole("button", { name: "Today", exact: true })
    .boundingBox();
  expect(today).not.toBeNull();
  expect(today!.height).toBeGreaterThanOrEqual(44);

  // The embedded month toolbar's prev/next controls (aria-labeled in
  // CalendarPage's embedded branch) get the same real-measurement check.
  for (const name of ["Previous month", "Next month"] as const) {
    const control = page.getByRole("button", { name, exact: true });
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    expect(box, name).not.toBeNull();
    expect(box!.height, name).toBeGreaterThanOrEqual(44);
  }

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
  const input = page.getByRole("textbox", { name: "Subtask title", exact: true });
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
  await page.getByRole("textbox", { name: "Subtask title", exact: true }).fill("Discarded edit");
  await page.getByRole("textbox", { name: "Subtask title", exact: true }).press("Escape");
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
  const revoke = page
    .getByRole("button", { name: /^Revoke Capture token touch-token$/ })
    .first();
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
  const revoke = page
    .getByRole("button", { name: /^Revoke session for / })
    .first();
  await expect(revoke).toBeVisible();
  const box = await revoke.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  expect(box!.width).toBeGreaterThanOrEqual(44);
});
