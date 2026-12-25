// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  openPalette: vi.fn(),
  openSidebar: vi.fn(),
  openProposal: vi.fn(),
  openCalendar: vi.fn(),
  openHermes: vi.fn(),
  openInspector: vi.fn(),
  toggleRail: vi.fn(),
  toggleSidebar: vi.fn(),
  navigate: vi.fn(),
  state: {
    canUseProposals: true,
    hermesAvailable: true,
    pending: [] as Array<{ id: string; summary: string }>,
    selectedTaskId: null as string | null,
    railVisible: false,
    sidebarOpen: false,
  },
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    children,
    ...props
  }: {
    to: string;
    children?: React.ReactNode;
    className?: string;
    "aria-label"?: string;
    title?: string;
  }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useNavigate: () => mocks.navigate,
}));

vi.mock("@/lib/hooks", () => ({
  useNow: () => Date.now(),
  useOnline: () => true,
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

vi.mock("@/lib/outbox", () => ({
  replayOutbox: vi.fn(async () => undefined),
}));

vi.mock("@/lib/mcp", () => ({
  canUseMcpProposals: () => mocks.state.canUseProposals,
}));

vi.mock("@/lib/queries", () => ({
  useBootstrapQuery: () => ({
    data: {},
    dataUpdatedAt: 1000,
    isFetching: false,
    isError: false,
    refetch: vi.fn(async () => undefined),
  }),
}));

vi.mock("@/lib/proposals", () => ({
  usePendingProposals: () => ({
    data: { proposals: mocks.state.pending },
  }),
}));

vi.mock("@/lib/hermes", () => ({
  useHermesSettings: () => ({
    data: { available: mocks.state.hermesAvailable },
  }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({
    openPalette: mocks.openPalette,
    openSidebar: mocks.openSidebar,
    openProposal: mocks.openProposal,
    openCalendar: mocks.openCalendar,
    openHermes: mocks.openHermes,
    openInspector: mocks.openInspector,
    railTab: null,
    railVisible: mocks.state.railVisible,
    sidebarCollapsed: false,
    sidebarOpen: mocks.state.sidebarOpen,
    toggleRail: mocks.toggleRail,
    toggleSidebar: mocks.toggleSidebar,
    selectedTaskId: mocks.state.selectedTaskId,
  }),
}));

vi.mock("@/components/ActivityPopover", () => ({
  ActivityPopover: () => (
    <button type="button" aria-label="Recent activity">
      Activity
    </button>
  ),
}));

vi.mock("@/components/BrandMark", () => ({
  BrandMark: () => <span aria-hidden="true">◆</span>,
}));

import {
  TopBar,
  TOPBAR_OVERFLOW_MD_QUERY,
  overflowButtonLabel,
  overflowMenuItemIndexForKey,
  shouldCloseTopBarOverflow,
} from "@/components/TopBar";

type MediaListener = (event: { matches: boolean }) => void;

const originalMatchMediaDescriptor = Object.getOwnPropertyDescriptor(
  window,
  "matchMedia",
);

function restoreMatchMedia() {
  if (originalMatchMediaDescriptor) {
    Object.defineProperty(window, "matchMedia", originalMatchMediaDescriptor);
  } else {
    delete (window as { matchMedia?: unknown }).matchMedia;
  }
}

/** Controllable matchMedia stub: TopBar only reads `.matches` + listeners. */
function stubMatchMedia(initialMatches = false) {
  let matches = initialMatches;
  const listeners = new Set<MediaListener>();
  const queries: string[] = [];
  const mql = {
    media: "",
    onchange: null,
    get matches() {
      return matches;
    },
    addEventListener: (_type: string, listener: MediaListener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: MediaListener) => {
      listeners.delete(listener);
    },
    addListener: (listener: MediaListener) => {
      listeners.add(listener);
    },
    removeListener: (listener: MediaListener) => {
      listeners.delete(listener);
    },
    dispatchEvent: () => true,
  };
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => {
      queries.push(query);
      mql.media = query;
      return mql;
    },
  });
  return {
    queries,
    setMatches(next: boolean) {
      matches = next;
      act(() => {
        for (const listener of [...listeners]) listener({ matches: next });
      });
    },
  };
}

const classTokens = (element: Element) => element.className.split(/\s+/);

describe("TopBar at phone widths", () => {
  beforeEach(() => {
    mocks.state.canUseProposals = true;
    mocks.state.hermesAvailable = true;
    mocks.state.pending = [];
    mocks.state.selectedTaskId = null;
    mocks.state.railVisible = false;
    mocks.state.sidebarOpen = false;
    for (const fn of [
      mocks.openPalette,
      mocks.openSidebar,
      mocks.openProposal,
      mocks.openCalendar,
      mocks.openHermes,
      mocks.openInspector,
      mocks.toggleRail,
      mocks.toggleSidebar,
      mocks.navigate,
    ]) {
      fn.mockClear();
    }
  });

  afterEach(() => {
    cleanup();
    restoreMatchMedia();
  });

  it("hamburger exposes the drawer state and controls the drawer dialog", () => {
    render(<TopBar />);
    const hamburger = screen.getByRole("button", { name: "Open navigation" });
    expect(hamburger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(hamburger.getAttribute("aria-expanded")).toBe("false");
    expect(hamburger.getAttribute("aria-controls")).toBe(
      "primary-navigation-drawer",
    );

    cleanup();
    mocks.state.sidebarOpen = true;
    render(<TopBar />);
    expect(
      screen
        .getByRole("button", { name: "Open navigation" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("keeps Settings inline below md and does not render a theme toggle", () => {
    render(<TopBar />);

    const settings = screen.getByRole("link", { name: "Settings" });
    expect(classTokens(settings)).not.toContain("hidden");
    expect(classTokens(settings)).not.toContain("md:hidden");
    expect(settings.className).toContain("min-[1180px]:hidden");

    // Theme switching lives in Settings -> Appearance, not the shell bar.
    expect(
      screen.queryByRole("button", { name: /Switch to (dark|light) theme/ }),
    ).toBeNull();
  });

  it("leaves the desktop sidebar collapse control to the sidebar header", () => {
    render(<TopBar />);
    expect(
      screen.queryByRole("button", { name: /^(Collapse|Expand) sidebar$/ }),
    ).toBeNull();
  });

  it("collapses secondary actions below md and shows them at md+", () => {
    render(<TopBar />);

    for (const name of ["Contextual panel", "Open proposal inbox"]) {
      const trigger = screen.getByRole("button", { name });
      expect(classTokens(trigger)).toContain("hidden");
      expect(classTokens(trigger)).toContain("md:inline-flex");
    }

    // One panel toggle replaces the old per-tab rail triggers.
    expect(screen.queryByRole("button", { name: "Calendar panel" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Ask Hermes" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Inspector: select a reminder" }),
    ).toBeNull();

    const activity = screen.getByRole("button", {
      name: "Recent activity",
    });
    const wrapper = activity.parentElement as HTMLElement;
    expect(classTokens(wrapper)).toContain("hidden");
    expect(classTokens(wrapper)).toContain("md:inline-flex");
  });

  it("toggles the single contextual panel button and reflects rail visibility", () => {
    const { rerender } = render(<TopBar />);
    const toggle = screen.getByRole("button", { name: "Contextual panel" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("title")).toBe("Open contextual panel");

    fireEvent.click(toggle);
    expect(mocks.toggleRail).toHaveBeenCalledTimes(1);

    mocks.state.railVisible = true;
    rerender(<TopBar />);
    const openToggle = screen.getByRole("button", { name: "Contextual panel" });
    expect(openToggle.getAttribute("aria-pressed")).toBe("true");
    expect(openToggle.getAttribute("title")).toBe("Collapse contextual panel");
  });

  it("offers a md:hidden overflow button that is closed by default", () => {
    render(<TopBar />);

    const overflow = screen.getByRole("button", { name: "More actions" });
    expect(classTokens(overflow)).toContain("md:hidden");
    expect(overflow.getAttribute("aria-haspopup")).toBe("menu");
    expect(overflow.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("hides the wordmark text at <=399px so the bar fits 320px", () => {
    render(<TopBar />);

    expect(screen.getByText("Morrow").className).toContain(
      "max-[399px]:hidden",
    );
  });

  it("opens the overflow menu and runs the collapsed actions", () => {
    render(<TopBar />);

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(
      screen
        .getByRole("button", { name: "More actions" })
        .getAttribute("aria-expanded"),
    ).toBe("true");

    const calendar = screen.getByRole("menuitem", { name: /Calendar/ });
    fireEvent.click(calendar);

    expect(mocks.openCalendar).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("lists Hermes and Inspector in the overflow menu", () => {
    render(<TopBar />);

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.getByText("Recent activity")).toBeTruthy();

    fireEvent.click(screen.getByRole("menuitem", { name: /Ask Hermes/ }));
    expect(mocks.openHermes).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: /Inspector: select a reminder/ }),
    );
    expect(mocks.openInspector).toHaveBeenCalledTimes(1);
  });

  it("closes the overflow menu on Escape and on outside pointerdown", () => {
    render(<TopBar />);
    const overflow = () =>
      screen.getByRole("button", { name: "More actions" });

    fireEvent.click(overflow());
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(overflow().getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(overflow());
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("does not close the overflow on Escape from inside the open activity popover, but does for its own items", () => {
    render(<TopBar />);
    const overflowButton = () =>
      screen.getByRole("button", { name: "More actions" });
    const overflowPanel = () => document.getElementById("topbar-overflow-menu");

    fireEvent.click(overflowButton());
    expect(overflowPanel()).toBeTruthy();

    // Stand in for the ActivityPopover's Radix menu content (the
    // component is mocked in this harness): an Escape originating
    // inside it closes only the popover via Radix, so the overflow
    // panel must survive and focus must not be pulled to its button.
    const popover = document.createElement("div");
    popover.setAttribute("role", "menu");
    popover.setAttribute("data-radix-menu-content", "");
    popover.setAttribute("data-state", "open");
    const popoverInside = document.createElement("div");
    popover.appendChild(popoverInside);
    document.body.appendChild(popover);

    fireEvent.keyDown(popoverInside, { key: "Escape" });
    expect(overflowPanel()).toBeTruthy();
    expect(overflowButton().getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).not.toBe(overflowButton());

    // Once the popover is gone, Escape closes the overflow again (and
    // returns focus to its trigger).
    popover.remove();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(overflowPanel()).toBeNull();
    expect(document.activeElement).toBe(overflowButton());

    // Escape from the overflow panel's own items still closes it: the
    // panel is a plain role="menu" without Radix menu content.
    fireEvent.click(overflowButton());
    fireEvent.keyDown(screen.getByRole("menuitem", { name: /Calendar/ }), {
      key: "Escape",
    });
    expect(overflowPanel()).toBeNull();
    expect(document.activeElement).toBe(overflowButton());
  });

  it("surfaces a pending proposal on the overflow button and menu", () => {
    mocks.state.pending = [{ id: "p1", summary: "Merge duplicates" }];
    render(<TopBar />);

    // The visual dot is aria-hidden, so the count rides in the label.
    const overflow = screen.getByRole("button", {
      name: "More actions, 1 proposal waiting",
    });
    expect(overflow.querySelector(".bg-accent")).toBeTruthy();

    fireEvent.click(overflow);
    expect(screen.getByText("Merge duplicates")).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /Proposal inbox/ }));
    expect(mocks.openProposal).toHaveBeenCalledWith("p1");
  });

  it("updates the overflow button label when proposals arrive", () => {
    expect(overflowButtonLabel(0)).toBe("More actions");
    expect(overflowButtonLabel(1)).toBe("More actions, 1 proposal waiting");
    expect(overflowButtonLabel(2)).toBe("More actions, 2 proposals waiting");

    const { rerender } = render(<TopBar />);
    const initialOverflow = screen.getByRole("button", { name: "More actions" });
    expect(initialOverflow).toBeTruthy();
    // Title stays in sync with the dynamic aria-label (never stale text).
    expect(initialOverflow.getAttribute("title")).toBe("More actions");

    mocks.state.pending = [
      { id: "p1", summary: "One" },
      { id: "p2", summary: "Two" },
    ];
    rerender(<TopBar />);
    const updatedOverflow = screen.getByRole("button", {
      name: "More actions, 2 proposals waiting",
    });
    expect(updatedOverflow).toBeTruthy();
    expect(updatedOverflow.getAttribute("title")).toBe(
      "More actions, 2 proposals waiting",
    );
    expect(
      screen.queryByRole("button", { name: "More actions" }),
    ).toBeNull();
  });

  it("closes the overflow only at md+ (pure predicate + query)", () => {
    expect(TOPBAR_OVERFLOW_MD_QUERY).toBe("(min-width: 768px)");
    expect(shouldCloseTopBarOverflow(true, true)).toBe(true);
    expect(shouldCloseTopBarOverflow(false, true)).toBe(false);
    expect(shouldCloseTopBarOverflow(true, false)).toBe(false);
    expect(shouldCloseTopBarOverflow(false, false)).toBe(false);
  });

  it("auto-closes the overflow when resized to >=768px, not in portrait", () => {
    const media = stubMatchMedia(false);
    render(<TopBar />);

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.queryByRole("menu")).toBeTruthy();
    expect(media.queries).toContain("(min-width: 768px)");

    // Still below md: portrait behaviour is unchanged.
    media.setMatches(false);
    expect(screen.queryByRole("menu")).toBeTruthy();

    media.setMatches(true);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "More actions" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("still renders and opens without matchMedia (jsdom guard)", () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    render(<TopBar />);

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.queryByRole("menu")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("moves focus to the first item on keyboard open and navigates with arrows/Home/End", () => {
    render(<TopBar />);
    const overflow = screen.getByRole("button", { name: "More actions" });

    // Keyboard activation reports click detail 0 (Enter/Space on a
    // focused button); a real keyboard open moves focus into the menu.
    fireEvent.click(overflow, { detail: 0 });
    const items = screen.getAllByRole("menuitem");
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(items[2]!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[1]);

    fireEvent.keyDown(items[1]!, { key: "End" });
    expect(document.activeElement).toBe(items[items.length - 1]);
    // ArrowDown wraps past the last item back to the first.
    fireEvent.keyDown(items[items.length - 1]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0]!, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    // ArrowUp wraps past the first item to the last.
    fireEvent.keyDown(items[0]!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it("keeps focus on the trigger for a mouse open (detail >= 1)", () => {
    render(<TopBar />);
    const overflow = screen.getByRole("button", { name: "More actions" });
    overflow.focus();

    fireEvent.click(overflow, { detail: 1 });
    const items = screen.getAllByRole("menuitem");
    expect(document.activeElement).not.toBe(items[0]);
  });

  it("opens on ArrowDown from the trigger with focus on the first item", () => {
    render(<TopBar />);
    const overflow = screen.getByRole("button", { name: "More actions" });
    overflow.focus();

    fireEvent.keyDown(overflow, { key: "ArrowDown" });
    expect(screen.queryByRole("menu")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getAllByRole("menuitem")[0]);
  });

  it("closes on Tab and continues focus after the trigger", () => {
    render(<TopBar />);
    const overflow = screen.getByRole("button", { name: "More actions" });
    fireEvent.click(overflow, { detail: 0 });
    const first = screen.getAllByRole("menuitem")[0];
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first!, { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(overflow.getAttribute("aria-expanded")).toBe("false");
    // Focus continued in page tab order just after the trigger
    // (the Settings link), instead of dropping to <body>.
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).not.toBe(first);
  });

  it("carries no aria-pressed on its plain navigation menuitems", () => {
    render(<TopBar />);
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));

    for (const item of screen.getAllByRole("menuitem")) {
      expect(item.getAttribute("aria-pressed")).toBeNull();
    }
  });

  it("overflowMenuItemIndexForKey wraps and ignores other keys", () => {
    expect(overflowMenuItemIndexForKey("ArrowDown", 0, 3)).toBe(1);
    expect(overflowMenuItemIndexForKey("ArrowDown", 2, 3)).toBe(0);
    expect(overflowMenuItemIndexForKey("ArrowUp", 0, 3)).toBe(2);
    expect(overflowMenuItemIndexForKey("ArrowUp", 2, 3)).toBe(1);
    expect(overflowMenuItemIndexForKey("Home", 2, 3)).toBe(0);
    expect(overflowMenuItemIndexForKey("End", 0, 3)).toBe(2);
    expect(overflowMenuItemIndexForKey("ArrowDown", -1, 3)).toBe(0);
    expect(overflowMenuItemIndexForKey("ArrowUp", -1, 3)).toBe(2);
    expect(overflowMenuItemIndexForKey("Enter", 0, 3)).toBeNull();
    expect(overflowMenuItemIndexForKey("ArrowDown", 0, 0)).toBeNull();
  });

  it("omits the proposal entry the user cannot use, but always lists Ask Hermes", () => {
    mocks.state.canUseProposals = false;
    mocks.state.hermesAvailable = false;
    render(<TopBar />);

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(
      screen.queryByRole("menuitem", { name: /Proposal inbox/ }),
    ).toBeNull();
    expect(screen.getByRole("menuitem", { name: /Calendar/ })).toBeTruthy();
    // Mobile overflow always offers Ask Hermes (the pocket shows its
    // own off state), matching the always-present desktop panel tab.
    fireEvent.click(screen.getByRole("menuitem", { name: /Ask Hermes/ }));
    expect(mocks.openHermes).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
