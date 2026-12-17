// Cross-tab IndexedDB blocked-open choreography (v1 -> v3 outbox upgrade).
//
// A stale tab holding a v1 connection open (and ignoring versionchange) used to
// strand a newer tab's open forever, leaving the shell on its loading skeleton.
// This browser-level check guards the bounded escape: the blocked event fires,
// the new tab still reaches sign-in while the old connection is held, and once
// the old connection closes the database upgrades to v3 with both indexes,
// sequential ords, preserved outbox/query data, and a clean post-reload open.
import { expect, test } from "./fixtures";
import { installOracles } from "./oracles";

test.use({ serviceWorkers: "block" });

test("cross-tab IndexedDB: held v1 connection does not strand a new tab", async ({
  page,
  context,
  expectedStatuses,
}, testInfo) => {
  await page.goto("/sw.js");
  const seeded = await page.evaluate(async () => {
    return await new Promise<{ version: number; indexes: string[] }>(
      (resolve, reject) => {
        const request = indexedDB.open("morrow", 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          const store = db.createObjectStore("outbox", { keyPath: "opId" });
          store.createIndex("by-created", "createdAt");
          db.createObjectStore("query");
        };
        request.onerror = () => reject(request.error ?? new Error("open"));
        request.onblocked = () => reject(new Error("blocked unexpectedly"));
        request.onsuccess = () => {
          const db = request.result;
          (window as unknown as { __heldV1?: IDBDatabase }).__heldV1 = db;
          // Intentionally ignore versionchange to model a stale tab that holds
          // its v1 connection open and blocks the newer tab's upgrade.
          db.onversionchange = () => {};
          const tx = db.transaction(["outbox", "query"], "readwrite");
          const store = tx.objectStore("outbox");
          for (const op of [
            {
              opId: "seed-op-1",
              kind: "create",
              entityId: "seed-1",
              payload: { title: "Seed one" },
              createdAt: "2026-01-01T00:00:00.000Z",
              attempts: 0,
            },
            {
              opId: "seed-op-2",
              kind: "create",
              entityId: "seed-2",
              payload: { title: "Seed two" },
              createdAt: "2026-01-01T00:00:01.000Z",
              attempts: 0,
            },
          ]) {
            store.put(op);
          }
          tx.objectStore("query").put({ marker: 1 }, "k");
          tx.oncomplete = () =>
            resolve({
              version: db.version,
              indexes: [...store.indexNames].sort(),
            });
          tx.onerror = () => reject(tx.error ?? new Error("seed tx"));
        };
      },
    );
  });
  expect(seeded).toEqual({ version: 1, indexes: ["by-created"] });

  await context.addInitScript(() => {
    const holder = window as unknown as {
      __blockedEvents?: Array<Record<string, unknown>>;
    };
    holder.__blockedEvents = [];
    window.addEventListener("morrow:idb-blocked", (event) => {
      holder.__blockedEvents!.push({
        ...((event as CustomEvent).detail ?? {}),
      });
    });
  });

  // `context.newPage()` is outside the per-test fixture oracle guard; install
  // the same shared oracles explicitly for the second tab.
  const second = await context.newPage();
  const assertSecondOracles = installOracles(second, testInfo, {
    expectedStatuses,
  });
  let failure: unknown = null;
  try {
    await second.goto("/", { waitUntil: "domcontentloaded" });
    await expect
      .poll(
        () =>
          second.evaluate(
            () =>
              (window as unknown as { __blockedEvents?: unknown[] })
                .__blockedEvents ?? [],
          ),
        {
          timeout: 10_000,
          message: "new tab should surface morrow:idb-blocked",
        },
      )
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ currentVersion: 1, blockedVersion: 3 }),
        ]),
      );

    // The shell must reach sign-in while the stale v1 connection is still held.
    await expect(second.locator("#login-password")).toBeVisible({
      timeout: 30_000,
    });
    await expect(second).toHaveURL(/\/login$/, { timeout: 5_000 });
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (window as unknown as { __heldV1?: IDBDatabase }).__heldV1
                ?.version ?? null,
          ),
        {
          message: "stale v1 connection should still be open at assertion time",
        },
      )
      .toBe(1);

    // Release the stale connection: the pending upgrade must complete at v3,
    // rebuild the indexes, assign sequential ords, and preserve outbox/query data.
    await page.evaluate(() => {
      const holder = window as unknown as { __heldV1?: IDBDatabase };
      holder.__heldV1?.close();
      holder.__heldV1 = undefined;
    });
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            try {
              const db = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open("morrow");
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
                request.onblocked = () => reject(new Error("blocked"));
              });
              try {
                const tx = db.transaction(["outbox", "query"], "readonly");
                const store = tx.objectStore("outbox");
                const byCreated = store.index("by-created");
                const byOrd = store.index("by-ord");
                const rowsPromise = new Promise<Array<Record<string, unknown>>>(
                  (resolve, reject) => {
                    const request = store.getAll();
                    request.onsuccess = () =>
                      resolve(request.result as Array<Record<string, unknown>>);
                    request.onerror = () => reject(request.error);
                  },
                );
                const queryPromise = new Promise<unknown>(
                  (resolve, reject) => {
                    const request = tx.objectStore("query").get("k");
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                  },
                );
                const [rows, queryValue] = await Promise.all([
                  rowsPromise,
                  queryPromise,
                ]);
                return {
                  version: db.version,
                  stores: [...db.objectStoreNames].sort(),
                  indexes: [...store.indexNames].sort(),
                  byCreatedKeyPath: Array.isArray(byCreated.keyPath)
                    ? [...byCreated.keyPath]
                    : byCreated.keyPath,
                  byOrdKeyPath: byOrd.keyPath,
                  queryValue,
                  rows: rows
                    .map((row) => ({
                      opId: row.opId,
                      ord: row.ord,
                      kind: row.kind,
                      entityId: row.entityId,
                      payload: row.payload,
                      createdAt: row.createdAt,
                    }))
                    .sort((a, b) => String(a.opId).localeCompare(String(b.opId))),
                };
              } finally {
                db.close();
              }
            } catch {
              return null;
            }
          }),
        {
          timeout: 8_000,
          message: "raw IndexedDB should upgrade to v3 after stale close",
        },
      )
      .toEqual({
        version: 3,
        stores: ["outbox", "query"],
        indexes: ["by-created", "by-ord"],
        byCreatedKeyPath: ["createdAt", "ord"],
        byOrdKeyPath: "ord",
        queryValue: { marker: 1 },
        rows: [
          {
            opId: "seed-op-1",
            ord: 1,
            kind: "create",
            entityId: "seed-1",
            payload: { title: "Seed one" },
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          {
            opId: "seed-op-2",
            ord: 2,
            kind: "create",
            entityId: "seed-2",
            payload: { title: "Seed two" },
            createdAt: "2026-01-01T00:00:01.000Z",
          },
        ],
      });

    // Reload after the upgrade: reset blocked events, require sign-in, and
    // confirm the page reopens the database normally at v3 with no block.
    await second.evaluate(() => {
      const holder = window as unknown as { __blockedEvents?: unknown[] };
      holder.__blockedEvents = [];
    });
    await second.reload({ waitUntil: "domcontentloaded" });
    await expect(second.locator("#login-password")).toBeVisible({
      timeout: 30_000,
    });
    await expect(second).toHaveURL(/\/login$/, { timeout: 5_000 });
    await expect
      .poll(
        () =>
          second.evaluate(async () => {
            const events = (
              window as unknown as { __blockedEvents?: unknown[] }
            ).__blockedEvents ?? [];
            try {
              const db = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open("morrow");
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
                request.onblocked = () => reject(new Error("blocked"));
              });
              try {
                const store = db
                  .transaction("outbox", "readonly")
                  .objectStore("outbox");
                return {
                  blockedEvents: events.length,
                  version: db.version,
                  stores: [...db.objectStoreNames].sort(),
                  indexes: [...store.indexNames].sort(),
                };
              } finally {
                db.close();
              }
            } catch (error) {
              return {
                blockedEvents: events.length,
                error: String((error as Error)?.name ?? error),
              };
            }
          }),
        {
          timeout: 8_000,
          message: "reload should reopen the database cleanly at v3",
        },
      )
      .toEqual({
        blockedEvents: 0,
        version: 3,
        stores: ["outbox", "query"],
        indexes: ["by-created", "by-ord"],
      });
  } catch (error) {
    failure = error;
  }
  try {
    await assertSecondOracles();
  } catch (oracleError) {
    if (!failure) failure = oracleError;
  }
  await second.close().catch(() => {});
  if (failure) throw failure;
});
