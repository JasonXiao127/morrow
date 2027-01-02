import { describe, expect, it } from "vitest";
import {
  DIALOG_HEADER_CLEARANCE_PX,
  DIALOG_TOAST_GAP_PX,
  DIALOG_TOAST_ZONE_PX,
  dialogToastTopForDialogs,
  isCloseLabel,
  type DialogToastGeometry,
  type RectLike,
} from "@/lib/mobileToastOffset";

function rect(
  top: number,
  height = 44,
  width = 44,
  bottom = top + height,
): RectLike {
  return { top, bottom, width, height };
}

function dialog(
  top: number,
  options: {
    closeRects?: RectLike[];
    headingRects?: RectLike[];
    height?: number;
  } = {},
): DialogToastGeometry {
  const height = options.height ?? 600;
  return {
    rect: rect(top, height, 350),
    closeRects: options.closeRects ?? [],
    headingRects: options.headingRects ?? [],
  };
}

describe("isCloseLabel", () => {
  it("matches Close/close labels case-insensitively", () => {
    for (const label of [
      "Close",
      "close panel",
      "Close capture",
      "Close task details",
      "Close proposal review",
    ]) {
      expect(isCloseLabel(label), label).toBe(true);
    }
    expect(isCloseLabel("Cancel")).toBe(false);
    expect(isCloseLabel("Close-ish")).toBe(true);
    expect(isCloseLabel(null)).toBe(false);
  });
});

describe("dialogToastTopForDialogs", () => {
  it("returns null when no dialog reaches the top toast band", () => {
    expect(dialogToastTopForDialogs([])).toBeNull();
    expect(
      dialogToastTopForDialogs([
        dialog(DIALOG_TOAST_ZONE_PX + 1, { closeRects: [rect(180)] }),
      ]),
    ).toBeNull();
  });

  it("pushes below a full-height sheet close button", () => {
    // CaptureSheet full-height on mobile: close top ~24, bottom ~68.
    expect(
      dialogToastTopForDialogs([dialog(12, { closeRects: [rect(24, 44)] })]),
    ).toBe(Math.ceil(68 + DIALOG_TOAST_GAP_PX));
  });

  it("clears natural-height sheets using the actual measured close bottom", () => {
    // CaptureSheet natural height on 390x844: close top ~98.5.
    expect(
      dialogToastTopForDialogs([
        dialog(85.5, { closeRects: [rect(98.5, 44)] }),
      ]),
    ).toBe(Math.ceil(142.5 + DIALOG_TOAST_GAP_PX));
  });

  it("uses header geometry when a dialog has no Close-labeled button", () => {
    // OutboxPanel/Conflict/rename centered dialog at the top of a short
    // viewport: dialog top 20, heading top 40 height 28.
    const top = dialogToastTopForDialogs([
      dialog(20, { headingRects: [rect(40, 28, 240)] }),
    ]);
    expect(top).toBe(Math.ceil(20 + DIALOG_HEADER_CLEARANCE_PX));
    expect(top).toBeGreaterThanOrEqual(Math.ceil(68 + DIALOG_TOAST_GAP_PX));
  });

  it("clears a taller wrapped heading that extends past the standard header", () => {
    const headingBottom = 20 + 90;
    const top = dialogToastTopForDialogs([
      dialog(20, { headingRects: [rect(50, 60, 240, headingBottom)] }),
    ]);
    expect(top).toBe(Math.ceil(headingBottom + DIALOG_TOAST_GAP_PX));
  });

  it("clears a close control overlapping the fallback header clearance", () => {
    const top = dialogToastTopForDialogs([
      dialog(150, { closeRects: [rect(175, 44)] }),
    ]);
    expect(top).toBe(Math.ceil(175 + 44 + DIALOG_TOAST_GAP_PX));
    expect(top).toBe(243);
  });

  it("clears a close control just past the toast zone inside the fallback band", () => {
    // Mobile BottomSheet + TaskDetail header: close top 177 is past the
    // 172px zone but inside the 101 + 92 = 193 fallback toast band.
    const top = dialogToastTopForDialogs([
      dialog(101, { closeRects: [rect(177, 44)] }),
    ]);
    expect(top).toBe(Math.ceil(177 + 44 + DIALOG_TOAST_GAP_PX));
    expect(top).toBe(245);
  });

  it("takes the lowest clearance across multiple open dialogs", () => {
    const top = dialogToastTopForDialogs([
      dialog(12, { closeRects: [rect(24)] }),
      dialog(40, { closeRects: [rect(100)] }),
    ]);
    expect(top).toBe(Math.ceil(144 + DIALOG_TOAST_GAP_PX));
  });

  it("ignores hidden/zero-size controls and headings", () => {
    expect(
      dialogToastTopForDialogs([
        dialog(80, {
          closeRects: [{ top: 100, bottom: 144, width: 0, height: 0 }],
          headingRects: [{ top: 90, bottom: 120, width: 1, height: 1 }],
        }),
      ]),
    ).toBe(Math.ceil(80 + DIALOG_HEADER_CLEARANCE_PX));
  });
});
