// @vitest-environment jsdom
/**
 * Offline reads hardening: persisted proposals/trash data renders with its
 * error affordance suppressed, TaskDetail swaps non-persisted attachments /
 * delivery-ledger errors for an explicit "Unavailable offline" state (never
 * empty-as-if-none), and the offline banner stamps the snapshot save time.
 */
import type { ReactNode } from "react";
import {
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Proposal } from "@/api";

const mocks = vi.hoisted(() => ({
  online: true,
  proposalsList: vi.fn(),
  trashList: vi.fn(),
  navigate: vi.fn(),
  updateMutateAsync: vi.fn(async (input: unknown) => input),
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    proposalsApi: {
      ...actual.proposalsApi,
      list: mocks.proposalsList,
    },
    trashApi: {
      ...actual.trashApi,
      list: mocks.trashList,
    },
  };
});

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock("@/lib/hooks", () => ({
  useOnline: () => mocks.online,
  useOutboxState: () => ({
    count: 0,
    conflicts: 0,
    records: [],
    syncing: false,
    lastSyncedAt: null,
    refresh: vi.fn(),
  }),
}));

vi.mock("@/components/OutboxPanel", () => ({
  OutboxPanel: () => null,
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  Link: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    user: { id: "u1", timezone: "UTC" },
    lists: [],
    settings: {},
  }),
  useDeleteTask: () => ({ mutate: vi.fn(), isPending: false }),
  useTaskActions: () => ({
    complete: vi.fn(),
    reopen: vi.fn(),
    snooze: vi.fn(),
    skip: vi.fn(),
    completing: false,
    snoozing: false,
    skipping: false,
    reopening: false,
  }),
  useUpdateTask: () => ({
    mutateAsync: mocks.updateMutateAsync,
    isPending: false,
  }),
}));

vi.mock("@/lib/undo", () => ({
  useUndoState: () => ({ canUndo: false, undo: vi.fn() }),
}));

vi.mock("@/lib/shortcuts", () => ({
  TASK_FIELD_EVENT: "morrow:task-field",
}));

vi.mock("@/components/DeliveryLedger", () => ({
  DeliveryLedger: () => <div>ledger-live</div>,
}));

vi.mock("@/components/DialogFrame", () => ({
  DialogFrame: ({
    open,
    children,
  }: {
    open: boolean;
    children?: ReactNode;
  }) => (open ? <div>{children}</div> : null),
}));

vi.mock("@/components/Markdown", () => ({
  Markdown: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({ openHermesWithPrompt: vi.fn() }),
}));

// Sentinels mirror the real sections' empty fallbacks closely enough to
// prove TaskDetail replaces them (rather than rendering empty) offline.
vi.mock("@/components/TaskExtras", () => ({
  AttachmentSection: () => <div>attachments-live</div>,
  SubtaskSection: () => <div>subtasks-live</div>,
  TaskTagsSection: () => null,
}));

vi.mock("@radix-ui/react-dropdown-menu", () => {
  const Root = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const Trigger = ({
    children,
  }: {
    children?: ReactNode;
  }) => <>{children}</>;
  const Portal = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const Content = ({ children }: { children?: ReactNode }) => (
    <div role="menu">{children}</div>
  );
  const Item = ({
    children,
    onSelect,
  }: {
    children?: ReactNode;
    onSelect?: () => void;
  }) => (
    <button type="button" onClick={onSelect}>
      {children}
    </button>
  );
  const Separator = () => <hr />;
  return { Root, Trigger, Portal, Content, Item, Separator };
});

import { OfflineBanner } from "@/components/OfflineBanner";
import { TaskDetail } from "@/components/TaskDetail";
import { RecentlyDeletedPage } from "@/pages/RecentlyDeletedPage";
import { useProposals } from "@/lib/proposals";
import {
  setPersistedSnapshotTimestamp,
  setSnapshotPersistStatus,
} from "@/lib/query-persistence";
import { makeTask } from "./helpers.js";

if (typeof globalThis.requestAnimationFrame !== "function") {
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    value: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    writable: true,
  });
}

