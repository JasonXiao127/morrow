// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  advanceRailCollapseArrival,
  focusInspectorHeading,
  focusNavigationToggle,
  hasOpenDialog,
  hasOpenMenu,
  isCalendarMonthViewPath,
  isHermesShortcutQueueFresh,
  isRailDesktopLayoutAt,
  railCollapseArrivalKey,
  shouldCollapseRailOnArrival,
  shouldOpenHermesWithShortcut,
  shouldOpenQueuedHermesShortcut,
  shouldQueueHermesShortcut,
} from "@/App";
import {
  isPanelEscapeFocusEligible,
  restorePanelFocusOnEscape,
} from "@/lib/dialog-focus";
import {
  isRailTabActivationKey,
  nextRailTabIndex,
} from "@/components/ContextualPanelHost";
import { moveMiniCalendarDateKey } from "@/components/MiniCalendar";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("calendar month view FAB predicate", () => {
  it("matches the legacy /calendar route", () => {
    expect(isCalendarMonthViewPath("/calendar", "")).toBe(true);
  });

  it("matches Upcoming month view, with or without extra params", () => {
    expect(isCalendarMonthViewPath("/upcoming", "?view=month")).toBe(true);
    expect(isCalendarMonthViewPath("/upcoming", "?view=month&x=1")).toBe(true);
  });

  it("does not match Upcoming list view or bare Upcoming", () => {
    expect(isCalendarMonthViewPath("/upcoming", "?view=list")).toBe(false);
    expect(isCalendarMonthViewPath("/upcoming", "")).toBe(false);
  });

  it("does not match other routes", () => {
    expect(isCalendarMonthViewPath("/today", "")).toBe(false);
    expect(isCalendarMonthViewPath("/today", "?view=month")).toBe(false);
  });
});

