import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { getDeclaration, parseCss } from "./css-inspect";

/**
 * Follow-up accessibility sweep beyond the fixed placeholder/faint/touch
 * items: semantic token contrast (including text opacity utilities and the
 * focus ring), opacity-muted text, and remaining hover-only/compact touch
 * controls at coarse pointers.
 */
function findWebRoot(): string {
  const candidates = [
    resolve(process.cwd(), "src/index.css"),
    resolve(process.cwd(), "apps/web/src/index.css"),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  expect(found, "apps/web/src/index.css not found from process.cwd()").toBeTruthy();
  return resolve(found!, "..", "..");
}

const webRoot = findWebRoot();
const css = readFileSync(join(webRoot, "src", "index.css"), "utf8");
const rules = parseCss(css);

function blockFor(blockCss: string, selector: string): string {
  const start = blockCss.indexOf(`${selector} {`);
  expect(start, `${selector} block missing`).toBeGreaterThanOrEqual(0);
  const end = blockCss.indexOf("}", start);
  expect(end, `${selector} block is unterminated`).toBeGreaterThan(start);
  return blockCss.slice(start, end);
}

function tokensIn(block: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const match of block.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)) {
    tokens[`--${match[1]!}`] = match[2]!.toLowerCase();
  }
  return tokens;
}

function channel(hex: string, offset: number): number {
  return Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
}