function makeProposal(id: string): Proposal {
  return {
    id,
    conversationId: "conv-1",
    summary: `Proposal ${id}`,
    operations: [],
    baseRev: 1,
    payloadHash: `hash-${id}`,
    expiresAt: "2026-11-15T00:00:00.000Z",
    status: "pending",
    appliedRev: null,
    appliedActivityId: null,
    createdAt: "2026-11-14T00:00:00.000Z",
    updatedAt: "2026-11-14T00:00:00.000Z",
    rev: 1,
    preview: [],
  };
}

function wrapperFor(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
}

function makeClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

async function seedQueryError(client: QueryClient, key: unknown[]): Promise<void> {
  await client
    .fetchQuery({
      queryKey: key,
      queryFn: async () => {
        throw new TypeError("Failed to fetch");
      },
      retry: false,
    })
    .catch(() => undefined);
}

beforeEach(() => {
  mocks.online = true;
  mocks.proposalsList.mockReset();
  mocks.trashList.mockReset();
});

afterEach(() => {
  cleanup();
  setPersistedSnapshotTimestamp(null);
  setSnapshotPersistStatus(null);
  mocks.online = true;
});

describe("proposals offline reads", () => {
  it("keeps last-known proposals and suppresses the error when a refetch fails", async () => {
    const client = makeClient();
    client.setQueryData(
      ["proposals", "pending"],
      { proposals: [makeProposal("p1")] },
      { updatedAt: 0 },
    );
    mocks.proposalsList.mockRejectedValue(new TypeError("Failed to fetch"));

    const { result } = renderHook(() => useProposals("pending"), {
      wrapper: wrapperFor(client),
    });

    await waitFor(() => expect(mocks.proposalsList).toHaveBeenCalled());
    await waitFor(() =>
      expect(result.current.data?.proposals[0]?.id).toBe("p1"),
    );
    expect(result.current.isError).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("refetches a just-fetched persisted proposal list on mount", async () => {
    const client = makeClient();
    client.setQueryData(
      ["proposals", "pending"],
      { proposals: [] },
      { updatedAt: Date.now() },
    );
    mocks.proposalsList.mockResolvedValue({
      proposals: [makeProposal("p1")],
    });

    const { result } = renderHook(() => useProposals("pending"), {
      wrapper: wrapperFor(client),
    });

    await waitFor(() => expect(mocks.proposalsList).toHaveBeenCalled());
    await waitFor(() =>
      expect(result.current.data?.proposals[0]?.id).toBe("p1"),
    );
  });

  it("still surfaces a first-load failure when nothing is cached", async () => {
    const client = makeClient();
    mocks.proposalsList.mockRejectedValue(new TypeError("Failed to fetch"));

    const { result } = renderHook(() => useProposals("pending"), {
      wrapper: wrapperFor(client),
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
  });
});

describe("trash offline reads", () => {
  it("renders persisted trash contents instead of the error state offline", async () => {
    const client = makeClient();
    client.setQueryData(
      ["trash"],
      {
        tasks: [
          {
            ...makeTask({ id: "deleted-1", title: "Deleted task" }),
            deletedAt: "2026-07-15T00:00:00.000Z",
          },
        ],
        lists: [],
      },
      { updatedAt: 0 },
    );
    mocks.trashList.mockRejectedValue(new TypeError("Failed to fetch"));

    render(
      <QueryClientProvider client={client}>
        <RecentlyDeletedPage />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByText("Deleted task")).toBeTruthy(),
    );
    expect(mocks.trashList).toHaveBeenCalled();
    expect(screen.queryByText("This view couldn’t load")).toBeNull();
    expect(screen.queryByText("The bin is empty.")).toBeNull();
  });
});

describe("RecentlyDeleted purge dialog", () => {
  it("clears the typed confirmation and step-up password between targets", async () => {
    const client = makeClient();
    mocks.trashList.mockResolvedValue({
      tasks: [
        {
          ...makeTask({ id: "deleted-1", title: "Alpha" }),
          deletedAt: "2026-07-15T00:00:00.000Z",
        },
        {
          ...makeTask({ id: "deleted-2", title: "Beta" }),
          deletedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
      lists: [],
    });

    render(
      <QueryClientProvider client={client}>
        <RecentlyDeletedPage />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText("Alpha")).toBeTruthy());

    fireEvent.click(screen.getAllByRole("button", { name: "Purge" })[0]!);
    const firstConfirm = screen.getByLabelText(
      "Type “Alpha” to confirm",
    ) as HTMLInputElement;
    fireEvent.change(firstConfirm, { target: { value: "Alpha" } });
    fireEvent.change(screen.getByLabelText("Password (step-up)"), {
      target: { value: "secret-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(screen.getAllByRole("button", { name: "Purge" })[1]!);
    expect(
      (
        screen.getByLabelText(
          "Type “Beta” to confirm",
        ) as HTMLInputElement
      ).value,
    ).toBe("");
    expect(
      (screen.getByLabelText("Password (step-up)") as HTMLInputElement).value,
    ).toBe("");
  });
});

describe("TaskDetail unavailable-offline sections", () => {
  it("shows Unavailable offline for attachments and ledger on offline error", async () => {
    const client = makeClient();
    const task = makeTask({ id: "task-1", title: "Offline task" });
    await seedQueryError(client, ["attachments", "task-1"]);
    await seedQueryError(client, ["tasks", "ledger", "task-1"]);
    mocks.online = false;

    render(
      <QueryClientProvider client={client}>
        <TaskDetail task={task} lists={[]} />
      </QueryClientProvider>,
    );

    const unavailable = await screen.findAllByText(/Unavailable offline/);
    expect(unavailable).toHaveLength(2);
    expect(screen.queryByText("attachments-live")).toBeNull();
    expect(screen.queryByText("ledger-live")).toBeNull();
    // Subtasks are not swapped by TaskDetail; persisted cache feeds them.
    expect(screen.getByText("subtasks-live")).toBeTruthy();
  });

  it("renders the live sections when their queries have not failed", async () => {
    const client = makeClient();
    const task = makeTask({ id: "task-1", title: "Online task" });

    render(
      <QueryClientProvider client={client}>
        <TaskDetail task={task} lists={[]} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("attachments-live")).toBeTruthy();
    expect(screen.getByText("ledger-live")).toBeTruthy();
    expect(screen.queryByText(/Unavailable offline/)).toBeNull();
  });
});

describe("offline banner snapshot age", () => {
  it("shows Saved HH:MM · offline from the persisted snapshot timestamp", () => {
    mocks.online = false;
    setPersistedSnapshotTimestamp(new Date(2026, 0, 15, 9, 41).getTime());
    const client = makeClient();

    render(
      <QueryClientProvider client={client}>
        <OfflineBanner />
      </QueryClientProvider>,
    );

    expect(screen.getByText(/Saved 09:41 · offline/)).toBeTruthy();
    expect(screen.getByText(/New changes save on this device/)).toBeTruthy();
  });

  it("does not claim new changes save locally when the snapshot hit the cap; shows last-saved instead", () => {
    mocks.online = false;
    setPersistedSnapshotTimestamp(new Date(2026, 0, 15, 9, 41).getTime());
    setSnapshotPersistStatus({ status: "cap", bytes: 20_000_000, at: Date.now() });
    const client = makeClient();

    render(
      <QueryClientProvider client={client}>
        <OfflineBanner />
      </QueryClientProvider>,
    );

    expect(screen.getByText(/Saved 09:41 · offline/)).toBeTruthy();
    expect(screen.getByText(/Offline snapshot may be stale/)).toBeTruthy();
    expect(screen.queryByText(/New changes save on this device/)).toBeNull();
  });

  it("does not claim new changes save locally when the snapshot save errored", () => {
    mocks.online = false;
    setPersistedSnapshotTimestamp(new Date(2026, 0, 15, 9, 41).getTime());
    setSnapshotPersistStatus({ status: "error", bytes: 1234, at: Date.now() });
    const client = makeClient();

    render(
      <QueryClientProvider client={client}>
        <OfflineBanner />
      </QueryClientProvider>,
    );

    expect(screen.getByText(/Offline snapshot may be stale/)).toBeTruthy();
    expect(screen.queryByText(/New changes save on this device/)).toBeNull();
  });

  it("omits the saved stamp online", () => {
    mocks.online = true;
    setPersistedSnapshotTimestamp(new Date(2026, 0, 15, 9, 41).getTime());
    const client = makeClient();

    const { container } = render(
      <QueryClientProvider client={client}>
        <OfflineBanner />
      </QueryClientProvider>,
    );

    // Nothing pending + online: banner hidden entirely.
    expect(container.textContent).not.toContain("Saved 09:41");
  });
});
