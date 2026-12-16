// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DialogFrame } from "@/components/DialogFrame";

const originalVisualViewport = Object.getOwnPropertyDescriptor(
  window,
  "visualViewport",
);
const originalInnerHeight = Object.getOwnPropertyDescriptor(
  window,
  "innerHeight",
);
const originalMatchMedia = Object.getOwnPropertyDescriptor(
  window,
  "matchMedia",
);

/**
 * Controllable visualViewport fake (same stub style as bottom-sheet.test):
 * DialogFrame only reads height/offsetTop and subscribes to resize/scroll.
 */
class MockVisualViewport extends EventTarget {
  width = 390;
  height = 844;
  offsetTop = 0;
  offsetLeft = 0;
  pageLeft = 0;
  pageTop = 0;
  scale = 1;

  async resizeTo(height: number, offsetTop = 0) {
    this.height = height;
    this.offsetTop = offsetTop;
    // The hook rAF-throttles viewport events: flush two frames so the
    // scheduled update lands before assertions read the inline styles.
    await act(async () => {
      this.dispatchEvent(new Event("resize"));
      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() => resolve()),
      );
      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() => resolve()),
      );
    });
  }
}

function installVisualViewport(viewport: MockVisualViewport) {
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: viewport,
  });
}

function setInnerHeight(value: number) {
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value,
  });
}

function stubMatchMedia({
  reducedMotion = false,
  desktop = false,
}: { reducedMotion?: boolean; desktop?: boolean } = {}) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      media: query,
      matches: query.includes("prefers-reduced-motion")
        ? reducedMotion
        : query.includes("min-width: 768px")
          ? desktop
          : false,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: () => true,
    }),
  });
}

function restoreProperty(
  name: "visualViewport" | "innerHeight" | "matchMedia",
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) {
    Object.defineProperty(window, name, descriptor);
  } else {
    delete (window as unknown as Record<string, unknown>)[name];
  }
}

afterEach(() => {
  cleanup();
  restoreProperty("visualViewport", originalVisualViewport);
  restoreProperty("innerHeight", originalInnerHeight);
  restoreProperty("matchMedia", originalMatchMedia);
});

function dialogBody() {
  return (
    <>
      <label htmlFor="df-keyboard-name">Name</label>
      <input id="df-keyboard-name" />
      <button type="button">Cancel</button>
      <button type="submit">Add list</button>
    </>
  );
}

const frame = (open: boolean, kind?: "center" | "sheet" | "full") => (
  <DialogFrame
    open={open}
    onOpenChange={() => undefined}
    title="New list"
    kind={kind}
  >
    {dialogBody()}
  </DialogFrame>
);

