// @vitest-environment jsdom
/**
 * OutboxPanel kind labels: every kind in the outbox v3 union
 * (`OutboxKind` in `lib/idb.ts`) must render a human label instead of
 * falling back to the raw kind string. The panel's map is typed
 * `Record<OutboxKind, string>`, so a new kind without a label also fails
 * web typecheck; this test is the runtime completeness guard.
 */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxKind, OutboxRecord } from "@/lib/idb";

/** Mirrors the `OutboxKind` union in `apps/web/src/lib/idb.ts` (v3). */
const ALL_OUTBOX_KINDS: OutboxKind[] = [
  "create",
  "update",
  "complete",
  "snooze",
  "skip",
  "delete",
  "subtask.create",
  "subtask.update",
  "subtask.delete",
  "tag.create",
  "tag.update",
  "tag.delete",
  "task-tags.set",
  "list.create",
  "list.update",
  "list.delete",
  "list.clear-checked",
  "daily-note.put",
  "settings.patch",
];

const mocks = vi.hoisted(() => ({
  records: [] as OutboxRecord[],
}));

vi.mock("@/lib/hooks", () => ({
  useOutboxState: () => ({
    count: mocks.records.length,
    conflicts: 0,
    records: mocks.records,
    syncing: false,
    lastSyncedAt: null,
    refresh: vi.fn(),
  }),
}));

vi.mock("@/lib/outbox", () => ({
  discardOutbox: vi.fn(),
  replayOutbox: vi.fn(),
  retryOutboxRecord: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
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

import { KIND_LABEL, OutboxPanel } from "@/components/OutboxPanel";
import { retryOutboxRecord } from "@/lib/outbox";

beforeEach(() => {
  mocks.records = [];
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("OutboxPanel kind labels", () => {
  it("has a non-raw human label for every outbox kind", () => {
    expect(Object.keys(KIND_LABEL).sort()).toEqual(
      [...ALL_OUTBOX_KINDS].sort(),
    );
    for (const kind of ALL_OUTBOX_KINDS) {
      const label = KIND_LABEL[kind];
      expect(label, `${kind} should have a label`).toBeTruthy();
      expect(label, `${kind} label must not be the raw kind`).not.toBe(kind);
    }
    // Labels stay distinguishable in the queued-change list.
    expect(new Set(Object.values(KIND_LABEL)).size).toBe(
      ALL_OUTBOX_KINDS.length,
    );
  });

  it("renders human labels, not raw kinds, for queued ops", () => {
    mocks.records = ALL_OUTBOX_KINDS.map((kind, index) => ({
      opId: `op-${index}`,
      kind,
      entityId: `entity-${index}`,
      payload: { taskTitle: `Queued change ${index + 1}` },
      createdAt: "2026-07-15T10:00:00.000Z",
      attempts: 0,
    }));

    render(
      <QueryClientProvider client={new QueryClient()}>
        <OutboxPanel open onOpenChange={() => undefined} />
      </QueryClientProvider>,
    );

    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(ALL_OUTBOX_KINDS.length);
    ALL_OUTBOX_KINDS.forEach((kind, index) => {
      const text = items[index]?.textContent ?? "";
      expect(text, `${kind} should render its label`).toContain(
        KIND_LABEL[kind],
      );
      expect(text, `${kind} must not render the raw kind`).not.toContain(kind);
    });
  });

  it("offers Keep mine for a permanent non-conflict replay error too", () => {
    mocks.records = [
      {
        opId: "op-error",
        kind: "complete",
        entityId: "task-1",
        payload: { rev: 1 },
        createdAt: "2026-07-15T10:00:00.000Z",
        attempts: 1,
        conflict: false,
        lastError: "The server rejected this change.",
      },
    ];
    render(
      <QueryClientProvider client={new QueryClient()}>
        <OutboxPanel open onOpenChange={() => undefined} />
      </QueryClientProvider>,
    );

    const keepMine = screen.getByRole("button", { name: "Keep mine" });
    expect(screen.getByRole("button", { name: /Discard/ })).toBeTruthy();
    fireEvent.click(keepMine);
    expect(retryOutboxRecord).toHaveBeenCalledWith("op-error");
  });
});
