import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { getDeclaration, parseCss } from "./css-inspect";

/**
 * P2: the sidebar list-action and Upcoming day-add controls hide behind
 * Tailwind's `md:opacity-0` + `hover:hover` group reveal at md+ widths. On a
 * coarse-pointer / hover:none tablet (e.g. 768x1024 touch) that leaves them
 * invisible 32px targets. The unlayered `.touch-reveal-action` rule must
 * override size and opacity for any coarse/touch media regardless of width.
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

const MEDIA = "@media (pointer: coarse), (hover: none), (any-pointer: coarse)";
const css = readStylesheet();
const rules = parseCss(css);

describe("coarse-pointer reveal override CSS", () => {
  it("applies visible 44px sizing under coarse/hover:none/any-coarse media", () => {
    const rule = rules.find(
      (candidate) =>
        candidate.selectors.includes(".touch-reveal-action") &&
        candidate.atRules.includes(MEDIA),
    );
    expect(rule, ".touch-reveal-action rule in coarse media").toBeDefined();
    expect(rule!.atRules).toEqual([MEDIA]);
    expect(rule!.layers).toEqual([]);
    expect(getDeclaration(rule, "width")?.value).toBe("44px");
    expect(getDeclaration(rule, "height")?.value).toBe("44px");
    expect(getDeclaration(rule, "opacity")?.value).toBe("1");
  });

  it("is unlayered so it beats Tailwind's layered md: utilities", () => {
    const rule = rules.find(
      (candidate) =>
        candidate.selectors.includes(".touch-reveal-action") &&
        candidate.atRules.includes(MEDIA),
    );
    expect(rule, ".touch-reveal-action rule in coarse media").toBeDefined();
    // Source rules inside @layer components carry the layer in `layers`;
    // cascade layers mean any unlayered rule outranks every layered utility
    // regardless of source order.
    expect(rule!.layers).toEqual([]);
    const layeredComponentsRule = rules.find(
      (candidate) =>
        candidate.selectors.includes(".icon-btn") &&
        candidate.layers.includes("components"),
    );
    expect(
      layeredComponentsRule,
      "Tailwind component layer rules should still be layered",
    ).toBeDefined();
  });
});