describe("Cmd/Ctrl+J Hermes shortcut", () => {
  it("opens the pocket even when Hermes is off (off state renders in the pocket)", () => {
    // Availability is deliberately not an input: with Hermes off the
    // pocket shows its off state (same sheet as mobile More → Ask
    // Hermes) instead of the shortcut being a silent no-op.
    expect(shouldOpenHermesWithShortcut({ canUseProposals: true })).toBe(
      true,
    );
    expect(shouldOpenHermesWithShortcut({ canUseProposals: false })).toBe(
      false,
    );
  });

  it("source: the j handler no longer gates on Hermes availability", () => {
    const appPath = [
      resolve(process.cwd(), "src/App.tsx"),
      resolve(process.cwd(), "apps/web/src/App.tsx"),
    ].find((candidate) => existsSync(candidate));
    const source = readFileSync(appPath!, "utf8");
    const handlerStart = source.indexOf("if (command && key === \"j\")");
    expect(handlerStart).toBeGreaterThan(-1);
    const handler = source.slice(handlerStart, handlerStart + 600);
    expect(handler).toContain("shouldOpenHermesWithShortcut");
    expect(handler).not.toContain("hermesSettings.data?.available) openHermes");
  });

  it("queues ONLY while bootstrap data is undefined (member path stays safe)", () => {
    expect(shouldQueueHermesShortcut({ hasBootstrapData: false })).toBe(true);
    // Bootstrap landed but the account cannot use proposals (member):
    // never queue — a later flush must not pop the pocket open.
    expect(shouldQueueHermesShortcut({ hasBootstrapData: true })).toBe(false);
  });

  it("opens a fresh queued press once bootstrap lands for a proposals account", () => {
    const pressedAt = 1_000_000;
    expect(
      shouldOpenQueuedHermesShortcut({
        queuedAt: pressedAt,
        now: pressedAt + 500,
        canUseProposals: true,
        hasBootstrapData: true,
      }),
    ).toBe(true);
    // Not yet landed, member account, or nothing queued: stay shut.
    expect(
      shouldOpenQueuedHermesShortcut({
        queuedAt: pressedAt,
        now: pressedAt + 500,
        canUseProposals: true,
        hasBootstrapData: false,
      }),
    ).toBe(false);
    expect(
      shouldOpenQueuedHermesShortcut({
        queuedAt: pressedAt,
        now: pressedAt + 500,
        canUseProposals: false,
        hasBootstrapData: true,
      }),
    ).toBe(false);
    expect(
      shouldOpenQueuedHermesShortcut({
        queuedAt: null,
        now: pressedAt + 500,
        canUseProposals: true,
        hasBootstrapData: true,
      }),
    ).toBe(false);
  });

  it("drops a stale queued press after the 10s expiry", () => {
    const pressedAt = 1_000_000;
    expect(isHermesShortcutQueueFresh(pressedAt, pressedAt)).toBe(true);
    expect(isHermesShortcutQueueFresh(pressedAt, pressedAt + 10_000)).toBe(
      true,
    );
    expect(isHermesShortcutQueueFresh(pressedAt, pressedAt + 10_001)).toBe(
      false,
    );
    expect(isHermesShortcutQueueFresh(null, pressedAt)).toBe(false);
    expect(
      shouldOpenQueuedHermesShortcut({
        queuedAt: pressedAt,
        now: pressedAt + 60_000,
        canUseProposals: true,
        hasBootstrapData: true,
      }),
    ).toBe(false);
  });

  it("flush guard: never opens over an already-open dialog", () => {
    const pressedAt = 1_000_000;
    expect(
      shouldOpenQueuedHermesShortcut({
        queuedAt: pressedAt,
        now: pressedAt + 100,
        canUseProposals: true,
        hasBootstrapData: true,
        hasOpenDialog: true,
      }),
    ).toBe(false);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("data-state", "open");
    document.body.appendChild(dialog);
    expect(hasOpenDialog(document)).toBe(true);
    dialog.remove();
    expect(hasOpenDialog(document)).toBe(false);
  });

  it("source: the j handler queues a stamped intent only pre-bootstrap", () => {
    const appPath = [
      resolve(process.cwd(), "src/App.tsx"),
      resolve(process.cwd(), "apps/web/src/App.tsx"),
    ].find((candidate) => existsSync(candidate));
    const source = readFileSync(appPath!, "utf8");
    const handlerStart = source.indexOf("if (command && key === \"j\")");
    expect(handlerStart).toBeGreaterThan(-1);
    const handler = source.slice(handlerStart, handlerStart + 900);
    expect(handler).toContain("shouldQueueHermesShortcut({ hasBootstrapData })");
    expect(handler).toContain("hermesShortcutQueuedAtRef.current = Date.now()");
    expect(source).toContain("shouldOpenQueuedHermesShortcut");
    expect(source).toContain("hasOpenDialog: hasOpenDialog(document)");
  });
});

describe("desktop inspector heading focus", () => {
  it("focuses the marked inspector heading and makes it focusable", () => {
    document.body.innerHTML =
      '<h2 data-inspector-heading>Water plants</h2>';
    const heading = document.querySelector("h2") as HTMLElement;

    expect(focusInspectorHeading()).toBe(heading);
    expect(document.activeElement).toBe(heading);
    expect(heading.tabIndex).toBe(-1);
  });

  it("returns null when no inspector heading is mounted (mobile sheet owns focus)", () => {
    document.body.innerHTML = "<h2>Plain heading</h2>";
    expect(focusInspectorHeading()).toBeNull();
  });
});

