// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DialogFrame } from "@/components/DialogFrame";
import {
  DIALOG_TOAST_GAP_PX,
  DIALOG_TOAST_TOP_VAR,
  syncMobileDialogToastOffset,
} from "@/lib/mobileToastOffset";

const originalMatchMedia = Object.getOwnPropertyDescriptor(
  window,
  "matchMedia",
);
const originalRect = HTMLElement.prototype.getBoundingClientRect;

function setRect(
  element: Element,
  box: { x?: number; y: number; width: number; height: number },
) {
  const x = box.x ?? 0;
  const rect = {
    x,
    y: box.y,
    top: box.y,
    left: x,
    width: box.width,
    height: box.height,
    right: x + box.width,
    bottom: box.y + box.height,
    toJSON: () => ({}),
  } as DOMRect;
  element.getBoundingClientRect = () => rect;
}

function stubMatchMedia(matches: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      media: query,
      matches,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: () => true,
    }),
  });
}

function toastTopVar(): string {
  return document.documentElement.style.getPropertyValue(
    DIALOG_TOAST_TOP_VAR,
  );
}

beforeEach(() => {
  document.body.innerHTML = "";
  document.documentElement.style.removeProperty(DIALOG_TOAST_TOP_VAR);
  stubMatchMedia(true);
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  document.documentElement.style.removeProperty(DIALOG_TOAST_TOP_VAR);
  HTMLElement.prototype.getBoundingClientRect = originalRect;
  if (originalMatchMedia) {
    Object.defineProperty(window, "matchMedia", originalMatchMedia);
  } else {
    delete (window as unknown as Record<string, unknown>)["matchMedia"];
  }
});

describe("syncMobileDialogToastOffset DOM behavior", () => {
  it("measures a real DialogFrame with no Close-labeled control by its heading", async () => {
    render(
      <DialogFrame
        open
        onOpenChange={() => undefined}
        title="Rename list"
        description="Rename this list."
      >
        <form>
          <h2 id="rename-heading">Rename list</h2>
          <button type="button">Cancel</button>
          <button type="submit">Save name</button>
        </form>
      </DialogFrame>,
    );
    const dialog = await screen.findByRole("dialog");
    const heading = document.getElementById("rename-heading")!;
    setRect(dialog, { x: 16, y: 20, width: 358, height: 500 });
    setRect(heading, { x: 36, y: 40, width: 240, height: 28 });

    syncMobileDialogToastOffset();
    expect(toastTopVar()).toBe("112px");
  });

  it("measures a non-Close-labeled centered dialog by its header geometry", () => {
    // OutboxPanel/Conflict/rename shape: role=dialog, visible heading, no
    // Close aria-label button.
    document.body.innerHTML = `
      <div role="dialog" data-state="open" id="dlg">
        <div>
          <h2 id="heading">Changes on this device</h2>
          <p>Replayed on launch…</p>
          <button type="button">Sync now</button>
        </div>
      </div>`;
    setRect(document.getElementById("dlg")!, {
      x: 16,
      y: 20,
      width: 358,
      height: 600,
    });
    setRect(document.getElementById("heading")!, {
      x: 36,
      y: 40,
      width: 280,
      height: 28,
    });

    syncMobileDialogToastOffset();
    expect(toastTopVar()).toBe("112px"); // max(20 + 92, 68 + 24)
  });

  it("accepts lowercase/case-insensitive close-like aria labels", () => {
    document.body.innerHTML = `
      <div role="dialog" data-state="open" id="dlg">
        <button type="button" aria-label="close panel" id="close">×</button>
      </div>`;
    setRect(document.getElementById("dlg")!, {
      x: 0,
      y: 12,
      width: 390,
      height: 400,
    });
    setRect(document.getElementById("close")!, {
      x: 330,
      y: 24,
      width: 44,
      height: 44,
    });

    syncMobileDialogToastOffset();
    expect(toastTopVar()).toBe(
      `${Math.ceil(68 + DIALOG_TOAST_GAP_PX)}px`,
    );
  });

  it("uses the lowest on-screen clearance across multiple close buttons and headings", () => {
    document.body.innerHTML = `
      <div role="dialog" data-state="open" id="dlg">
        <button type="button" aria-label="Close" id="close-a">×</button>
        <button type="button" aria-label="Close dialog" id="close-b">×</button>
        <h2 id="heading-a">Rename list</h2>
        <h2 id="heading-b">Long wrapped heading</h2>
      </div>`;
    setRect(document.getElementById("dlg")!, {
      x: 16,
      y: 30,
      width: 358,
      height: 500,
    });
    setRect(document.getElementById("close-a")!, {
      x: 320,
      y: 42,
      width: 44,
      height: 20,
    });
    setRect(document.getElementById("close-b")!, {
      x: 320,
      y: 90,
      width: 44,
      height: 44,
    });
    setRect(document.getElementById("heading-a")!, {
      x: 40,
      y: 50,
      width: 220,
      height: 20,
    });
    // The second heading extends below both close controls and determines
    // the final clearance.
    setRect(document.getElementById("heading-b")!, {
      x: 40,
      y: 100,
      width: 220,
      height: 60,
    });

    syncMobileDialogToastOffset();
    expect(toastTopVar()).toBe(
      `${Math.ceil(160 + DIALOG_TOAST_GAP_PX)}px`,
    );
  });

  it("clears the offset when a dialog is below the top band or closes", () => {
    document.body.innerHTML = `
      <div role="dialog" data-state="open" id="dlg">
        <h2 id="heading">Rename list</h2>
      </div>`;
    setRect(document.getElementById("dlg")!, {
      x: 16,
      y: 240,
      width: 358,
      height: 300,
    });
    setRect(document.getElementById("heading")!, {
      x: 36,
      y: 260,
      width: 200,
      height: 28,
    });

    document.documentElement.style.setProperty(
      DIALOG_TOAST_TOP_VAR,
      "130px",
    );
    syncMobileDialogToastOffset();
    expect(toastTopVar()).toBe("");

    // A dialog that closes (data-state changes) no longer contributes.
    const dlg = document.getElementById("dlg")!;
    setRect(dlg, { x: 16, y: 20, width: 358, height: 300 });
    syncMobileDialogToastOffset();
    expect(toastTopVar()).toBe("112px");
    dlg.setAttribute("data-state", "closed");
    syncMobileDialogToastOffset();
    expect(toastTopVar()).toBe("");
  });

  it("removes the offset on desktop widths", () => {
    stubMatchMedia(false);
    document.body.innerHTML = `
      <div role="dialog" data-state="open" id="dlg">
        <button type="button" aria-label="Close" id="close">×</button>
      </div>`;
    setRect(document.getElementById("dlg")!, {
      x: 0,
      y: 12,
      width: 390,
      height: 400,
    });
    setRect(document.getElementById("close")!, {
      x: 330,
      y: 24,
      width: 44,
      height: 44,
    });
    document.documentElement.style.setProperty(
      DIALOG_TOAST_TOP_VAR,
      "92px",
    );
    syncMobileDialogToastOffset();
    expect(toastTopVar()).toBe("");
  });
});
