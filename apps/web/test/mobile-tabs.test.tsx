// @vitest-environment jsdom
import type { ReactNode } from "react";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  openCapture: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...props }: { children?: ReactNode; to?: string }) => (
    <a href={props.to}>{children}</a>
  ),
  useRouterState: () => "/today",
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({ openCapture: mocks.openCapture }),
}));

import {
  CaptureFab,
  FAB_SCROLL_THRESHOLD_PX,
  shouldFabBeVisible,
} from "@/components/MobileTabs";

afterEach(() => {
  cleanup();
  mocks.openCapture.mockClear();
});

describe("shouldFabBeVisible scroll predicate", () => {
  it("is visible at the top and just below the threshold", () => {
    expect(shouldFabBeVisible(0)).toBe(true);
    expect(shouldFabBeVisible(FAB_SCROLL_THRESHOLD_PX - 1)).toBe(true);
  });

  it("is hidden once scrolled past the threshold", () => {
    expect(shouldFabBeVisible(FAB_SCROLL_THRESHOLD_PX)).toBe(false);
    expect(shouldFabBeVisible(500)).toBe(false);
  });

  it("is visible again back at the top", () => {
    expect(shouldFabBeVisible(500)).toBe(false);
    expect(shouldFabBeVisible(0)).toBe(true);
  });
});

describe("CaptureFab scroll-visibility rendering", () => {
  it("renders a normally focusable, clickable FAB when visible", () => {
    render(<CaptureFab visible />);

    const fab = screen.getByRole("button", { name: "Add a reminder" });
    expect(fab.getAttribute("aria-hidden")).toBeNull();
    expect(fab.getAttribute("tabindex")).toBeNull();
    const classes = fab.className.split(/\s+/);
    expect(classes).toContain("opacity-100");
    expect(classes).toContain("translate-y-0");
    expect(classes).not.toContain("pointer-events-none");
    expect(classes).not.toContain("opacity-0");

    fireEvent.click(fab);
    expect(mocks.openCapture).toHaveBeenCalledTimes(1);
  });

  it("hides the FAB from pointer, touch, keyboard, and AT when scrolled away", () => {
    render(<CaptureFab visible={false} />);

    const fab = screen.getByLabelText("Add a reminder");
    expect(fab.getAttribute("aria-hidden")).toBe("true");
    expect(fab.getAttribute("tabindex")).toBe("-1");
    const classes = fab.className.split(/\s+/);
    expect(classes).toContain("opacity-0");
    expect(classes).toContain("translate-y-16");
    expect(classes).toContain("pointer-events-none");
    // Desktop exclusion is unchanged.
    expect(classes).toContain("md:hidden");
  });

  it("defaults to visible when no prop is passed", () => {
    render(<CaptureFab />);

    const fab = screen.getByRole("button", { name: "Add a reminder" });
    expect(fab.className.split(/\s+/)).toContain("opacity-100");
  });
});

// App owns the scroll wiring (the FAB itself only renders state), and
// mounting the full App needs a router/query/bootstrap shell, so the
// listener wiring is pinned by source — same approach as the
// open-menu guard pin in app-keyboard.test.ts.
describe("App scroll wiring for the FAB", () => {
  it("attaches a passive, rAF-throttled scroll listener to the main ref", () => {
    const appPath = [
      resolve(process.cwd(), "src/App.tsx"),
      resolve(process.cwd(), "apps/web/src/App.tsx"),
    ].find((candidate) => existsSync(candidate));
    expect(appPath, "src/App.tsx not found from process.cwd()").toBeTruthy();
    const source = readFileSync(appPath!, "utf8");

    expect(source).toContain("ref={mainRef}");
    expect(source).toContain("shouldFabBeVisible(main.scrollTop)");
    expect(source).toContain('addEventListener("scroll", onScroll, { passive: true })');
    expect(source).toContain("requestAnimationFrame");
    expect(source).toContain("cancelAnimationFrame");
    expect(source).toContain("<CaptureFab visible={fabScrollVisible} />");
  });
});