describe("drawer-close nav toggle focus", () => {
  it("focuses the Open navigation toggle", () => {
    document.body.innerHTML =
      '<button type="button" aria-label="Open navigation">Menu</button>';
    const toggle = document.querySelector("button") as HTMLElement;
    expect(focusNavigationToggle()).toBe(toggle);
    expect(document.activeElement).toBe(toggle);
  });

  it("prefers a rendered (desktop) sidebar toggle over the hidden mobile one", () => {
    document.body.innerHTML =
      '<button type="button" aria-label="Open navigation">Menu</button>' +
      '<button type="button" aria-label="Collapse sidebar">Panel</button>';
    const [mobile, desktop] = [
      ...document.querySelectorAll<HTMLElement>("button"),
    ];
    if (!mobile || !desktop) {
      throw new Error("expected both nav toggles to render");
    }
    // Mobile toggle is md:hidden at desktop widths: zero rects.
    vi.spyOn(mobile, "getClientRects").mockReturnValue(
      { length: 0 } as DOMRectList,
    );
    vi.spyOn(desktop, "getClientRects").mockReturnValue({
      length: 1,
      item: () => ({}),
      [Symbol.iterator]: function* () {
        yield {};
      },
    } as unknown as DOMRectList);
    expect(focusNavigationToggle()).toBe(desktop);
    expect(document.activeElement).toBe(desktop);
  });

  it("returns null when no nav toggle is mounted", () => {
    document.body.innerHTML = "<p>Nothing</p>";
    expect(focusNavigationToggle()).toBeNull();
  });
});

describe("global keyboard handler menu guard", () => {
  it("does not block shortcuts when no menu is rendered", () => {
    expect(hasOpenMenu(document)).toBe(false);
  });

  it("blocks shortcuts while a Radix menu is open", () => {
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    menu.setAttribute("data-state", "open");
    document.body.appendChild(menu);

    expect(hasOpenMenu(document)).toBe(true);
  });

  it("blocks shortcuts for a plain role=menu element without data-state", () => {
    // The TopBar overflow menu renders `role="menu"` with no data-state
    // attribute, unlike Radix menu content.
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    const item = document.createElement("button");
    item.setAttribute("role", "menuitem");
    menu.appendChild(item);
    document.body.appendChild(menu);

    expect(hasOpenMenu(document)).toBe(true);

    menu.remove();
    expect(hasOpenMenu(document)).toBe(false);
  });

  it("ignores menuitems that are not inside a menu", () => {
    const item = document.createElement("button");
    item.setAttribute("role", "menuitem");
    document.body.appendChild(item);

    expect(hasOpenMenu(document)).toBe(false);
  });

  // The App handler itself needs a router/query shell to mount, so its
  // guard placement is pinned by source order instead: the open-menu
  // check must run before every Cmd-modified shortcut, or Cmd+K/J/\
  // would open the palette/Hermes/sidebar over a still-mounted menu.
  it("checks for an open menu before the Cmd+K/J/backslash handlers", () => {
    // jsdom rewrites import.meta.url to an http URL, so resolve App.tsx
    // from the working directory (apps/web under `pnpm test`, repo root
    // when invoked from there).
    const appPath = [
      resolve(process.cwd(), "src/App.tsx"),
      resolve(process.cwd(), "apps/web/src/App.tsx"),
    ].find((candidate) => existsSync(candidate));
    expect(appPath, "src/App.tsx not found from process.cwd()").toBeTruthy();
    const source = readFileSync(appPath!, "utf8");
    const handlerStart = source.indexOf(
      "const onKeyDown = (event: KeyboardEvent) => {",
    );
    expect(handlerStart).toBeGreaterThan(-1);
    const handler = source.slice(handlerStart);

    const guard = handler.indexOf("hasOpenMenu(document)");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(handler.indexOf('key === "k"'));
    expect(guard).toBeLessThan(handler.indexOf('key === "j"'));
    expect(guard).toBeLessThan(handler.indexOf("Backslash"));
  });
});

