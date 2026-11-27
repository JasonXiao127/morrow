import { E2E_PASSWORD, expect, test } from "./fixtures";
import { ensureAuth } from "./auth";

// Copy assertions read the clipboard back; Chromium needs both grants.
test.use({ permissions: ["clipboard-read", "clipboard-write"] });

const desktopOnly = (testInfo: { project: { name: string } }): void => {
  test.skip(
    testInfo.project.name !== "desktop",
    "desktop-only; mobile layout is covered by mobile.spec.ts",
  );
};

test("proposals: AI-off is honest and the inbox is deterministic", async ({
  page,
}, testInfo) => {
  desktopOnly(testInfo);
  await ensureAuth(page);

  const agent = await page.evaluate(async () => {
    const response = await fetch("/api/bootstrap");
    const body = await response.json().catch(() => null);
    return body?.agent ?? null;
  });
  // This harness starts with MCP off and no external agent. Bootstrap must say
  // so rather than implying an optional chat sidecar exists.
  expect(agent?.enabled).toBe(false);

  await page.goto("/settings");
  await expect(
    page.getByRole("heading", { level: 1, name: "Settings" }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(
    page.getByRole("button", { name: /Hermes \/ MCP/ }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /^AI$/ })).toHaveCount(0);
  await expect(page.getByText(/Providers/i)).toHaveCount(0);

  // The old ?section=ai deep link lands on the honest MCP panel, not Account.
  await page.goto("/settings?section=ai");
  await expect(
    page.getByRole("heading", { level: 2, name: "Hermes / MCP" }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/No tokens yet/i)).toBeVisible();
});

test("proposals: /assistant redirects to the proposal inbox", async ({
  page,
}, testInfo) => {
  desktopOnly(testInfo);
  await ensureAuth(page);

  await page.goto("/assistant");
  await expect(page).toHaveURL(/\/proposals$/, { timeout: 15_000 });
  await expect(
    page.getByRole("heading", { level: 1, name: "Proposal inbox" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Plan my day/ }).first(),
  ).toBeVisible();
});

test("proposals: Plan my day proposes, applies, undoes, and dismisses", async ({
  page,
}, testInfo) => {
  desktopOnly(testInfo);
  await ensureAuth(page);

  const taskId = "01900000-0000-7000-8000-00000000b0b0";
  const taskTitle = "Proposal inbox plan probe";
  const created = await page.evaluate(
    async ({ id, title }) => {
      const response = await fetch("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, title }),
      });
      if (!response.ok) throw new Error(await response.text());
      return (await response.json()) as { id: string };
    },
    { id: taskId, title: taskTitle },
  );
  expect(created.id).toBe(taskId);

  await page.goto("/proposals");
  await expect(
    page.getByRole("heading", { level: 1, name: "Proposal inbox" }),
  ).toBeVisible();

  const planButton = page.getByRole("button", { name: /Plan my day/ }).first();
  await planButton.click();

  const card = page.locator('section[aria-label^="Proposal:"]').first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card).toContainText("Nothing changed yet");
  await expect(card).toContainText(taskTitle);

  const pending = await page.evaluate(async () => {
    const response = await fetch("/api/proposals?status=pending");
    return (await response.json()) as {
      proposals: Array<{ id: string; preview: Array<{ detail: string }> }>;
    };
  });
  const proposal = pending.proposals.find((entry) =>
    entry.preview.some((item) => item.detail.includes("Proposal inbox plan probe")),
  );
  expect(proposal).toBeTruthy();

  await page.goto(`/proposal/${proposal!.id}`);
  await expect(
    page.getByRole("heading", { level: 1, name: /Suggested/ }),
  ).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Apply selected" }).click();
  await expect(
    page.getByRole("button", { name: "Undo all" }),
  ).toBeVisible({ timeout: 15_000 });

  const applied = (await (
    await page.request.get(`/api/tasks/${taskId}`)
  ).json()) as {
    due_at?: string | null;
    due_date?: string | null;
    dueAt?: string | null;
    dueDate?: string | null;
  };
  expect(
    applied.due_at ?? applied.due_date ?? applied.dueAt ?? applied.dueDate,
  ).toBeTruthy();

  await page.getByRole("button", { name: "Undo all" }).click();
  await expect(
    page.getByText("Undone. The previous state was restored."),
  ).toBeVisible({ timeout: 15_000 });
  const undone = (await (
    await page.request.get(`/api/tasks/${taskId}`)
  ).json()) as {
    due_at?: string | null;
    due_date?: string | null;
    dueAt?: string | null;
    dueDate?: string | null;
  };
  expect(
    undone.due_at ?? undone.due_date ?? undone.dueAt ?? undone.dueDate,
  ).toBeFalsy();

  // Dismiss a fresh plan: nothing changes and the inbox empties.
  await page.goto("/proposals");
  await page.getByRole("button", { name: /Plan my day/ }).first().click();
  await expect(card).toBeVisible({ timeout: 15_000 });
  const next = await page.evaluate(async () => {
    const response = await fetch("/api/proposals?status=pending");
    return (await response.json()) as {
      proposals: Array<{ id: string }>;
    };
  });
  expect(next.proposals[0]).toBeTruthy();
  await page.goto(`/proposal/${next.proposals[0]!.id}`);
  await page.getByRole("button", { name: "Dismiss" }).click();
  await expect(
    page.getByText("Dismissed. Nothing changed."),
  ).toBeVisible({ timeout: 15_000 });
  await page.goto("/proposals");
  await expect(page.getByText(/No proposals waiting/i)).toBeVisible();
});

test("mcp: owner mints, copies, and lists a token after step-up", async ({
  page,
}, testInfo) => {
  desktopOnly(testInfo);
  await ensureAuth(page);

  await page.goto("/settings?section=mcp");
  await expect(
    page.getByRole("heading", { level: 2, name: "Hermes / MCP" }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("#mcp-step-up-password")).toBeVisible();

  await page.locator("#mcp-step-up-password").fill(E2E_PASSWORD);
  await page.getByRole("button", { name: /Mint token|Rotate token/ }).click();

  const plaintext = page.locator("#mcp-token-plaintext");
  await expect(plaintext).toBeVisible({ timeout: 15_000 });
  const token = await plaintext.inputValue();
  expect(token.length).toBeGreaterThan(20);

  await page.getByRole("button", { name: /Copy token/ }).click();
  await expect(page.getByRole("button", { name: /Copied/ })).toBeVisible();
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboard).toBe(token);

  const rows = page.getByTestId("mcp-token-row");
  const activeRows = rows.filter({ hasText: "active" });
  await expect(activeRows).toHaveCount(1);
  await expect(activeRows.first()).toContainText("rotated");
  await expect(activeRows.first()).toContainText("Created");
  await expect(activeRows.first()).toContainText("Last used");

  const snippet = page.locator("#mcp-config-snippet");
  await expect(snippet).toContainText("http://127.0.0.1:3001/mcp");
  await expect(snippet).toContainText(`Bearer ${token}`);
  for (const tool of [
    "reminders_list",
    "reminders_get",
    "reminders_search",
    "reminders_lists",
    "reminders_day",
    "reminders_create",
    "reminders_update",
    "reminders_complete",
    "reminders_snooze",
    "reminders_skip",
    "reminders_propose",
  ]) {
    await expect(snippet).toContainText(tool);
  }

  // The token authenticates without a restart. MCP_ENABLED=false in this
  // harness keeps the listener closed, so a connection attempt is not a
  // release assertion here; the token row above is the mint contract.
  await page.getByRole("link", { name: /Open proposal inbox/ }).first().click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Proposal inbox" }),
  ).toBeVisible();
});
