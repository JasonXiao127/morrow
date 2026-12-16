// @vitest-environment jsdom
/**
 * Install help on iOS: Chrome/Firefox (CriOS/FxiOS) cannot install the
 * standalone PWA or receive Web Push, so the page must route those
 * users to Safari; the Safari steps themselves stay unchanged.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    ...rest
  }: {
    children?: React.ReactNode;
    to?: string;
    className?: string;
  }) => (
    <a href={typeof to === "string" ? to : "#"} {...rest}>
      {children}
    </a>
  ),
}));

import { InstallPage } from "@/pages/InstallPage";

const SAFARI_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const CRIOS_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.6099.119 Mobile/15E148 Safari/604.1";

function setUserAgent(ua: string): void {
  Object.defineProperty(window.navigator, "userAgent", {
    configurable: true,
    writable: true,
    value: ua,
  });
}

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: () => true,
    }),
  });
});

afterEach(() => {
  cleanup();
});

describe("InstallPage iOS browser branch", () => {
  it("tells Chrome-on-iOS users to open Safari (bookmark-only there)", () => {
    setUserAgent(CRIOS_IPHONE);
    render(<InstallPage />);
    expect(
      screen.getByText(/can.t install Morrow — open it in Safari/i),
    ).toBeTruthy();
    expect(screen.getByText(/only bookmarks this page/i)).toBeTruthy();
    // Safari steps still shown below the routing note.
    expect(screen.getByText("Open Morrow in Safari")).toBeTruthy();
  });

  it("shows plain Safari steps without the routing note", () => {
    setUserAgent(SAFARI_IPHONE);
    render(<InstallPage />);
    expect(
      screen.queryByText(/can.t install Morrow — open it in Safari/i),
    ).toBeNull();
    expect(screen.getByText("Open Morrow in Safari")).toBeTruthy();
    expect(screen.getByText("Add to Home Screen")).toBeTruthy();
  });
});