describe("rail default-collapse on arrival", () => {
  it("keys Today, Inbox, and Upcoming month (only) as arrivals", () => {
    expect(railCollapseArrivalKey("/today", "")).toBe("today");
    expect(railCollapseArrivalKey("/inbox", "")).toBe("inbox");
    expect(railCollapseArrivalKey("/upcoming", "?view=month")).toBe(
      "upcoming-month",
    );
    expect(railCollapseArrivalKey("/upcoming", "?view=month&date=2026-01-01")).toBe(
      "upcoming-month",
    );
    expect(railCollapseArrivalKey("/upcoming", "?view=list")).toBeNull();
    expect(railCollapseArrivalKey("/upcoming", "")).toBeNull();
    expect(railCollapseArrivalKey("/lists", "")).toBeNull();
    expect(railCollapseArrivalKey("/day/2026-01-01", "")).toBeNull();
    expect(railCollapseArrivalKey("/settings", "")).toBeNull();
  });

  it("collapses once per arrival, so a manual expand survives until the next", () => {
    // First argument is the APPLIED key (collapse actually applied on the
    // desktop layout), not merely the last key seen.
    // First arrival at Today (desktop): collapse.
    expect(shouldCollapseRailOnArrival(null, "today", true)).toBe(true);
    // Same key again (already applied; manual expand, rerenders): no-op.
    expect(shouldCollapseRailOnArrival("today", "today", true)).toBe(false);
    // Leaving resets the applied key (see the advance matrix below), so a
    // return collapses again.
    expect(shouldCollapseRailOnArrival(null, "today", true)).toBe(true);
    // Arrival at a different collapse route also counts.
    expect(shouldCollapseRailOnArrival("today", "inbox", true)).toBe(true);
    expect(shouldCollapseRailOnArrival("today", null, true)).toBe(false);
  });

  it("advance: mobile arrival does not consume the collapse a desktop flip applies", () => {
    // Arrive at Today on mobile: seen, but NOT applied.
    const mobileArrival = advanceRailCollapseArrival(
      { seenKey: null, appliedKey: null },
      "today",
      false,
    );
    expect(mobileArrival).toEqual({
      seenKey: "today",
      appliedKey: null,
      shouldCollapse: false,
    });
    // Resize into the desktop layout during the same stay: apply now.
    const desktopFlip = advanceRailCollapseArrival(mobileArrival, "today", true);
    expect(desktopFlip.shouldCollapse).toBe(true);
    expect(desktopFlip.appliedKey).toBe("today");
    // Manual expand, then resize away and back: already applied, survives.
    const narrowAgain = advanceRailCollapseArrival(desktopFlip, "today", false);
    expect(narrowAgain.shouldCollapse).toBe(false);
    expect(narrowAgain.appliedKey).toBe("today");
    expect(advanceRailCollapseArrival(narrowAgain, "today", true).shouldCollapse).toBe(
      false,
    );
  });

  it("advance: leaving and returning is a new arrival that collapses again", () => {
    const applied = advanceRailCollapseArrival(
      { seenKey: null, appliedKey: null },
      "today",
      true,
    );
    expect(applied.shouldCollapse).toBe(true);
    // Leaving to a non-collapse route clears seen and applied.
    const left = advanceRailCollapseArrival(applied, null, true);
    expect(left).toEqual({ seenKey: null, appliedKey: null, shouldCollapse: false });
    expect(advanceRailCollapseArrival(left, "today", true).shouldCollapse).toBe(true);
    // Direct move to another collapse route on mobile resets applied, so
    // the desktop flip at that route collapses there.
    const mobileInbox = advanceRailCollapseArrival(applied, "inbox", false);
    expect(mobileInbox.appliedKey).toBeNull();
    expect(advanceRailCollapseArrival(mobileInbox, "inbox", true).shouldCollapse).toBe(
      true,
    );
  });

  it("source: the arrival collapse runs in a layout effect keyed on the desktop flip", () => {
    // Flash regression guard (code-level): a passive effect would paint
    // the expanded rail for one frame from the initial state, so the
    // arrival effect must be a layout effect that also reruns when the
    // reactive desktop layout flips true.
    const appPath = [
      resolve(process.cwd(), "src/App.tsx"),
      resolve(process.cwd(), "apps/web/src/App.tsx"),
    ].find((candidate) => existsSync(candidate));
    const source = readFileSync(appPath!, "utf8");
    const start = source.indexOf("useLayoutEffect(() => {");
    expect(start).toBeGreaterThan(-1);
    const effect = source.slice(start, start + 700);
    expect(effect).toContain("advanceRailCollapseArrival");
    expect(effect).toContain("[pathname, searchStr, railDesktop]");
  });

  it("never collapses outside the desktop layout (mobile cannot poison it)", () => {
    expect(shouldCollapseRailOnArrival(null, "today", false)).toBe(false);
    expect(shouldCollapseRailOnArrival(null, "upcoming-month", false)).toBe(
      false,
    );
  });

  it("probes the 1100px layout via matchMedia at call time", () => {
    const desktopWin = {
      matchMedia: (query: string) => ({
        matches: query === "(min-width: 1100px)",
      }),
    } as unknown as Window;
    expect(isRailDesktopLayoutAt(desktopWin)).toBe(true);
    const narrowWin = {
      matchMedia: () => ({ matches: false }),
    } as unknown as Window;
    expect(isRailDesktopLayoutAt(narrowWin)).toBe(false);
    expect(isRailDesktopLayoutAt({} as Window)).toBe(false);
  });
});

