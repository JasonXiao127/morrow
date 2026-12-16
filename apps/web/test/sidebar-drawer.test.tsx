// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const today = new Date().toISOString().slice(0, 10);

const state = vi.hoisted(() => ({
  push: {
    loading: false,
    supported: true,
    secureContext: true,
    permission: "default",
    subscribed: false,
  },
  tasks: [
    {
      id: "t1",
      listId: "list-work",
      status: "open",
      dueDate: new Date().toISOString().slice(0, 10),
    },
    {
      id: "t2",
      listId: "list-work",
      status: "open",
      dueDate: new Date().toISOString().slice(0, 10),
    },
    { id: "t3", listId: null, status: "open", dueDate: null },
  ],
  lists: [
    { id: "list-work", name: "Work", sortKey: "V1" },
    { id: "list-personal", name: "Personal", sortKey: "V2" },
  ],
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
  useNavigate: () => vi.fn(),
  useRouterState: ({
    select,
  }: {
    select: (state: { location: { pathname: string } }) => unknown;
  }) => select({ location: { pathname: "/today" } }),
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    tasks: state.tasks,
    lists: state.lists,
    tags: [],
    user: { id: "u1", username: "owner", timezone: "UTC" },
  }),
  useUpdateList: () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(async () => undefined),
    isPending: false,
  }),
  useDeleteList: () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(async () => undefined),
    isPending: false,
  }),
}));