function relativeLuminance(hex: string): number {
  const value = hex.replace(/^#/, "");
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const component = channel(value, offset);
    return component <= 0.03928
      ? component / 12.92
      : ((component + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(foreground: string, background: string): number {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function blendedContrast(
  foreground: string,
  background: string,
  opacity: number,
): number {
  const fg = foreground.replace(/^#/, "");
  const bg = background.replace(/^#/, "");
  const blend = [0, 2, 4]
    .map((offset) =>
      Math.round(
        opacity * Number.parseInt(fg.slice(offset, offset + 2), 16) +
          (1 - opacity) * Number.parseInt(bg.slice(offset, offset + 2), 16),
      ),
    )
    .map((component) => component.toString(16).padStart(2, "0"))
    .join("");
  return contrastRatio(`#${blend}`, background);
}

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (/\.(?:ts|tsx|css)$/.test(entry.name)) files.push(path);
  }
  return files;
}

function readSource(...parts: string[]): string {
  return readFileSync(join(webRoot, "src", ...parts), "utf8");
}

const light = tokensIn(blockFor(css, ":root"));
const dark = tokensIn(blockFor(css, ".dark"));
const themes = [
  ["light", light],
  ["dark", dark],
] as const;
const textSurfaces = [
  "--canvas",
  "--surface",
  "--raised",
  "--selection",
];
const softSurfaces = [
  "--accent-soft",
  "--success-soft",
  "--warning-soft",
  "--danger-soft",
  "--info-soft",
];

describe("semantic theme token contrast", () => {
  it("keeps every semantic text token above 4.5:1 on the core surfaces", () => {
    for (const [theme, tokens] of themes) {
      for (const foreground of [
        "--muted",
        "--accent",
        "--success",
        "--warning",
        "--danger",
        "--info",
      ]) {
        for (const background of textSurfaces) {
          expect(
            contrastRatio(tokens[foreground]!, tokens[background]!),
            `${theme} ${foreground} on ${background}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("keeps muted and semantic text readable on the soft status surfaces", () => {
    const ownSoft: Record<string, string> = {
      "--accent": "--accent-soft",
      "--success": "--success-soft",
      "--warning": "--warning-soft",
      "--danger": "--danger-soft",
      "--info": "--info-soft",
    };
    for (const [theme, tokens] of themes) {
      for (const background of softSurfaces) {
        expect(
          contrastRatio(tokens["--muted"]!, tokens[background]!),
          `${theme} muted on ${background}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
      for (const [foreground, background] of Object.entries(ownSoft)) {
        expect(
          contrastRatio(tokens[foreground]!, tokens[background]!),
          `${theme} ${foreground} on ${background}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps primary button ink and focus outlines above their WCAG floors", () => {
    for (const [theme, tokens] of themes) {
      for (const background of ["--accent", "--accent-strong"]) {
        expect(
          contrastRatio(tokens["--accent-ink"]!, tokens[background]!),
          `${theme} accent-ink on ${background}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
      // Focus ring is a non-text indicator: 3:1 against every adjacent surface.
      for (const background of [...textSurfaces, ...softSurfaces]) {
        expect(
          contrastRatio(tokens["--focus"]!, tokens[background]!),
          `${theme} focus on ${background}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("forbids opacity-reduced semantic text utilities that drop below AA", () => {
    const tokenPattern =
      /(?:^|[^a-zA-Z0-9_-])text-(ink-soft|ink|accent-strong|accent|muted|faint|success|warning|danger|info)\/(\d+)\b/g;
    const offenders: string[] = [];
    for (const file of sourceFiles(join(webRoot, "src"))) {
      const source = readFileSync(file, "utf8");
      source.split("\n").forEach((line, index) => {
        for (const match of line.matchAll(tokenPattern)) {
          const token = `--${match[1]!}`;
          const opacity = Number.parseInt(match[2]!, 10) / 100;
          for (const [theme, tokens] of themes) {
            for (const background of [...textSurfaces, ...softSurfaces]) {
              if (
                blendedContrast(
                  tokens[token]!,
                  tokens[background]!,
                  opacity,
                ) < 4.5
              ) {
                offenders.push(
                  `${file.slice(webRoot.length + 1)}:${index + 1} ` +
                    `text-${match[1]}/${match[2]} is ${theme} ${background} < 4.5`,
                );
              }
            }
          }
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it("does not mute ProposalReviewPanel text with a parent opacity utility", () => {
    const source = readSource("components", "ProposalReviewPanel.tsx");
    // Unchecked children keep border-hairline/bg-transparent affordance;
    // opacity-70 pushed muted labels below 4.5:1 on canvas/surface.
    expect(source).toContain('"border-hairline bg-transparent"');
    expect(source).not.toContain("opacity-70");
  });

  it("keeps the unlayered global focus-visible outline wired to --focus", () => {
    const focusRule = rules.find((rule) =>
      rule.selectors.some(
        (selector) =>
          selector.includes(":where(") && selector.includes(":focus-visible"),
      ),
    );
    expect(focusRule, "global :focus-visible rule missing").toBeDefined();
    expect(focusRule!.layers).toEqual([]);
    expect(focusRule!.atRules).toEqual([]);
    expect(getDeclaration(focusRule, "outline")?.value).toContain(
      "2px solid var(--focus)",
    );
    expect(getDeclaration(focusRule, "outline-offset")?.value).toBe("2px");
  });
});

const REVEAL_MEDIA = "@media (pointer: coarse), (hover: none), (any-pointer: coarse)";
const COARSE_MEDIA = REVEAL_MEDIA;

function coarseRule(selector: string) {
  return rules.find(
    (rule) =>
      rule.selectors.includes(selector) &&
      rule.atRules.includes(COARSE_MEDIA) &&
      rule.layers.length === 0,
  );
}

describe("remaining coarse-pointer hover reveals and touch targets", () => {
  it("defines an unlayered opacity-only reveal rule for content-sized hover actions", () => {
    const rule = rules.find(
      (candidate) =>
        candidate.selectors.includes(".touch-reveal-visible") &&
        candidate.atRules.includes(REVEAL_MEDIA),
    );
    expect(rule, ".touch-reveal-visible rule in reveal media").toBeDefined();
    expect(rule!.layers).toEqual([]);
    expect(rule!.atRules).toEqual([REVEAL_MEDIA]);
    expect(getDeclaration(rule, "opacity")?.value).toBe("1");
    // Must not force text chips into a 44px square.
    expect(getDeclaration(rule, "width")).toBeUndefined();
    expect(getDeclaration(rule, "height")).toBeUndefined();
  });

  it("gives every md+ opacity-hidden control a coarse reveal class", () => {
    const offenders: string[] = [];
    let hiddenControls = 0;
    for (const file of sourceFiles(join(webRoot, "src"))) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        if (!line.includes("md:opacity-0")) return;
        hiddenControls += 1;
        if (
          !line.includes("touch-reveal-action") &&
          !line.includes("touch-reveal-visible")
        ) {
          offenders.push(`${file.slice(webRoot.length + 1)}:${index + 1}`);
        }
      });
    }
    expect(hiddenControls).toBeGreaterThanOrEqual(8);
    expect(offenders).toEqual([]);

    expect(readSource("components", "TaskExtras.tsx")).toContain(
      "touch-reveal-action",
    );
    expect(readSource("components", "ListHeaderNote.tsx")).toContain(
      "touch-reveal-visible",
    );
    expect(readSource("components", "taskRowMenus.tsx")).toContain(
      "touch-reveal-visible",
    );
  });

  it("restores 44px targets for icon buttons, compact buttons, inputs/selects, menus, and opt-in utilities", () => {
    const icon = coarseRule(".icon-btn");
    expect(icon).toBeDefined();
    expect(getDeclaration(icon, "width")?.value).toBe("44px");
    expect(getDeclaration(icon, "height")?.value).toBe("44px");

    const button = coarseRule(".btn");
    expect(getDeclaration(button, "min-height")?.value).toBe("44px");

    const field = rules.find(
      (rule) =>
        rule.selectors.includes(".input") &&
        rule.selectors.includes(".select") &&
        rule.atRules.includes(COARSE_MEDIA) &&
        rule.layers.length === 0,
    );
    expect(field).toBeDefined();
    expect(getDeclaration(field, "min-height")?.value).toBe("44px");

    expect(getDeclaration(coarseRule(".touch-min-44"), "min-height")?.value).toBe(
      "44px",
    );
    expect(
      getDeclaration(coarseRule('[role="menuitem"]'), "min-height")?.value,
    ).toBe("44px");

    const touchIcon = coarseRule(".touch-icon-44");
    expect(touchIcon).toBeDefined();
    expect(getDeclaration(touchIcon, "width")?.value).toBe("44px");
    expect(getDeclaration(touchIcon, "height")?.value).toBe("44px");
  });

  it("opts compact non-BEM controls into the coarse 44px floor", () => {
    expect(readSource("components", "ListHeaderNote.tsx")).toContain(
      "touch-min-44",
    );
    expect(readSource("components", "ProposalReviewPanel.tsx")).toContain(
      "touch-min-44",
    );
    expect(readSource("components", "CalendarPanel.tsx")).toContain(
      "touch-min-44",
    );
    expect(readSource("components", "HermesPocketBar.tsx")).toContain(
      "touch-min-44",
    );
    const listPage = readSource("pages", "ListPage.tsx");
    expect(listPage.match(/touch-icon-44/g)?.length ?? 0).toBeGreaterThanOrEqual(
      2,
    );
    expect(listPage).toContain("touch-min-44");
    const calendarPage = readSource("pages", "CalendarPage.tsx");
    expect(calendarPage).toContain("touch-icon-44");
    expect(calendarPage).toContain("touch-min-44");
    expect(readSource("components", "MiniCalendar.tsx")).toContain(
      "touch-min-44",
    );
  });

  it("keeps hover reveals and 44px floors on the same touch media query", () => {
    // A standalone pointer-coarse block left hybrid devices (primary fine
    // pointer, any-pointer coarse) with reveals but compact controls.
    expect(css).not.toMatch(/@media \(pointer: coarse\)\s*\{/);
    expect(rules.some((rule) => rule.atRules.includes(REVEAL_MEDIA))).toBe(true);
  });

  it("keeps active Sidebar list/tag counts readable on the accent-soft active row", () => {
    const sidebar = readSource("components", "Sidebar.tsx");
    expect(sidebar).not.toContain("tabular-nums text-faint");
    expect(
      sidebar.match(/active\s*\?\s*"text-muted"\s*:\s*"text-faint"/g),
    ).toHaveLength(4);
    expect(
      contrastRatio(light["--muted"]!, light["--accent-soft"]!),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(light["--faint"]!, light["--accent-soft"]!),
    ).toBeLessThan(4.5);
  });
});