describe("panel Escape focus eligibility", () => {
  it("allows <body> and focus inside the closing panel only", () => {
    document.body.innerHTML =
      '<button type="button" id="outside">Outside</button>' +
      '<aside aria-label="Contextual panel"><button type="button" id="inside">Inside</button></aside>';
    expect(isPanelEscapeFocusEligible()).toBe(true); // body
    (document.getElementById("inside") as HTMLElement).focus();
    expect(isPanelEscapeFocusEligible()).toBe(true);
    (document.getElementById("outside") as HTMLElement).focus();
    expect(isPanelEscapeFocusEligible()).toBe(false);
  });

  it("allows focus inside a sheet/slide-over dialog", () => {
    document.body.innerHTML =
      '<div role="dialog"><button type="button" id="in-dialog">In dialog</button></div>';
    (document.getElementById("in-dialog") as HTMLElement).focus();
    expect(isPanelEscapeFocusEligible()).toBe(true);
  });
});

describe("panel Escape focus restore fallback chain", () => {
  it("prefers the captured opener when still connected", () => {
    document.body.innerHTML =
      '<button type="button" id="opener">Opener</button>' +
      '<div data-task-id="t1"><button type="button">Row</button></div>' +
      '<main id="main" tabindex="-1"></main>';
    const opener = document.getElementById("opener") as HTMLElement;
    expect(restorePanelFocusOnEscape({ opener, taskId: "t1" })).toBe(opener);
    expect(document.activeElement).toBe(opener);
  });

  it("falls back to the same task's row button when the opener is gone", () => {
    document.body.innerHTML =
      '<div data-task-id="t1"><button type="button" disabled>Done</button>' +
      '<button type="button" id="row-btn">Title</button></div>' +
      '<div data-task-id="t2"><button type="button">Other</button></div>' +
      '<span data-page-focus-target tabindex="-1">Heading</span>';
    const detached = document.createElement("button");
    const rowButton = document.getElementById("row-btn") as HTMLElement;
    // First enabled button in the same task's row (checkbox is disabled).
    expect(
      restorePanelFocusOnEscape({ opener: detached, taskId: "t1" }),
    ).toBe(rowButton);
    expect(document.activeElement).toBe(rowButton);
  });

  it("falls back to the page focus target when no matching row exists", () => {
    document.body.innerHTML =
      '<span data-page-focus-target tabindex="-1" id="target">Today</span>' +
      '<main id="main" tabindex="-1"></main>';
    const target = document.getElementById("target") as HTMLElement;
    expect(
      restorePanelFocusOnEscape({ opener: null, taskId: "missing" }),
    ).toBe(target);
    expect(document.activeElement).toBe(target);
  });

  it("falls back to the first h1 (made focusable), else <main>", () => {
    document.body.innerHTML =
      "<h1>Heading</h1>" + '<main id="main" tabindex="-1"></main>';
    const heading = document.querySelector("h1") as HTMLElement;
    expect(restorePanelFocusOnEscape({ opener: null, taskId: null })).toBe(
      heading,
    );
    expect(heading.tabIndex).toBe(-1);

    document.body.innerHTML = '<main id="main" tabindex="-1">Content</main>';
    const main = document.getElementById("main") as HTMLElement;
    expect(restorePanelFocusOnEscape({ opener: null, taskId: null })).toBe(
      main,
    );
    expect(document.activeElement).toBe(main);
  });
});

