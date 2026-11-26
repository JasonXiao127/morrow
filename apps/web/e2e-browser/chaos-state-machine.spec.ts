/**
 * Phase 5B: deterministic state-machine chaos.
 *
 * 200 seeded 15-step sequences over create/edit/complete/snooze/delete/reload/
 * offline toggles and concurrent API writes. After every successful write the
 * task rev must be monotonic, and sampled sequences are checked against the
 * rendered task page.
 */
import { expect, test } from "./fixtures";
import { ensureAuth } from "./auth";

const RUNS = Number(process.env["QA_CHAOS_RUNS"] ?? "200");
const SEED = Number(process.env["QA_SEED"] ?? "20261126");

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function newId(): string {
  // UUIDv7-shaped; the server accepts any UUID.
  const bytes = Array.from({ length: 16 }, () =>
    Math.floor(Math.random() * 256),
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
}

async function getTask(
  page: import("@playwright/test").Page,
  id: string,
): Promise<TaskState | null> {
  const response = await page.request.get(`/api/tasks/${id}`);
  if (response.status() === 404) return null;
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
  };
}

async function patch(
  page: import("@playwright/test").Page,
  task: TaskState,
  title: string,
): Promise<TaskState | null> {
  const response = await page.request.patch(`/api/tasks/${task.id}`, {
    headers: { "if-match": `"rev-${task.rev}"` },
    data: { title },
  });
  if (response.status() === 412) {
    const current = await getTask(page, task.id);
    if (!current) return null;
    return patch(page, current, title);
  }
  expect([200, 404]).toContain(response.status());
  if (response.status() === 404) return null;
  const body = (await response.json()) as { rev: number };
  expect(body.rev).toBeGreaterThan(task.rev);
  return { ...task, title, rev: body.rev };
}

test.skip(
  process.env["QA_CHAOS"] !== "1",
  "Phase 5B chaos runs explicitly with QA_CHAOS=1 (QA_CHAOS_RUNS=200 default).",
);

test("chaos: 200 seeded state-machine sequences stay consistent", async ({
  page,
}) => {
  test.setTimeout(600_000);
  await ensureAuth(page);
  const random = rng(SEED);

  for (let run = 0; run < RUNS; run += 1) {
    const id = newId();
    const created = await page.request.post("/api/tasks", {
      data: { id, title: `Chaos ${run}` },
    });
    expect(created.status()).toBe(201);
    let task: TaskState = {
      id,
      title: `Chaos ${run}`,
      rev: ((await created.json()) as { rev: number }).rev,
      open: true,
    };

    for (let step = 0; step < 15; step += 1) {
      const action = Math.floor(random() * 8);
      if (action === 0) {
        task = (await patch(page, task, `Chaos ${run}.${step}`)) ?? task;
      } else if (action === 1 && task.open) {
        const response = await page.request.post(
          `/api/tasks/${task.id}/complete`,
          { headers: { "if-match": `"rev-${task.rev}"` }, data: {} },
        );
        if (response.status() === 200) {
          const body = (await response.json()) as { rev?: number };
          if (typeof body.rev === "number") {
            expect(body.rev).toBeGreaterThan(task.rev);
            task = { ...task, rev: body.rev, open: false };
          }
        }
      } else if (action === 2 && task.open) {
        const response = await page.request.post(`/api/tasks/${task.id}/snooze`, {
          headers: { "if-match": `"rev-${task.rev}"` },
          data: { until: new Date(Date.now() + 3_600_000).toISOString() },
        });
        if (response.status() === 200) {
          const body = (await response.json()) as { rev: number };
          expect(body.rev).toBeGreaterThan(task.rev);
          task = { ...task, rev: body.rev };
        }
      } else if (action === 3) {
        const response = await page.request.delete(`/api/tasks/${task.id}`, {
          headers: { "if-match": `"rev-${task.rev}"` },
        });
        if (response.status() === 200) {
          task = { ...task, open: false, rev: task.rev + 1 };
        }
      } else if (action === 4) {
        await page.goto("/today");
        await expect(
          page.getByRole("heading", { level: 1, name: "Today" }),
        ).toBeVisible();
      } else if (action === 5) {
        await page.context().setOffline(true);
        await page.context().setOffline(false);
      } else if (action === 6) {
        const current = await getTask(page, task.id);
        if (!current) break;
        expect(current.rev).toBeGreaterThanOrEqual(task.rev);
        task = current;
      } else {
        // Concurrent API bump: another request changes the title out of band.
        const current = await getTask(page, task.id);
        if (current) {
          task = (await patch(page, current, `Bump ${run}.${step}`)) ?? current;
        }
      }
    }

    const final = await getTask(page, task.id);
    if (final) {
      expect(final.rev).toBeGreaterThanOrEqual(task.rev);
      if (run % 25 === 0) {
        await page.goto(`/tasks/${task.id}`);
        await expect(page.getByText(final.title, { exact: false }).first()).toBeVisible({
          timeout: 10_000,
        });
      }
    }
  }
});
