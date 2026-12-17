/**
 * Phase 5B: deterministic state-machine chaos.
 *
 * 200 seeded 15-step sequences over create/edit/complete/snooze/skip/delete/
 * undo/reload/offline toggles and concurrent API writes. After every
 * successful write the task rev must be monotonic, and sampled sequences are
 * checked against the rendered task page.
 */
import { expect, test } from "./fixtures";
import { ensureAuth } from "./auth";
import { beginOfflineWindow, endOfflineWindow } from "./oracles";

function positiveEnvInteger(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return fallback;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

const parsedRuns = positiveEnvInteger(process.env["QA_CHAOS_RUNS"], 200);
const RUNS = parsedRuns <= 10_000 ? parsedRuns : 200;
const rawSeed = process.env["QA_SEED"]?.trim() ?? "";
const parsedSeed = rawSeed === "" ? 20261126 : Number(rawSeed);
const SEED = Number.isSafeInteger(parsedSeed) ? parsedSeed : 20261126;

// Undo can legitimately lose a race (404/409) and deleted tasks answer 410.
test.use({ expectedStatuses: [401, 403, 404, 409, 410, 412, 413, 428] });
// Browser offline emulation plus a Workbox NetworkOnly passthrough can leave a
// fetch pending for minutes; that stalls the next cold load and is not a
// state-machine defect. The dedicated offline-conflict pack owns service-worker
// offline behavior; chaos runs the shell without it.
test.use({ serviceWorkers: "block" });

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function newId(random: () => number): string {
  // UUIDv7-shaped; the server accepts any UUID. Draw from the seeded RNG so a
  // failing run is reproducible.
  const bytes = Array.from({ length: 16 }, () =>
    Math.floor(random() * 256),
  );
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.map((value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface TaskState {
  id: string;
  title: string;
  rev: number;
  open: boolean;
  deleted: boolean;
}

const GONE_STATUSES = new Set([404, 410]);

// The server's global limiter is 2000 requests/minute outside production (and
// 300 in production). A 200-sequence run generates roughly 35 requests per
// sequence, so the step delay keeps the whole run below the limiter while still
// exercising 429 retry for route-level buckets.
const STEP_DELAY_MS = 150;
let lastStepAt = Date.now();

async function paceStep(page: import("@playwright/test").Page): Promise<void> {
  const wait = STEP_DELAY_MS - (Date.now() - lastStepAt);
  if (wait > 0) await page.waitForTimeout(wait);
  lastStepAt = Date.now();
}

type RequestOptions = NonNullable<
  Parameters<import("@playwright/test").APIRequestContext["fetch"]>[1]
>;

async function api(
  page: import("@playwright/test").Page,
  method: string,
  path: string,
  options: RequestOptions = {},
) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await page.request.fetch(path, { ...options, method });
    if (response.status() !== 429 || attempt >= 3) return response;
    const retryAfter = Number.parseInt(
      response.headers()["retry-after"] ?? "1",
      10,
    );
    await page.waitForTimeout(Math.max(500, retryAfter * 1_000));
  }
}

async function getTask(
  page: import("@playwright/test").Page,
  id: string,
): Promise<TaskState | null> {
  const response = await api(page, "GET", `/api/tasks/${id}`);
  if (GONE_STATUSES.has(response.status())) return null;
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as {
    id: string;
    title: string;
    rev: number;
    status: string;
  };
  return {
    id: body.id,
    title: body.title,
    rev: body.rev,
    open: body.status === "open",
    deleted: false,
  };
}

async function patch(
  page: import("@playwright/test").Page,
  task: TaskState,
  title: string,
): Promise<TaskState | null> {
  const response = await api(page, "PATCH", `/api/tasks/${task.id}`, {
    headers: { "if-match": `"rev-${task.rev}"` },
    data: { title },
  });
  if (response.status() === 412) {
    const current = await getTask(page, task.id);
    if (!current) return null;
    return patch(page, current, title);
  }
  if (GONE_STATUSES.has(response.status())) return null;
  expect(response.status()).toBe(200);
  const body = (await response.json()) as { rev: number };
  expect(body.rev).toBeGreaterThan(task.rev);
  return { ...task, title, rev: body.rev };
}

interface MutationResult {
  status: number;
  body: { rev?: number; status?: string } | null;
}

async function mutate(
  page: import("@playwright/test").Page,
  task: TaskState,
  path: string,
  data: Record<string, unknown> = {},
): Promise<MutationResult> {
  const response = await api(page, "POST", `/api/tasks/${task.id}${path}`, {
    headers: { "if-match": `"rev-${task.rev}"` },
    data,
  });
  if (response.status() === 200) {
    return { status: 200, body: (await response.json()) as { rev?: number } };
  }
  return { status: response.status(), body: null };
}

interface ActivityRow {
  seq: number;
  entityId?: string | null;
  action?: string | null;
}

/**
 * Undo the newest reversible activity for this task. A 404/409 is a legal
 * state-machine outcome (already undone, or no longer reversible); anything
 * else must be a clean 200 after which the task is re-read as the oracle.
 */
async function undoLatest(
  page: import("@playwright/test").Page,
  task: TaskState,
): Promise<TaskState> {
  const history = await api(page, "GET", "/api/activity?order=desc&limit=200");
  expect(history.status()).toBe(200);
  const rows = ((await history.json()) as { activities?: ActivityRow[] })
    .activities ?? [];
  const row = rows.find(
    (entry) =>
      entry.entityId === task.id &&
      !String(entry.action ?? "").endsWith(".undo"),
  );
  if (!row) return task;

  const undo = await api(page, "POST", `/api/activity/${row.seq}/undo`, {
    data: {},
  });
  if (undo.status() === 404 || undo.status() === 409) return task;
  expect(undo.status()).toBe(200);

  const restored = await getTask(page, task.id);
  return restored ?? { ...task, deleted: true, open: false };
}

test.skip(
  process.env["QA_CHAOS"] !== "1",
  "Phase 5B chaos runs explicitly with QA_CHAOS=1 (QA_CHAOS_RUNS=200 default).",
);

test("chaos: 200 seeded state-machine sequences stay consistent", async ({
  page,
}) => {
  test.setTimeout(1_800_000);
  await ensureAuth(page);
  const random = rng(SEED);

  for (let run = 0; run < RUNS; run += 1) {
    await paceStep(page);
    const id = newId(random);
    const created = await api(page, "POST", "/api/tasks", {
      data: { id, title: `Chaos ${run}` },
    });
    expect(created.status()).toBe(201);
    let task: TaskState = {
      id,
      title: `Chaos ${run}`,
      rev: ((await created.json()) as { rev: number }).rev,
      open: true,
      deleted: false,
    };

    for (let step = 0; step < 15; step += 1) {
      await paceStep(page);
      const action = Math.floor(random() * 10);

      if (task.deleted && action !== 5 && action !== 6 && action !== 7) {
        // A deleted task rejects writes with 404/410. Only undo, reload, and an
        // offline flap are meaningful until it is restored.
        continue;
      }

      if (action === 0) {
        task = (await patch(page, task, `Chaos ${run}.${step}`)) ?? task;
      } else if (action === 1 && task.open) {
        const result = await mutate(page, task, "/complete");
        if (result.status === 200) {
          expect(result.body?.rev).toBeGreaterThan(task.rev);
          task = {
            ...task,
            rev: result.body?.rev ?? task.rev,
            open: result.body?.status === "open",
          };
        } else {
          expect(GONE_STATUSES.has(result.status)).toBe(true);
          task = { ...task, deleted: true, open: false };
        }
      } else if (action === 2 && task.open) {
        const result = await mutate(page, task, "/snooze", {
          until: new Date(Date.now() + 3_600_000).toISOString(),
        });
        if (result.status === 200) {
          expect(result.body?.rev).toBeGreaterThan(task.rev);
          task = {
            ...task,
            rev: result.body?.rev ?? task.rev,
            open: result.body?.status === "open",
          };
        } else if (result.status !== 409) {
          expect(GONE_STATUSES.has(result.status)).toBe(true);
          task = { ...task, deleted: true, open: false };
        }
      } else if (action === 3 && task.open) {
        const result = await mutate(page, task, "/skip");
        if (result.status === 200) {
          expect(result.body?.rev).toBeGreaterThan(task.rev);
          task = {
            ...task,
            rev: result.body?.rev ?? task.rev,
            open: result.body?.status === "open",
          };
        } else if (result.status !== 409) {
          expect(GONE_STATUSES.has(result.status)).toBe(true);
          task = { ...task, deleted: true, open: false };
        }
      } else if (action === 4) {
        const response = await api(page, "DELETE", `/api/tasks/${task.id}`, {
          headers: { "if-match": `"rev-${task.rev}"` },
        });
        if (response.status() === 412) {
          const current = await getTask(page, task.id);
          task = current ?? { ...task, deleted: true, open: false };
        } else if (GONE_STATUSES.has(response.status())) {
          task = { ...task, deleted: true, open: false };
        } else {
          expect(response.status()).toBe(200);
          const body = (await response.json()) as { rev: number };
          expect(body.rev).toBeGreaterThan(task.rev);
          task = { ...task, deleted: true, open: false, rev: body.rev };
        }
      } else if (action === 5) {
        task = await undoLatest(page, task);
      } else if (action === 6) {
        await page.goto("/today");
        await expect(
          page.getByRole("heading", { level: 1, name: "Today" }),
        ).toBeVisible();
      } else if (action === 7) {
        beginOfflineWindow();
        await page.context().setOffline(true);
        await page.waitForTimeout(25);
        await page.context().setOffline(false);
        await page.waitForTimeout(100);
        endOfflineWindow();
      } else if (action === 8) {
        const current = await getTask(page, task.id);
        if (!current) {
          task = { ...task, deleted: true, open: false };
        } else {
          expect(current.rev).toBeGreaterThanOrEqual(task.rev);
          task = current;
        }
      } else {
        // Concurrent API bump: another writer changes the title out of band.
        const current = await getTask(page, task.id);
        if (current) {
          task = (await patch(page, current, `Bump ${run}.${step}`)) ?? current;
        } else {
          task = { ...task, deleted: true, open: false };
        }
      }
    }

    if (!task.deleted) {
      const final = await getTask(page, task.id);
      if (final) {
        expect(final.rev).toBeGreaterThanOrEqual(task.rev);
        if (run % 25 === 0) {
          await page.goto(`/tasks/${task.id}`);
          await expect(
            page.getByText(final.title, { exact: false }).first(),
          ).toBeVisible({ timeout: 10_000 });
        }
      }
    }
  }
});
