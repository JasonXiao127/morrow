import { expect, test } from "./fixtures";
import { ensureAuth } from "./auth";

/**
 * Proposal inbox polish: Approve all, inline Undo receipts, keyboard focus
 * handoff, and phone-sized layout. The proposals-mcp spec keeps the per-item
 * apply/dismiss coverage; this one exercises the batch shortcut without
 * weakening the same approval route.
 */
test("proposals inbox: approve all, inline undo, keyboard and mobile targets", async ({
  page,
}) => {
  await ensureAuth(page);

  const clearPending = async () => {
    await page.evaluate(async () => {
      const response = await fetch("/api/proposals?status=pending&limit=50");
      if (!response.ok) return;
      const body = (await response.json()) as {
        proposals: Array<{ id: string }>;
      };
      for (const proposal of body.proposals) {
        await fetch(`/api/proposals/${proposal.id}/dismiss`, {
          method: "POST",
        });
      }
    });
  };

  const createTask = async (title: string) => {
    return page.evaluate(async (taskTitle) => {
      const response = await fetch("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: taskTitle }),
      });
      if (!response.ok) throw new Error(await response.text());
      return (await response.json()) as { id: string };
    }, title);
  };

  const planMyDay = async () => {
    const response = await page.request.post("/api/assistant/plan-my-day", {
      data: { timezone: "UTC" },
    });
    expect(response.ok()).toBeTruthy();
    const body = (await response.json()) as {
      proposal: { id: string; preview: Array<{ taskId: string | null }> } | null;
    };
    expect(body.proposal).not.toBeNull();
    return body.proposal!;
  };

  const dueField = (task: Record<string, unknown>) =>
    task["due_at"] ?? task["due_date"] ?? task["dueAt"] ?? task["dueDate"];

  await clearPending();
  await createTask("Inbox approve-all desktop probe");
  const desktopProposal = await planMyDay();
  const previewTaskId = desktopProposal.preview
    .map((item) => item.taskId)
    .find((id): id is string => Boolean(id));
  expect(previewTaskId).toBeTruthy();

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/proposals");
  await expect(
    page.getByRole("heading", { level: 1, name: "Proposal inbox" }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Waiting for approval" })).toBeVisible();

  const pending = await page.evaluate(async () => {
    const response = await fetch("/api/proposals?status=pending&limit=50");
    return (await response.json()) as {
      proposals: Array<{ preview: unknown[] }>;
    };
  });
  const changeCount = pending.proposals.reduce(
    (total, proposal) => total + proposal.preview.length,
    0,
  );
  await expect(page.locator("#pending-proposal-summary")).toContainText(
    `${pending.proposals.length} proposal`,
  );
  await expect(page.locator("#pending-proposal-summary")).toContainText(
    `${changeCount} change`,
  );

  // Keyboard-only approval: focus the explicit action and press Enter.
  const approveAll = page.getByRole("button", { name: "Approve all" });
  await approveAll.focus();
  await expect(approveAll).toBeFocused();
  await page.keyboard.press("Enter");

  const receipt = page.getByTestId("proposal-receipt").first();
  await expect(receipt).toBeVisible({ timeout: 15_000 });
  await expect(receipt).toContainText("Applied");
  const receiptUndo = page.getByTestId("proposal-receipt-undo").first();
  await expect(receiptUndo).toBeVisible();
  // Focus moved off the button that just disappeared, onto the receipt action.
  await expect(receiptUndo).toBeFocused();

  const afterApply = (await (
    await page.request.get(`/api/tasks/${previewTaskId}`)
  ).json()) as Record<string, unknown>;
  expect(dueField(afterApply)).toBeTruthy();

  // Inline Undo keeps the user on /proposals.
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("proposal-receipt")).toHaveCount(0, {
    timeout: 15_000,
  });
  await expect(
    page.getByRole("button", { name: /Plan my day/ }).first(),
  ).toBeFocused();
  const afterUndo = (await (
    await page.request.get(`/api/tasks/${previewTaskId}`)
  ).json()) as Record<string, unknown>;
  expect(dueField(afterUndo)).toBeFalsy();
  expect(desktopProposal.id).toBeTruthy();

  // Phone layout: no horizontal page scroll, and every action stays >=44px.
  await clearPending();
  await createTask("Inbox approve-all mobile probe");
  await planMyDay();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/proposals");
  await expect(page.getByRole("heading", { name: "Waiting for approval" })).toBeVisible();

  const overflow = await page.locator("#main").evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
  const documentOverflow = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  expect(documentOverflow.scrollWidth).toBeLessThanOrEqual(
    documentOverflow.clientWidth + 1,
  );
  expect(documentOverflow.bodyScrollWidth).toBeLessThanOrEqual(
    documentOverflow.clientWidth + 1,
  );

  const smallTargets = await page.locator("#main button").evaluateAll((buttons) =>
    buttons
      .filter((button) => {
        const style = getComputedStyle(button);
        return style.display !== "none" && style.visibility !== "hidden";
      })
      .map((button) => ({
        label: (button.getAttribute("aria-label") ?? button.textContent ?? "").trim(),
        height: button.getBoundingClientRect().height,
      }))
      .filter((button) => button.height < 44),
  );
  expect(smallTargets).toEqual([]);

  await page.getByRole("button", { name: "Approve all" }).click();
  const mobileReceipt = page.getByTestId("proposal-receipt").first();
  await expect(mobileReceipt).toBeVisible({ timeout: 15_000 });
  const undoBox = await page
    .getByTestId("proposal-receipt-undo")
    .first()
    .boundingBox();
  expect(undoBox).not.toBeNull();
  expect(undoBox!.height).toBeGreaterThanOrEqual(44);

  const mobileOverflow = await page.locator("#main").evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(mobileOverflow.scrollWidth).toBeLessThanOrEqual(
    mobileOverflow.clientWidth + 1,
  );

  // Leave the worker clean for the per-item spec.
  await page.getByTestId("proposal-receipt-undo").first().click();
  await expect(page.getByTestId("proposal-receipt")).toHaveCount(0, {
    timeout: 15_000,
  });
  await clearPending();

  // A direct /logout deep link signs out instead of rendering the SPA 404.
  await page.goto("/logout");
  await expect(page).toHaveURL(/\/login$/, { timeout: 15_000 });
  await expect(
    page.getByRole("heading", { level: 1, name: "Welcome back." }),
  ).toBeVisible();
});
