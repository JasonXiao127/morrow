import { QueryClient } from "@tanstack/react-query";
import type { PersistedClient } from "@tanstack/react-query-persist-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapData, Task } from "@/api";
import {
  attachBootstrapPersistence,
  buildPersistedBootstrap,
  getPersistedSnapshotTimestamp,
  getSnapshotPersistStatus,
  markQueryCacheRestored,
  persistOptions,
  queryPersister,
  setPersistedSnapshotTimestamp,
  setQueryPersistenceEnabled,
  setSnapshotPersistStatus,
  waitForQueryCacheRestore,
  type AttachedBootstrapPersistence,
} from "@/lib/query-persistence";
import { writeWorkspaceStamp } from "@/lib/workspace-state";
import { removeDoneTasksForList } from "@/lib/task-cache";

describe("query cache restore guard", () => {
  it("does not leave the router waiting after a restore signal", async () => {
    markQueryCacheRestored();
    await expect(waitForQueryCacheRestore(50)).resolves.toBeUndefined();
  });
});

const T0 = 1_700_000_000_000;

function fakeStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    key: (index: number) => [...map.keys()][index] ?? null,
  } as Storage;
}

const makeTask = (id: string, overrides: Partial<Task> = {}): Task => ({
  id,
  title: id,
  rev: 1,
  ...overrides,
});

const makeBootstrap = (overrides: Partial<BootstrapData> = {}): BootstrapData => ({
  user: { id: "u1" },
  workspaceEpoch: 1,
  lists: [{ id: "list-1" }],
  tasks: [],
  settings: {},
  tags: [],
  taskTags: [],
  ...overrides,
});

const taskListPage = (tasks: Task[]) => ({
  pages: [{ tasks, nextCursor: null, hasMore: false, source: "server" }],
  pageParams: [null],
});

function persistedBootstrap(client: PersistedClient): BootstrapData {
  const query = client.clientState.queries.find(
    (entry) => entry.queryKey[0] === "bootstrap",
  );
  if (!query) throw new Error("persisted client has no bootstrap query");
  return query.state.data as BootstrapData;
}

interface Harness {
  client: QueryClient;
  writes: PersistedClient[];
  attached: AttachedBootstrapPersistence;
}

let attached: AttachedBootstrapPersistence | null = null;

function harness(options: { maxBytes?: number; storage?: Storage } = {}): Harness {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const writes: PersistedClient[] = [];
  attached = attachBootstrapPersistence(client, {
    debounceMs: 400,
    maxBytes: options.maxBytes,
    storage: options.storage ?? fakeStorage(),
    writeClient: async (persisted) => {
      writes.push(persisted);
    },
  });
  return { client, writes, attached };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T0));
  setQueryPersistenceEnabled(true);
});

