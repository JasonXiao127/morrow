/**
 * Offline outbox conflict-stop (Phase 5A).
 *
 * A queued edit must not silently overwrite a newer server revision. The
 * replay stops on 412, keeps the local change visible, and requires an
 * explicit Keep mine / Discard decision.
 */
import { E2E_PASSWORD, expect, test } from "./fixtures";
import { ensureAuth } from "./auth";
import { beginOfflineWindow, endOfflineWindow } from "./oracles";

// The replay deliberately stops on 409/412; those are expected statuses for
// this pack, not oracle failures.
test.use({ expectedStatuses: [401, 403, 404, 409, 412, 413, 428] });


async function loginCookie(serverUrl: string): Promise<string> {
  const login = await fetch(`${serverUrl}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password: E2E_PASSWORD }),
  });
  expect(login.status).toBe(200);
  return (login.headers.getSetCookie?.() ?? [])
    .map((value) => value.split(";")[0])
    .join("; ");
}

async function bumpTaskOnServer(
  serverUrl: string,
  taskId: string,
  title: string,
): Promise<string> {
  const cookie = await loginCookie(serverUrl);
  const response = await fetch(`${serverUrl}/api/tasks/${taskId}`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      "if-match": '"rev-1"',
      cookie,
    },
    body: JSON.stringify({ title }),
  });
  expect(response.status).toBe(200);
  return cookie;
}

test("offline edit stops on a newer server revision and requires a decision", async ({
  page,
  server,
}) => {
  await ensureAuth(page);
  const title = `Offline conflict ${Date.now()}`;
  const created = await page.evaluate(async (taskTitle) => {
    const response = await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: taskTitle,
        dueAt: new Date().toISOString(),
      }),
    });
    return { status: response.status, body: await response.json() };
  }, title);
  expect(created.status).toBe(201);
  const taskId = (created.body as { id: string }).id;

  await page.goto(`/tasks/${taskId}`);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  // Deliberate offline transitions abort fetches; the shared oracle ignores
  // only Chromium's net::ERR_* console noise inside this bracket.
  let offlineCookie = "";
  beginOfflineWindow();
  try {
    await page.context().setOffline(true);
    await page.getByRole("button", { name: /edit task/i }).click();
    const localTitle = `${title} local`;
    await page.locator("#task-title").fill(localTitle);
    await page.getByRole("button", { name: /save changes/i }).click();
    await expect(page.getByText(/saved on this device/i).first()).toBeVisible({
      timeout: 15_000,
    });

    // A second session changes the same task while the browser is offline.
    offlineCookie = await bumpTaskOnServer(
      server.url,
      taskId,
      `${title} server`,
    );

    await page.context().setOffline(false);
    await expect(page.getByText(/needs a decision before syncing/i)).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText(/1 change needs a decision/i)).toBeVisible();
    // Let failed offline fetches finish reporting before closing the window.
    await page.waitForTimeout(100);
  } finally {
    await page.context().setOffline(false).catch(() => undefined);
    await page.waitForTimeout(100);
    endOfflineWindow();
  }

  // The queued change was not applied: the server still has its revision.
  const serverCopy = (await fetch(`${server.url}/api/tasks/${taskId}`, {
    headers: { cookie: offlineCookie },
  }).then((response) => response.json())) as { title: string };
  expect(serverCopy.title).toBe(`${title} server`);

  // The outbox panel exposes the decision, not a silent last-write-wins.
  await page.getByRole("button", { name: /review/i }).click();
  await expect(page.getByText("Changes on this device").first()).toBeVisible();
  await expect(page.getByText(/conflict/i).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /keep mine/i })).toBeVisible();
  await expect(page.getByRole("button", { name: /discard/i })).toBeVisible();

  await page.getByRole("button", { name: /discard/i }).click();
  await expect(
    page.getByRole("heading", { name: "Discard this queued change?" }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Discard change", exact: true })
    .click();
  await expect(
    page.getByText(/needs a decision before syncing/i),
  ).toHaveCount(0, { timeout: 15_000 });
  // The server title is still the source of truth; the discarded local edit
  // did not overwrite it.
  await expect(page.getByText(`${title} server`).first()).toBeVisible();
});
