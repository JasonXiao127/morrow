import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { getDeclaration, parseCss, type CssRule } from "./css-inspect";

/**
 * P3: mobile toasts moved to the top while a dialog/sheet is open, but the
 * 12px inset put them over a full-height `.sheet-content` header and an
 * expanded/persistent toast stack could cover its close button. Pin the
 * dialog-aware top offset variable (fed by the router's close-control
 * measurement), the single-front-toast cap, and the preserved Sonner
 * direction variables / 24px / 44px toast button floors.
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
const COARSE_MEDIA = "@media (pointer: coarse), (hover: none), (any-pointer: coarse)";

const css = readStylesheet();
const rules = parseCss(css);

function selectorRule(
  selector: string,
  options: {
    media?: string;
    unlayered?: boolean;
  } = {},
): CssRule | undefined {
  return rules.find((rule) => {
    if (!rule.selectors.includes(selector)) return false;
    if (options.media !== undefined && !rule.atRules.includes(options.media)) {
      return false;
    }
    if (options.unlayered && rule.layers.length > 0) return false;
    return true;
  });
}

function expectDeclaration(
  rule: CssRule | undefined,
  property: string,
  value: string,
  important = false,
) {
  expect(rule, `rule for ${property} missing`).toBeDefined();
  const declaration = getDeclaration(rule, property);
  expect(declaration, `${property} missing`).toBeDefined();
  expect(declaration!.value).toBe(value);
  expect(declaration!.important).toBe(important);
}

describe("mobile toast-over-sheet CSS contract", () => {
  it("uses the dialog-aware top offset with the 12px inset fallback inside the mobile media block", () => {
    const rule = selectorRule(
      'body:has([role="dialog"][data-state="open"]) [data-sonner-toaster]',
      { media: MOBILE_MEDIA },
    );
    expect(rule?.atRules).toEqual([MOBILE_MEDIA]);
    expectDeclaration(
      rule,
      "top",
      "var(--morrow-dialog-toast-top, calc(env(safe-area-inset-top, 0px) + 12px))",
      true,
    );
    expectDeclaration(rule, "bottom", "auto", true);
  });

  it("caps expanded/persistent stacks to the front toast inside the mobile media block", () => {
    const rule = selectorRule(
      'body:has([role="dialog"][data-state="open"]) [data-sonner-toast]:not([data-front="true"])',
      { media: MOBILE_MEDIA },
    );
    expect(rule?.atRules).toEqual([MOBILE_MEDIA]);
    expectDeclaration(rule, "visibility", "hidden");
    expectDeclaration(rule, "pointer-events", "none");
  });

  it("anchors toasts from the top and preserves top-direction animation inside the mobile media block", () => {
    const toastRule = selectorRule(
      'body:has([role="dialog"][data-state="open"]) [data-sonner-toast]',
      { media: MOBILE_MEDIA },
    );
    expect(toastRule?.atRules).toEqual([MOBILE_MEDIA]);
    expectDeclaration(toastRule, "top", "0");
    expectDeclaration(toastRule, "bottom", "auto");
    expectDeclaration(toastRule, "--lift", "1");
    expectDeclaration(toastRule, "--lift-amount", "calc(1 * var(--gap))");

    const entryRule = selectorRule(
      'body:has([role="dialog"][data-state="open"]) [data-sonner-toast]:not([data-mounted="true"])',
      { media: MOBILE_MEDIA },
    );
    expect(entryRule?.atRules).toEqual([MOBILE_MEDIA]);
    expectDeclaration(entryRule, "--y", "translateY(-100%)");
  });

  it("also moves toasts to the top and caps the stack while a mobile menu is open", () => {
    const toasterRule = selectorRule(
      'body:has([role="menu"][data-state="open"]) [data-sonner-toaster]',
      { media: MOBILE_MEDIA },
    );
    expect(toasterRule?.atRules).toEqual([MOBILE_MEDIA]);
    expectDeclaration(
      toasterRule,
      "top",
      "var(--morrow-dialog-toast-top, calc(env(safe-area-inset-top, 0px) + 12px))",
      true,
    );
    expectDeclaration(toasterRule, "bottom", "auto", true);

    const hiddenRule = selectorRule(
      'body:has([role="menu"][data-state="open"]) [data-sonner-toast]:not([data-front="true"])',
      { media: MOBILE_MEDIA },
    );
    expect(hiddenRule?.atRules).toEqual([MOBILE_MEDIA]);
    expectDeclaration(hiddenRule, "visibility", "hidden");
    expectDeclaration(hiddenRule, "pointer-events", "none");

    const toastRule = selectorRule(
      'body:has([role="menu"][data-state="open"]) [data-sonner-toast]',
      { media: MOBILE_MEDIA },
    );
    expect(toastRule?.atRules).toEqual([MOBILE_MEDIA]);
    expectDeclaration(toastRule, "top", "0");
    expectDeclaration(toastRule, "bottom", "auto");
    expectDeclaration(toastRule, "--lift", "1");
    expectDeclaration(toastRule, "--lift-amount", "calc(1 * var(--gap))");

    const entryRule = selectorRule(
      'body:has([role="menu"][data-state="open"]) [data-sonner-toast]:not([data-mounted="true"])',
      { media: MOBILE_MEDIA },
    );
    expect(entryRule?.atRules).toEqual([MOBILE_MEDIA]);
    expectDeclaration(entryRule, "--y", "translateY(-100%)");
  });

  it("keeps the fine-pointer 24px floor on the unlayered base rule", () => {
    const closeSelector =
      '[data-sonner-toaster] [data-sonner-toast][data-styled="true"] [data-close-button]';
    const rule = rules.find((candidate) => {
      if (!candidate.selectors.includes(closeSelector)) return false;
      return (
        candidate.atRules.length === 0 &&
        candidate.layers.length === 0 &&
        candidate.selectors.includes(
          '[data-sonner-toaster] [data-sonner-toast][data-styled="true"] [data-action]',
        ) &&
        candidate.selectors.includes(
          '[data-sonner-toaster] [data-sonner-toast][data-styled="true"] [data-cancel]',
        )
      );
    });
    expect(rule, "unlayered fine-pointer toast floor rule").toBeDefined();
    expect(rule!.atRules).toEqual([]);
    expect(rule!.layers).toEqual([]);
    expectDeclaration(rule, "min-width", "24px");
    expectDeclaration(rule, "min-height", "24px");
  });

  it("keeps the coarse-pointer 44px bump inside the pointer: coarse block", () => {
    const closeSelector =
      '[data-sonner-toaster] [data-sonner-toast][data-styled="true"] [data-close-button]';
    const closeRule = selectorRule(closeSelector, { media: COARSE_MEDIA });
    expect(closeRule?.atRules).toEqual([COARSE_MEDIA]);
    expect(closeRule!.layers).toEqual([]);
    expectDeclaration(closeRule, "min-width", "44px");
    expectDeclaration(closeRule, "min-height", "44px");
    // Anchored to the top-right corner (away from the leading icon/text)
    // instead of straddling the top-left checkmark.
    expectDeclaration(closeRule, "left", "auto");
    expectDeclaration(closeRule, "right", "0");
    expectDeclaration(closeRule, "transform", "translate(25%, -25%)");

    const paddingRule = selectorRule(
      '[data-sonner-toaster] [data-sonner-toast][data-styled="true"]:has(> [data-close-button])',
      { media: COARSE_MEDIA },
    );
    expect(paddingRule?.atRules).toEqual([COARSE_MEDIA]);
    expectDeclaration(paddingRule, "padding-right", "48px");

    const actionRule = rules.find((candidate) => {
      if (!candidate.atRules.includes(COARSE_MEDIA)) return false;
      return (
        candidate.selectors.includes(
          '[data-sonner-toaster] [data-sonner-toast][data-styled="true"] [data-button]',
        ) &&
        candidate.selectors.includes(
          '[data-sonner-toaster] [data-sonner-toast][data-styled="true"] [data-cancel]',
        )
      );
    });
    expect(actionRule?.atRules).toEqual([COARSE_MEDIA]);
    expectDeclaration(actionRule, "min-width", "44px");
    expectDeclaration(actionRule, "min-height", "44px");
  });
});