describe("DialogFrame visualViewport keyboard handling (center)", () => {
  it("caps and shifts the centered panel into the visible area when the keyboard shrinks the visual viewport, and restores when it grows back", async () => {
    const viewport = new MockVisualViewport();
    installVisualViewport(viewport);
    setInnerHeight(844);

    render(frame(true));
    const panel = await screen.findByRole("dialog");
    // Full visual viewport: no inline keyboard styles, class defaults apply.
    expect(panel.style.maxHeight).toBe("");
    expect(panel.style.transform).toBe("");

    // Keyboard opens: visual height 844 -> 400, page not scrolled.
    // .center-dialog keeps 2rem of margins: cap 400 - 32 = 368px.
    // Center shift: visible center (200) - layout center (422) = -222px.
    await viewport.resizeTo(400);
    expect(panel.style.maxHeight).toBe("368px");
    expect(panel.style.transform).toBe("translate(-50%, calc(-50% - 222px))");
    expect(panel.style.transition).toBe("none");
    expect(panel.style.animation).toBe("none");

    // Geometry: with the panel capped at 368px and centered on the visual
    // viewport's center, its bottom edge sits 16px above the keyboard top
    // (400) and its top 16px inside the visible area, so the footer
    // actions ("Add list") are reachable without scrolling.
    const maxHeight = Number.parseFloat(panel.style.maxHeight);
    expect(maxHeight).toBeLessThanOrEqual(400 - 32);
    const visibleCenter = 400 / 2;
    expect(visibleCenter + maxHeight / 2).toBeLessThanOrEqual(400);

    // Visual viewport scrolled (focused input scrolled into view): the
    // shift moves by offsetTop so the panel stays centered in view.
    await viewport.resizeTo(400, 100);
    expect(panel.style.transform).toBe("translate(-50%, calc(-50% - 122px))");
    expect(panel.style.maxHeight).toBe("368px");

    // Keyboard closes: inline cap/shift clear, but the open animation
    // stays suppressed for this session (no pop-in replay).
    await viewport.resizeTo(844);
    expect(panel.style.maxHeight).toBe("");
    expect(panel.style.transform).toBe("");
    expect(panel.style.animation).toBe("none");
  });

  it("ignores a pinch-zoomed visual viewport (scale !== 1) even when shrunk", async () => {
    const viewport = new MockVisualViewport();
    installVisualViewport(viewport);
    setInnerHeight(844);

    render(frame(true));
    const panel = await screen.findByRole("dialog");

    viewport.scale = 2;
    await viewport.resizeTo(400);
    expect(panel.style.maxHeight).toBe("");
    expect(panel.style.transform).toBe("");

    viewport.scale = 1;
    await viewport.resizeTo(400);
    expect(panel.style.maxHeight).toBe("368px");
  });

  it("re-enables the open animation on the next open after a keyboard session", async () => {
    const viewport = new MockVisualViewport();
    installVisualViewport(viewport);
    setInnerHeight(844);

    const { rerender } = render(frame(true));
    const panel = await screen.findByRole("dialog");
    await viewport.resizeTo(400);
    expect(panel.style.animation).toBe("none");

    // Keyboard closes (still latched for this session), then the dialog
    // closes and reopens: the latch resets with the close.
    await viewport.resizeTo(844);
    rerender(frame(false));
    rerender(frame(true));
    const reopened = await screen.findByRole("dialog");
    expect(reopened.style.animation).toBe("");
    expect(reopened.style.maxHeight).toBe("");
  });

  it("removes visualViewport listeners on close and unmount", async () => {
    const viewport = new MockVisualViewport();
    installVisualViewport(viewport);
    setInnerHeight(844);
    const addSpy = vi.spyOn(viewport, "addEventListener");
    const removeSpy = vi.spyOn(viewport, "removeEventListener");

    const { rerender, unmount } = render(frame(true));
    await screen.findByRole("dialog");
    expect(addSpy).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(addSpy).toHaveBeenCalledWith("scroll", expect.any(Function));

    rerender(frame(false));
    expect(removeSpy).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("scroll", expect.any(Function));

    removeSpy.mockClear();
    rerender(frame(true));
    await screen.findByRole("dialog");
    unmount();
    expect(removeSpy).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("scroll", expect.any(Function));
  });

  it("is a no-op without visualViewport (older browsers / jsdom default)", async () => {
    render(frame(true));
    const panel = await screen.findByRole("dialog");
    expect(panel.style.maxHeight).toBe("");
    expect(panel.style.transform).toBe("");
  });

  it("disables transition/animation under prefers-reduced-motion", async () => {
    stubMatchMedia({ reducedMotion: true });
    render(frame(true));
    const panel = await screen.findByRole("dialog");
    expect(panel.style.transition).toBe("none");
    expect(panel.style.animation).toBe("none");
  });
});

describe("DialogFrame visualViewport keyboard handling (sheet/full)", () => {
  it("lifts and caps a small-screen sheet like BottomSheet", async () => {
    const viewport = new MockVisualViewport();
    installVisualViewport(viewport);
    setInnerHeight(844);
    stubMatchMedia({ desktop: false });

    render(frame(true, "sheet"));
    const panel = await screen.findByRole("dialog");
    expect(panel.style.maxHeight).toBe("");
    expect(panel.style.bottom).toBe("");

    // Keyboard opens: cap 400 - 12px top gap, bottom lifted to the
    // visual viewport's bottom edge (844 - 400 = 444px inset). The
    // safe-area-inset-top term stays subtracted via calc so the sheet
    // top never slides under a landscape notch.
    await viewport.resizeTo(400);
    expect(panel.style.maxHeight).toBe(
      "calc(388px - env(safe-area-inset-top, 0px))",
    );
    expect(panel.style.bottom).toBe("444px");
    expect(panel.style.transform).toBe("");
    expect(panel.style.transition).toBe("none");

    await viewport.resizeTo(844);
    expect(panel.style.maxHeight).toBe("");
    expect(panel.style.bottom).toBe("");
  });

  it("centers and caps a desktop sheet like the center kind", async () => {
    const viewport = new MockVisualViewport();
    installVisualViewport(viewport);
    setInnerHeight(844);
    stubMatchMedia({ desktop: true });

    render(frame(true, "sheet"));
    const panel = await screen.findByRole("dialog");

    // Desktop sheet keeps 3rem of margins: cap 400 - 48 = 352px.
    await viewport.resizeTo(400);
    expect(panel.style.maxHeight).toBe("352px");
    expect(panel.style.transform).toBe("translate(-50%, calc(-50% - 222px))");
    expect(panel.style.bottom).toBe("");
  });

  it("re-anchors a full-sheet panel to the visual viewport", async () => {
    const viewport = new MockVisualViewport();
    installVisualViewport(viewport);
    setInnerHeight(844);

    render(frame(true, "full"));
    const panel = await screen.findByRole("dialog");
    expect(panel.style.height).toBe("");

    await viewport.resizeTo(400, 100);
    expect(panel.style.height).toBe("400px");
    expect(panel.style.maxHeight).toBe("400px");
    expect(panel.style.top).toBe("100px");

    await viewport.resizeTo(844);
    expect(panel.style.height).toBe("");
    expect(panel.style.top).toBe("");
  });
});