describe("rail tab key navigation (manual activation)", () => {
  it("moves by ArrowLeft/Right with wrap, Home/End to the edges", () => {
    expect(nextRailTabIndex(0, "ArrowRight", 3)).toBe(1);
    expect(nextRailTabIndex(2, "ArrowRight", 3)).toBe(0);
    expect(nextRailTabIndex(0, "ArrowLeft", 3)).toBe(2);
    expect(nextRailTabIndex(2, "ArrowLeft", 3)).toBe(1);
    expect(nextRailTabIndex(1, "Home", 3)).toBe(0);
    expect(nextRailTabIndex(1, "End", 3)).toBe(2);
    expect(nextRailTabIndex(1, "ArrowDown", 3)).toBeNull();
    expect(nextRailTabIndex(1, "Enter", 3)).toBeNull();
  });

  it("activates only on Enter/Space, never on arrows", () => {
    expect(isRailTabActivationKey("Enter")).toBe(true);
    expect(isRailTabActivationKey(" ")).toBe(true);
    expect(isRailTabActivationKey("ArrowRight")).toBe(false);
    expect(isRailTabActivationKey("Home")).toBe(false);
  });
});

describe("mini-calendar grid date movement", () => {
  it("moves by day and by week", () => {
    expect(moveMiniCalendarDateKey("2024-01-10", "ArrowRight")).toBe(
      "2024-01-11",
    );
    expect(moveMiniCalendarDateKey("2024-01-10", "ArrowLeft")).toBe(
      "2024-01-09",
    );
    expect(moveMiniCalendarDateKey("2024-01-10", "ArrowDown")).toBe(
      "2024-01-17",
    );
    expect(moveMiniCalendarDateKey("2024-01-10", "ArrowUp")).toBe("2024-01-03");
    // Month boundary: the caller changes anchor and lands pending focus.
    expect(moveMiniCalendarDateKey("2024-01-31", "ArrowRight")).toBe(
      "2024-02-01",
    );
  });

  it("Home/End jump to the row edges for the configured week start", () => {
    // 2024-01-10 is a Wednesday.
    expect(moveMiniCalendarDateKey("2024-01-10", "Home", 0)).toBe("2024-01-07");
    expect(moveMiniCalendarDateKey("2024-01-10", "End", 0)).toBe("2024-01-13");
    expect(moveMiniCalendarDateKey("2024-01-10", "Home", 1)).toBe("2024-01-08");
    expect(moveMiniCalendarDateKey("2024-01-10", "End", 1)).toBe("2024-01-14");
  });

  it("ignores non-navigation keys (Enter/Space keep native activation)", () => {
    expect(moveMiniCalendarDateKey("2024-01-10", "Enter")).toBeNull();
    expect(moveMiniCalendarDateKey("2024-01-10", " ")).toBeNull();
    expect(moveMiniCalendarDateKey("2024-01-10", "a")).toBeNull();
    expect(moveMiniCalendarDateKey("not-a-date", "ArrowRight")).toBeNull();
  });
});
