import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { getDeclaration, parseCss } from "./css-inspect";

/**
 * Mobile task menus render as full-width bottom action sheets (matching the
 * existing BottomSheet safe-area/backdrop pattern) so tall flattened Actions
 * menus never clip under the tab bar or leave the capture FAB peeking out.
 * Date inputs also get normalized WebKit styling plus a visible empty cue.
 */
function readStylesheet(): string {
  const candidates = [
    resolve(process.cwd(), "src/index.css"),
    resolve(process.cwd(), "apps/web/src/index.css"),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  expect(found, "apps/web/src/index.css not found from process.cwd()").toBeTruthy();
  return readFileSync(found!, "utf8");
}

const MOBILE_MEDIA = "@media (max-width: 767px)";
const css = readStylesheet();
const rules = parseCss(css);

function findRule(selector: string, options: { media?: string } = {}) {
  return rules.find((rule) => {
    if (!rule.selectors.includes(selector)) return false;
    if (options.media !== undefined && !rule.atRules.includes(options.media)) {
      return false;
    }
    return true;
  });
}

describe("mobile task menu bottom-sheet CSS", () => {
  it("anchors the Radix popper wrapper for task menus to the bottom edge", () => {
    const wrapper = findRule(
      "[data-radix-popper-content-wrapper]:has(> .task-menu-sheet)",
      { media: MOBILE_MEDIA },
    );
    expect(wrapper?.atRules).toEqual([MOBILE_MEDIA]);
    expect(getDeclaration(wrapper, "position")?.value).toBe("fixed");
    expect(getDeclaration(wrapper, "inset")?.value).toBe("auto 0 0 0");
    expect(getDeclaration(wrapper, "width")?.value).toBe("100%");
    expect(getDeclaration(wrapper, "transform")?.value).toBe("none");
    expect(getDeclaration(wrapper, "z-index")?.value).toBe("60");
    expect(getDeclaration(wrapper, "position")?.important).toBe(true);
    expect(getDeclaration(wrapper, "transform")?.important).toBe(true);
  });

  it("styles task menus as safe-area-aware scrollable bottom sheets", () => {
    const sheet = findRule(".task-menu-sheet", { media: MOBILE_MEDIA });
    expect(sheet?.atRules).toEqual([MOBILE_MEDIA]);
    expect(sheet?.layers).toEqual([]);
    expect(getDeclaration(sheet, "width")?.value).toBe("100%");
    expect(getDeclaration(sheet, "min-width")?.value).toBe("0");
    expect(getDeclaration(sheet, "max-height")?.value).toBe(
      "min(78dvh, calc(100dvh - env(safe-area-inset-top, 0px) - 12px))",
    );
    expect(getDeclaration(sheet, "border-radius")?.value).toBe("16px 16px 0 0");
    expect(getDeclaration(sheet, "padding")?.value).toBe(
      "0.5rem 0.5rem calc(0.5rem + env(safe-area-inset-bottom, 0px))",
    );
    expect(getDeclaration(sheet, "overscroll-behavior")?.value).toBe("contain");
  });

  it("dims the page and covers the capture FAB behind an open task menu", () => {
    const backdrop = findRule(
      'body:has([role="menu"].task-menu-sheet[data-state="open"])::before',
      { media: MOBILE_MEDIA },
    );
    expect(backdrop?.atRules).toEqual([MOBILE_MEDIA]);
    expect(getDeclaration(backdrop, "position")?.value).toBe("fixed");
    expect(getDeclaration(backdrop, "z-index")?.value).toBe("55");
    expect(getDeclaration(backdrop, "background")?.value).toBe("var(--overlay)");
    expect(getDeclaration(backdrop, "pointer-events")?.value).toBe("none");
  });
});

describe("mobile date input styling", () => {
  it("normalizes date inputs and aligns the WebKit inner value", () => {
    const dateInput = findRule(".date-input");
    expect(dateInput).toBeDefined();
    expect(getDeclaration(dateInput, "width")?.value).toBe("100%");
    expect(getDeclaration(dateInput, "min-width")?.value).toBe("0");
    expect(getDeclaration(dateInput, "min-height")?.value).toBe("44px");
    expect(getDeclaration(dateInput, "appearance")?.value).toBe("none");
    expect(getDeclaration(dateInput, "color-scheme")?.value).toBe("inherit");

    const valueRule = findRule(".date-input::-webkit-date-and-time-value");
    expect(valueRule).toBeDefined();
    expect(getDeclaration(valueRule, "text-align")?.value).toBe("left");

    const indicatorDark = findRule(
      ".dark .date-input::-webkit-calendar-picker-indicator",
    );
    expect(indicatorDark).toBeDefined();
    // Under `color-scheme: dark` Chromium already renders a light picker
    // indicator; an invert() filter flipped it back to dark grey on the dark
    // input surface. Rely on opacity only.
    expect(getDeclaration(indicatorDark, "filter")).toBeUndefined();
    expect(getDeclaration(indicatorDark, "opacity")?.value).toBe("0.9");
  });
});