afterEach(() => {
  attached?.detach();
  attached = null;
  setQueryPersistenceEnabled(true);
  setPersistedSnapshotTimestamp(null);
  setSnapshotPersistStatus(null);
  vi.useRealTimers();
});

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("persisted bootstrap on cache change", () => {
  it("persists an externally created task that only entered the tasks cache", async () => {
    const h = harness();
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    // SSE/tasks-query path: the new task renders from the tasks list while
    // the bootstrap cache still holds the pre-create snapshot.
    h.client.setQueryData(
      ["tasks", "list", { view: "today" }],
      taskListPage([makeTask("external"), makeTask("a")]),
    );

    await advance(399);
    expect(h.writes).toHaveLength(0);
    await advance(1);

    expect(h.writes).toHaveLength(1);
    expect(h.writes[0]?.buster).toBe("morrow-v1");
    const ids = persistedBootstrap(h.writes[0]!).tasks.map((task) => task.id);
    expect(ids).toContain("a");
    expect(ids).toContain("external");
  });

  it("does not resurrect cleared checked tasks from a cached detail query", async () => {
    const h = harness();
    const done = makeTask("done-1", {
      title: "Checked",
      listId: "list-1",
      status: "done",
      completedAt: "2026-12-01T10:00:00.000Z",
    });
    h.client.setQueryData(
      ["bootstrap"],
      makeBootstrap({ tasks: [done] }),
    );
    h.client.setQueryData(["tasks", "detail", "done-1"], done);
    await advance(400);

    removeDoneTasksForList(h.client, "list-1");
    await advance(400);

    expect(
      h.client.getQueryData(["tasks", "detail", "done-1"]),
    ).toBeUndefined();
    const last = h.writes.at(-1);
    expect(last).toBeTruthy();
    expect(persistedBootstrap(last!).tasks).toEqual([]);
  });

  it("persists the result of an invalidation refetch of the tasks query", async () => {
    const h = harness();
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    await h.client.fetchQuery({
      queryKey: ["tasks", "list", { view: "inbox" }],
      queryFn: async () => taskListPage([makeTask("via-refetch")]),
    });

    await advance(400);

    expect(h.writes).toHaveLength(1);
    const ids = persistedBootstrap(h.writes[0]!).tasks.map((task) => task.id);
    expect(ids).toContain("via-refetch");
  });

  it("debounce coalesces rapid updates into one write with the latest data", async () => {
    const h = harness();
    h.client.setQueryData(
      ["bootstrap"],
      makeBootstrap({ tasks: [makeTask("a", { title: "old", rev: 1 })] }),
    );
    h.client.setQueryData(
      ["tasks", "list", { view: "today" }],
      taskListPage([makeTask("a", { title: "v1", rev: 2 })]),
    );
    await advance(200);
    h.client.setQueryData(
      ["tasks", "list", { view: "today" }],
      taskListPage([makeTask("a", { title: "v2", rev: 3 })]),
    );
    await advance(399);
    expect(h.writes).toHaveLength(0);

    await advance(1);
    expect(h.writes).toHaveLength(1);
    expect(persistedBootstrap(h.writes[0]!).tasks[0]?.title).toBe("v2");
  });

  it("does not downgrade a bootstrap task with a stale lower-rev cache copy", async () => {
    const h = harness();
    h.client.setQueryData(
      ["bootstrap"],
      makeBootstrap({ tasks: [makeTask("a", { title: "server", rev: 5 })] }),
    );
    h.client.setQueryData(
      ["tasks", "list", { view: "today" }],
      taskListPage([makeTask("a", { title: "stale", rev: 1 })]),
    );

    await advance(400);

    const [task] = persistedBootstrap(h.writes[0]!).tasks;
    expect(task?.title).toBe("server");
    expect(task?.rev).toBe(5);
  });

  it("does not merge from an invalidated tasks cache", async () => {
    const h = harness();
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    h.client.setQueryData(
      ["tasks", "list", { view: "today" }],
      taskListPage([makeTask("a"), makeTask("b")]),
    );
    void h.client.invalidateQueries({ queryKey: ["tasks"] });

    await advance(400);

    const ids = persistedBootstrap(h.writes[0]!).tasks.map((task) => task.id);
    expect(ids).toEqual(["a"]);
  });

  it("live tags query wins in the persisted bootstrap", async () => {
    const h = harness();
    h.client.setQueryData(
      ["bootstrap"],
      makeBootstrap({ tags: [{ id: "old", name: "old" }] }),
    );
    h.client.setQueryData(["tags"], [{ id: "new", name: "new" }]);

    await advance(400);

    const tags = persistedBootstrap(h.writes[0]!).tags ?? [];
    expect(tags.map((tag) => tag.id)).toEqual(["new"]);
  });

  it("workspace stamp mismatch (owner or epoch) blocks persistence", async () => {
    const storage = fakeStorage();
    writeWorkspaceStamp({ userId: "u1", epoch: 1 }, storage);
    const h = harness({ storage });

    h.client.setQueryData(
      ["bootstrap"],
      makeBootstrap({ user: { id: "u2" }, tasks: [makeTask("a")] }),
    );
    await advance(400);
    expect(h.writes).toHaveLength(0);

    h.client.setQueryData(
      ["bootstrap"],
      makeBootstrap({ workspaceEpoch: 2, tasks: [makeTask("a")] }),
    );
    await advance(400);
    expect(h.writes).toHaveLength(0);

    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    await advance(400);
    expect(h.writes).toHaveLength(1);
  });

  it("missing bootstrap never clobbers a previously persisted good snapshot", async () => {
    const h = harness();
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    await advance(400);
    expect(h.writes).toHaveLength(1);

    h.client.removeQueries({ queryKey: ["bootstrap"] });
    h.client.setQueryData(
      ["tasks", "list", { view: "today" }],
      taskListPage([makeTask("b")]),
    );
    await advance(400);

    expect(h.writes).toHaveLength(1);
    expect(buildPersistedBootstrap(h.client, { storage: fakeStorage() })).toBeNull();
  });

  it("stale empty bootstrap does not clobber good data; fresh empty bootstrap does", async () => {
    const h = harness();
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    await advance(400);
    expect(h.writes).toHaveLength(1);

    // A restored/transient empty snapshot older than the good write.
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [] }), {
      updatedAt: T0 - 1_000,
    });
    await advance(400);
    expect(h.writes).toHaveLength(1);

    // A fresh server snapshot saying the workspace is now empty.
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [] }), {
      updatedAt: T0 + 60_000,
    });
    await advance(400);
    expect(h.writes).toHaveLength(2);
    expect(persistedBootstrap(h.writes[1]!).tasks).toEqual([]);
  });

  it("oversize snapshots are skipped instead of replacing the stored one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = harness({ maxBytes: 10 });
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));

    await advance(400);

    expect(h.writes).toHaveLength(0);
    // Bootstrap alone over the cap is a cap failure, honestly reported.
    expect(getSnapshotPersistStatus().status).toBe("cap");
    expect(getSnapshotPersistStatus().bytes).toBeGreaterThan(10);
  });

  it("records error status when the write fails, then ok on the next success", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const writes: PersistedClient[] = [];
    let failWrites = true;
    attached = attachBootstrapPersistence(client, {
      debounceMs: 400,
      storage: fakeStorage(),
      writeClient: async (persisted) => {
        if (failWrites) throw new Error("idb full");
        writes.push(persisted);
      },
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));

    await advance(400);
    expect(writes).toHaveLength(0);
    expect(getSnapshotPersistStatus().status).toBe("error");
    expect(getSnapshotPersistStatus().at).toBe(T0 + 400);

    failWrites = false;
    client.setQueryData(
      ["bootstrap"],
      makeBootstrap({ tasks: [makeTask("a"), makeTask("b")] }),
    );
    await advance(400);
    expect(writes).toHaveLength(1);
    expect(getSnapshotPersistStatus()).toMatchObject({
      status: "ok",
      at: T0 + 800,
    });
    expect(getSnapshotPersistStatus().bytes).toBeGreaterThan(0);
  });

  it("detach cancels a pending debounced write", async () => {
    const h = harness();
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    h.attached.detach();
    attached = null;

    await advance(1_000);

    expect(h.writes).toHaveLength(0);
  });

  it("disabled persistence (session purge) blocks and cancels writes", async () => {
    const h = harness();
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    setQueryPersistenceEnabled(false);
    await advance(1_000);
    expect(h.writes).toHaveLength(0);

    setQueryPersistenceEnabled(true);
    h.client.setQueryData(
      ["tasks", "list", { view: "today" }],
      taskListPage([makeTask("b")]),
    );
    await advance(400);
    expect(h.writes).toHaveLength(1);
    expect(
      persistedBootstrap(h.writes[0]!).tasks.map((task) => task.id),
    ).toContain("b");
  });
});

