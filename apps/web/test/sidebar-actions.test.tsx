// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  updateMutate: vi.fn(),
  updateMutateAsync: vi.fn(async () => undefined),
  deleteMutate: vi.fn(),
  deleteMutateAsync: vi.fn(async () => undefined),
  // Seeded per-test by the Inbox-count cases below; reset in afterEach.
  tasks: [] as Array<{
    id: string;
    listId: string | null;
    status: string;
    dueDate: string | null;
    dueAt?: string | null;
    allDay?: boolean;
    nextOccurrenceAt?: string | null;
    nextOccurrenceLocal?: string | null;
  }>,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params: _params,
    children,
    ...props
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
    className?: string;
    "aria-label"?: string;
    "aria-current"?: boolean | "page" | "true" | "false";
    "data-list-color"?: string;
  }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useNavigate: () => mocks.navigate,
  useRouterState: ({
    select,
  }: {
    select: (state: { location: { pathname: string } }) => unknown;
  }) => select({ location: { pathname: "/today" } }),
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    tasks: mocks.tasks,
    lists: [{ id: "list-1", name: "Work", sortKey: "V1" }],
    tags: [],
    user: { id: "u1", username: "owner", timezone: "UTC" },
  }),
  useUpdateList: () => ({
    mutate: mocks.updateMutate,
    mutateAsync: mocks.updateMutateAsync,
    isPending: false,
  }),
  useDeleteList: () => ({
    mutate: mocks.deleteMutate,
    mutateAsync: mocks.deleteMutateAsync,
    isPending: false,
  }),
}));

vi.mock("@/lib/push", () => ({
  usePushStatus: () => ({
    loading: false,
    supported: false,
    secureContext: true,
    permission: "default",
    subscribed: false,
  }),
}));

vi.mock("@/lib/session", () => ({
  endSession: vi.fn(async () => undefined),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/components/DialogFrame", () => ({
  DialogFrame: ({
    open,
    children,
  }: {
    open: boolean;
    children?: ReactNode;
  }) => (open ? <div role="dialog">{children}</div> : null),
}));

vi.mock("@/components/BrandMark", () => ({
  BrandMark: () => <span aria-hidden="true">◆</span>,
}));

vi.mock("@/components/Hint", () => ({
  Hint: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/NewListDialog", () => ({
  NewListDialog: () => null,
}));

// Radix dropdowns probe these in jsdom; harmless stand-ins (cf. task-row tests).
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, "ResizeObserver", {
  value: ResizeObserverStub,
  writable: true,
});
Object.defineProperty(Element.prototype, "hasPointerCapture", {
  value: () => false,
  writable: true,
});
Object.defineProperty(Element.prototype, "setPointerCapture", {
  value: () => {},
  writable: true,
});
Object.defineProperty(Element.prototype, "releasePointerCapture", {
  value: () => {},
  writable: true,
});
Object.defineProperty(Element.prototype, "scrollIntoView", {
  value: () => {},
  writable: true,
});

import { Sidebar } from "@/components/Sidebar";

afterEach(() => {
  cleanup();
  mocks.tasks = [];
});

/**
 * Text of the Inbox nav link ("Inbox" when the count is zero/omitted).
 * Label and count are sibling spans, so textContent concatenates them with
 * no whitespace node ("Inbox1") — same pattern as sidebar-drawer counts.
 */
function inboxLinkText(): string {
  const sidebar = screen.getByLabelText("Primary");
  const inbox = within(sidebar).getByText("Inbox").closest("a");
  return (inbox?.textContent ?? "").replace(/\s+/g, " ").trim();
}

describe("Sidebar list actions label", () => {
  it("uses the distinct sidebar label, not the header-style label, for a list", () => {
    render(<Sidebar collapsed={false} onToggle={() => undefined} />);

    const sidebar = screen.getByLabelText("Primary");
    const scoped = within(sidebar);

    expect(
      scoped.getByRole("button", { name: "Sidebar actions for Work" }),
    ).toBeTruthy();
    expect(
      scoped.queryByRole("button", { name: /^Actions for Work$/ }),
    ).toBeNull();

    // Belt-and-braces on the raw accessible names in sidebar scope: the
    // header-style label (ListPage's `Actions for …`) must not appear here.
    const ariaLabels = scoped
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label"));
    expect(ariaLabels).toContain("Sidebar actions for Work");
    expect(ariaLabels).not.toContain("Actions for Work");
  });
});

// Sidebar's inbox count is the inline predicate
// `!task.listId && !taskDayKey(task, zone)` over open tasks (Sidebar.tsx):
// Inbox means unfiled AND undated. These render-level cases pin each leg —
// a list-assigned undated task belongs to its list, and a dated unfiled
// task belongs to Today/Upcoming, so neither increments the Inbox badge
// (zero counts are omitted by SidebarNavItem, hence bare "Inbox").
describe("Sidebar Inbox count predicate", () => {
  it("counts an unfiled undated open task in Inbox", () => {
    mocks.tasks = [
      {
        id: "t-inbox",
        listId: null,
        status: "open",
        dueDate: null,
        dueAt: null,
      },
    ];
    render(<Sidebar collapsed={false} onToggle={() => undefined} />);
    expect(inboxLinkText()).toBe("Inbox1");
  });

  it("does not count a list-assigned undated task in Inbox", () => {
    mocks.tasks = [
      {
        id: "t-list-undated",
        listId: "list-1",
        status: "open",
        dueDate: null,
        dueAt: null,
      },
    ];
    render(<Sidebar collapsed={false} onToggle={() => undefined} />);
    expect(inboxLinkText()).toBe("Inbox");
  });

  it("does not count a dated unfiled task in Inbox", () => {
    mocks.tasks = [
      {
        id: "t-dated-unfiled",
        listId: null,
        status: "open",
        dueDate: "2099-01-01",
        dueAt: null,
      },
    ];
    render(<Sidebar collapsed={false} onToggle={() => undefined} />);
    expect(inboxLinkText()).toBe("Inbox");
  });
});