vi.mock("@/lib/push", () => ({
  usePushStatus: () => state.push,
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

// Radix probes these in jsdom; harmless stand-ins (cf. sidebar-actions tests).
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
import { SlideOver } from "@/components/SlideOver";

function warningDots(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll("span")].filter((span) =>
    span.className.includes("bg-warning"),
  );
}

afterEach(() => {
  cleanup();
  state.push = {
    loading: false,
    supported: true,
    secureContext: true,
    permission: "default",
    subscribed: false,
  };
  // Restore the seeded due-today tasks for the count rule.
  state.tasks = [
    { id: "t1", listId: "list-work", status: "open", dueDate: today },
    { id: "t2", listId: "list-work", status: "open", dueDate: today },
    { id: "t3", listId: null, status: "open", dueDate: null },
  ];
});

describe("SidebarNavItem push indicator", () => {
  it("expanded: exactly one trailing dot, named on the link", () => {
    render(<Sidebar collapsed={false} onToggle={() => undefined} />);
    const settings = screen.getByRole("link", {
      name: /Settings, Notifications need attention/,
    });
    expect(warningDots(settings)).toHaveLength(1);
    expect(
      warningDots(settings)[0]?.className.includes("ml-auto"),
    ).toBe(true);
  });

  it("collapsed: exactly one icon dot, attention in the accessible name", () => {
    render(<Sidebar collapsed onToggle={() => undefined} />);
    const settings = screen.getByRole("link", {
      name: /Settings, Notifications need attention/,
    });
    expect(warningDots(settings)).toHaveLength(1);
    expect(
      warningDots(settings)[0]?.className.includes("absolute"),
    ).toBe(true);
  });

  it("no dot and plain name when notifications are healthy", () => {
    state.push = {
      loading: false,
      supported: true,
      secureContext: true,
      permission: "granted",
      subscribed: true,
    };
    render(<Sidebar collapsed={false} onToggle={() => undefined} />);
    const settings = screen.getByRole("link", { name: "Settings" });
    expect(warningDots(settings)).toHaveLength(0);
  });
});

describe("Sidebar header affordances", () => {
  it("overlay (mobile drawer): single Close navigation button, safe-top header", () => {
    const onToggle = vi.fn();
    render(<Sidebar collapsed={false} overlay onToggle={onToggle} />);
    const close = screen.getByRole("button", { name: "Close navigation" });
    expect(
      screen.queryByRole("button", { name: "Collapse sidebar" }),
    ).toBeNull();
    expect(close.getAttribute("aria-expanded")).toBeNull();
    // The surviving header row carries the safe-area utility.
    expect(close.parentElement?.className.includes("safe-top")).toBe(true);
    fireEvent.click(close);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("desktop rail: Collapse sidebar remains, no Close navigation", () => {
    render(<Sidebar collapsed={false} onToggle={() => undefined} />);
    expect(
      screen.getByRole("button", { name: "Collapse sidebar" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Close navigation" }),
    ).toBeNull();
  });
});

describe("Sidebar counts", () => {
  it("omits zero counts everywhere (pinned rule): zero list shows no count", () => {
    render(<Sidebar collapsed={false} onToggle={() => undefined} />);
    const sidebar = screen.getByLabelText("Primary");
    const scoped = within(sidebar);
    // Work has 2 open tasks due today; Personal has none.
    expect(
      (scoped.getByText("Work").closest("a")?.textContent ?? "").replace(
        /\s+/g,
        " ",
      ),
    ).toContain("2");
    expect(
      (scoped.getByText("Personal").closest("a")?.textContent ?? "").replace(
        /\s+/g,
        " ",
      ).trim(),
    ).toBe("Personal");
    // Nav rows follow the same rule: Today=2 shown, Upcoming=0 omitted.
    expect(
      (scoped.getByText("Today").closest("a")?.textContent ?? "").replace(
        /\s+/g,
        " ",
      ),
    ).toContain("2");
    expect(
      (scoped.getByText("Upcoming").closest("a")?.textContent ?? "").replace(
        /\s+/g,
        " ",
      ).trim(),
    ).toBe("Upcoming");
  });
});

describe("Sidebar drawer close-on-activate", () => {
  it("overlay: tapping the current route's nav item still closes the drawer", () => {
    const onToggle = vi.fn();
    // Router mock reports pathname "/today" — Today is the current route,
    // so no pathname change follows the click (the same-route tap case).
    render(<Sidebar collapsed={false} overlay onToggle={onToggle} />);
    fireEvent.click(screen.getByText("Today").closest("a") as HTMLElement);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("desktop rail: nav activation does not fire the collapse toggle", () => {
    const onToggle = vi.fn();
    render(<Sidebar collapsed={false} onToggle={onToggle} />);
    fireEvent.click(screen.getByText("Today").closest("a") as HTMLElement);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("overlay: list link activation closes the drawer", () => {
    const onToggle = vi.fn();
    render(<Sidebar collapsed={false} overlay onToggle={onToggle} />);
    fireEvent.click(screen.getByText("Work").closest("a") as HTMLElement);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

describe("Sidebar drawer scroll structure", () => {
  it("header/footer shrink-0, nav is the contained scroller", () => {
    render(<Sidebar collapsed={false} overlay onToggle={() => undefined} />);
    const aside = screen.getByLabelText("Primary");
    expect(aside.className.includes("flex-1")).toBe(true);
    expect(aside.className.includes("min-h-0")).toBe(true);
    const nav = screen.getByRole("navigation", { name: "Main navigation" });
    expect(nav.className.includes("min-h-0")).toBe(true);
    expect(nav.className.includes("overscroll-contain")).toBe(true);
    const close = screen.getByRole("button", { name: "Close navigation" });
    expect(close.parentElement?.className.includes("shrink-0")).toBe(true);
    expect(aside.lastElementChild?.className.includes("shrink-0")).toBe(true);
  });
});

describe("SlideOver primary-nav drawer", () => {
  it("left panel matches the 236px sidebar and hideHeader drops the band", () => {
    render(
      <SlideOver
        open
        onOpenChange={() => undefined}
        title="Navigation"
        side="left"
        hideHeader
        id="primary-navigation-drawer"
      >
        <p>Drawer body</p>
      </SlideOver>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.id).toBe("primary-navigation-drawer");
    expect(dialog.className.includes("w-[min(236px,85vw)]")).toBe(true);
    // Stacking scale: panel below DialogFrame dialogs (51) and menus (60)
    // so drawer-opened layers paint above it.
    expect(dialog.className.includes("z-[45]")).toBe(true);
    expect(
      document
        .querySelector(".dialog-overlay")
        ?.className.includes("z-[44]"),
    ).toBe(true);
    expect(
      screen.queryByRole("button", { name: "Close panel" }),
    ).toBeNull();
    // Accessible dialog name survives via the visually-hidden title.
    expect(screen.getAllByText("Navigation").length).toBeGreaterThan(0);
    expect(screen.getByText("Drawer body")).toBeTruthy();
  });

  it("right rail keeps its header band and 360px panel by default", () => {
    render(
      <SlideOver
        open
        onOpenChange={() => undefined}
        title="Overview"
        side="right"
      >
        <p>Rail body</p>
      </SlideOver>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.className.includes("w-[min(360px,92vw)]")).toBe(true);
    expect(dialog.className.includes("z-[45]")).toBe(true);
    expect(
      screen.getByRole("button", { name: "Close panel" }),
    ).toBeTruthy();
  });

  it("swipe-left closes the left drawer; vertical scroll does not", () => {
    const onOpenChange = vi.fn();
    render(
      <SlideOver
        open
        onOpenChange={onOpenChange}
        title="Navigation"
        side="left"
        hideHeader
      >
        <p>Drawer body</p>
      </SlideOver>,
    );
    const dialog = screen.getByRole("dialog");
    // Vertical-dominant movement (inner nav scrolling): no close. Touch
    // events are hand-built because jsdom's TouchEvent has an empty
    // TouchList and Radix's scroll lock reads touches[0] on touchend.
    const touch = (type: string, x: number, y: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const point = [{ clientX: x, clientY: y }];
      Object.defineProperties(event, {
        touches: { value: point },
        changedTouches: { value: point },
      });
      dialog.dispatchEvent(event);
    };
    touch("touchstart", 200, 300);
    touch("touchend", 195, 180);
    expect(onOpenChange).not.toHaveBeenCalled();
    // Horizontal-dominant leftward flick past the threshold: closes.
    touch("touchstart", 200, 300);
    touch("touchend", 80, 305);
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("ignores swipes starting on text-entry surfaces or data-no-swipe; buttons still close", () => {
    const onOpenChange = vi.fn();
    render(
      <SlideOver
        open
        onOpenChange={onOpenChange}
        title="Navigation"
        side="left"
        hideHeader
      >
        <label htmlFor="drawer-search">Search</label>
        <input id="drawer-search" />
        <div data-no-swipe="true">Hands off</div>
        <button type="button">Nav row</button>
      </SlideOver>,
    );
    const swipeFrom = (target: Element) => {
      const fire = (type: string, x: number, y: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        const point = [{ clientX: x, clientY: y }];
        Object.defineProperties(event, {
          touches: { value: point },
          changedTouches: { value: point },
        });
        target.dispatchEvent(event);
      };
      fire("touchstart", 200, 300);
      fire("touchend", 80, 305);
    };

    // Text entry: a horizontal touch is a caret/selection drag, not a close.
    swipeFrom(screen.getByLabelText("Search"));
    expect(onOpenChange).not.toHaveBeenCalled();
    // Explicit opt-out region.
    swipeFrom(screen.getByText("Hands off"));
    expect(onOpenChange).not.toHaveBeenCalled();
    // Buttons intentionally still allowed: nav rows are buttons.
    swipeFrom(screen.getByRole("button", { name: "Nav row" }));
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