describe("persisted offline reads (proposals/trash/subtasks)", () => {
  function persistedQuery(client: PersistedClient, key: unknown[]) {
    const wanted = JSON.stringify(key);
    return client.clientState.queries.find(
      (entry) => JSON.stringify(entry.queryKey) === wanted,
    );
  }

  const proposalsList = (ids: string[]) => ({
    proposals: ids.map((id) => ({ id, summary: `Proposal ${id}` })),
  });
  const trashData = {
    tasks: [makeTask("deleted-1")],
    lists: [{ id: "deleted-list" }],
  };
  const subtasks = [{ id: "sub-1", taskId: "a", title: "Step", done: false }];

  it("persists proposal list/detail, trash, and subtasks alongside bootstrap", async () => {
    const h = harness();
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    h.client.setQueryData(["proposals", "pending"], proposalsList(["p1"]));
    h.client.setQueryData(["proposal", "p1"], { proposal: { id: "p1" } });
    h.client.setQueryData(["trash"], trashData);
    h.client.setQueryData(["subtasks", "a"], subtasks);

    await advance(400);

    expect(h.writes).toHaveLength(1);
    const persisted = h.writes[0]!;
    expect(persistedBootstrap(persisted).tasks.map((t) => t.id)).toEqual(["a"]);
    expect(persistedQuery(persisted, ["proposals", "pending"])?.state.data).toEqual(
      proposalsList(["p1"]),
    );
    expect(persistedQuery(persisted, ["proposal", "p1"])?.state.data).toEqual({
      proposal: { id: "p1" },
    });
    expect(persistedQuery(persisted, ["trash"])?.state.data).toEqual(trashData);
    expect(persistedQuery(persisted, ["subtasks", "a"])?.state.data).toEqual(subtasks);
    // Attachments are deliberately not persisted.
    expect(persistedQuery(persisted, ["attachments", "a"])).toBeUndefined();
  });

  it("re-persists when only an extra read changes (bootstrap unchanged)", async () => {
    const h = harness();
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    h.client.setQueryData(["proposals", "pending"], proposalsList(["p1"]));
    await advance(400);
    expect(h.writes).toHaveLength(1);

    h.client.setQueryData(["proposals", "pending"], proposalsList(["p1", "p2"]));
    await advance(400);

    expect(h.writes).toHaveLength(2);
    expect(
      persistedQuery(h.writes[1]!, ["proposals", "pending"])?.state.data,
    ).toEqual(proposalsList(["p1", "p2"]));
  });

  it("stale empty proposals do not clobber a good list; fresh empty does", async () => {
    const h = harness();
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    h.client.setQueryData(["proposals", "pending"], proposalsList(["p1"]));
    await advance(400);
    expect(h.writes).toHaveLength(1);

    h.client.setQueryData(["proposals", "pending"], proposalsList([]), {
      updatedAt: T0 - 1_000,
    });
    await advance(400);
    expect(h.writes).toHaveLength(1);

    h.client.setQueryData(["proposals", "pending"], proposalsList([]), {
      updatedAt: T0 + 60_000,
    });
    await advance(400);
    expect(h.writes).toHaveLength(2);
    expect(
      persistedQuery(h.writes[1]!, ["proposals", "pending"])?.state.data,
    ).toEqual(proposalsList([]));
  });

  it("combined snapshot over the cap sheds extras and persists bootstrap-only", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = harness({ maxBytes: 300 });
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    h.client.setQueryData(["proposals", "pending"], {
      proposals: [{ id: "p1", summary: "x".repeat(1_000) }],
    });

    await advance(400);

    // Bootstrap is never frozen out by oversize extras: it persists alone.
    expect(h.writes).toHaveLength(1);
    expect(persistedBootstrap(h.writes[0]!).tasks.map((t) => t.id)).toEqual(["a"]);
    expect(persistedQuery(h.writes[0]!, ["proposals", "pending"])).toBeUndefined();
    // ...but the cap event is honestly reported, with attempted bytes.
    expect(getSnapshotPersistStatus().status).toBe("cap");
    expect(getSnapshotPersistStatus().bytes).toBeGreaterThan(300);

    // Shrinking the extras back under the cap returns status to ok.
    h.client.setQueryData(["proposals", "pending"], proposalsList(["p1"]));
    await advance(400);
    expect(h.writes).toHaveLength(2);
    expect(persistedQuery(h.writes[1]!, ["proposals", "pending"])?.state.data).toEqual(
      proposalsList(["p1"]),
    );
    expect(getSnapshotPersistStatus().status).toBe("ok");
  });

  it("buildPersistedBootstrap flags shed extras and reports bootstrap-only signature", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    client.setQueryData(["proposals", "pending"], {
      proposals: [{ id: "p1", summary: "x".repeat(1_000) }],
    });
    client.setQueryData(["trash"], trashData);
    client.setQueryData(["subtasks", "a"], subtasks);

    const built = buildPersistedBootstrap(client, {
      maxBytes: 300,
      storage: fakeStorage(),
      now: () => T0,
    });

    expect(built).toBeTruthy();
    expect(built!.shedExtras).toBe(true);
    expect(built!.extras).toEqual({});
    expect(built!.attemptedBytes).toBeGreaterThan(300);
    expect(getSnapshotPersistStatus().status).toBe("cap");
  });

  it("invalidated extra reads are not persisted", async () => {
    const h = harness();
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));
    h.client.setQueryData(["proposals", "pending"], proposalsList(["p1"]));
    void h.client.invalidateQueries({ queryKey: ["proposals"] });

    await advance(400);

    expect(h.writes).toHaveLength(1);
    expect(persistedBootstrap(h.writes[0]!)).toBeTruthy();
    expect(persistedQuery(h.writes[0]!, ["proposals", "pending"])).toBeUndefined();
  });

  it("records the persisted snapshot timestamp on write", async () => {
    const h = harness();
    h.client.setQueryData(["bootstrap"], makeBootstrap({ tasks: [makeTask("a")] }));

    await advance(400);

    expect(h.writes).toHaveLength(1);
    // Fake clock advanced by the 400ms debounce before the write landed.
    expect(getPersistedSnapshotTimestamp()).toBe(T0 + 400);
  });

  it("dehydrate options include the offline reads but not attachments", () => {
    const should = persistOptions.dehydrateOptions.shouldDehydrateQuery;
    const success = { status: "success" };
    expect(should({ queryKey: ["proposals", "pending"], state: success })).toBe(true);
    expect(should({ queryKey: ["proposal", "p1"], state: success })).toBe(true);
    expect(should({ queryKey: ["trash"], state: success })).toBe(true);
    expect(should({ queryKey: ["subtasks", "a"], state: success })).toBe(true);
    expect(should({ queryKey: ["attachments", "a"], state: success })).toBe(false);
    expect(
      should({ queryKey: ["proposals", "pending"], state: { status: "pending" } }),
    ).toBe(false);
  });
});

describe("queryPersister guard path", () => {
  it("skips clients without a valid bootstrap instead of writing empty state", async () => {
    expect(persistOptions.buster).toBe("morrow-v1");
    await expect(
      queryPersister.persistClient({
        timestamp: T0,
        buster: "morrow-v1",
        clientState: { queries: [], mutations: [] },
      }),
    ).resolves.toBeUndefined();

    const malformed = {
      timestamp: T0,
      buster: "morrow-v1",
      clientState: {
        queries: [
          {
            queryHash: '["bootstrap"]',
            queryKey: ["bootstrap"],
            state: {
              status: "success",
              data: { tasks: "not-an-array", lists: [] },
              dataUpdatedAt: T0,
              isInvalidated: false,
            },
          },
        ],
        mutations: [],
      },
    } as unknown as PersistedClient;
    await expect(queryPersister.persistClient(malformed)).resolves.toBeUndefined();
  });
});
