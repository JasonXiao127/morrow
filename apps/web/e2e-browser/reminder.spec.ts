import { expect, expectApiUiTaskParity, test } from "./fixtures";
import { ensureAuth } from "./auth";

test("reminder: due-now task enqueues a delivery and ledger is honest", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop-only; mobile covered by mobile.spec.ts");
  await ensureAuth(page);

  const title = `Browser reminder ${Date.now()}`;
  const dueAt = new Date(Date.now() - 60_000).toISOString();
  const created = await page.evaluate(
    async ({ t, due }) => {
      const res = await fetch("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: t, dueAt: due }),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    { t: title, due: dueAt },
  );
  expect(created.status).toBe(201);
  const taskId = created.body?.id;
  expect(taskId).toBeTruthy();

  // Scheduler ticks every 15s; poll the ledger/activity for an enqueue row.
  // "No devices" is acceptable when push is off — the reminder still armed.
  // Check the VALUE (last_status), not key names (last_sent contains "sent").
  await expect
    .poll(
      async () => {
        const state = await page.evaluate(async (id) => {
          const ledgerRes = await fetch(
            `/api/tasks/${encodeURIComponent(id)}/ledger`,
          );
          const ledger = await ledgerRes.json().catch(() => null);
          return { ledgerStatus: ledgerRes.status, ledger };
        }, taskId);
        return (
          state.ledgerStatus === 200 &&
          state.ledger?.last_status != null &&
          /enqueued|queued|sent|skipped|no devices/i.test(
            String(state.ledger.last_status),
          )
        );
      },
      {
        message: "reminder delivery ledger should record an enqueue",
        timeout: 90_000,
        intervals: [2_000],
      },
    )
    .toBe(true);

  // In-app ledger renders without a fake "All set".
  await page.goto(`/tasks/${taskId}`);
  await expect(page.getByText("Reminders & delivery")).toBeVisible({
    timeout: 15_000,
  });
  await expectApiUiTaskParity(page, taskId);
});
