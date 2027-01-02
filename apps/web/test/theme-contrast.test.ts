import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * P2/P3: faint-text contrast. The dark `--faint` token must pass WCAG AA on
 * the raised input surface, the selection surface used by selected command
 * palette rows, and the other warm surfaces; faint text must also be opaque
 * (MiniCalendar used `text-faint/70`, which blended down to ~3.1-3.35:1).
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
    tokens[`--${match[1]!}`] = match[2]!;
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

/** sRGB blend of foreground at `opacity` over an opaque background. */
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
    if (entry.isDirectory()) {
      files.push(...sourceFiles(path));
    } else if (/\.(?:ts|tsx|css)$/.test(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

/** Remove comments while preserving line numbers so guardrails ignore prose. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[ \t])\/\/[^\n]*/gm, "$1");
}

const light = tokensIn(blockFor(css, ":root"));
const dark = tokensIn(blockFor(css, ".dark"));

describe("theme --faint contrast", () => {
  it("keeps the audited light theme token unchanged and above AA", () => {
    expect(light["--faint"]?.toLowerCase()).toBe("#6f6656");
    expect(light["--raised"]?.toLowerCase()).toBe("#fffdf8");
    expect(light["--surface"]?.toLowerCase()).toBe("#f4efe5");
    expect(light["--selection"]?.toLowerCase()).toBe("#efe4d3");
    for (const background of [
      "--canvas",
      "--surface",
      "--raised",
      "--selection",
    ]) {
      expect(
        contrastRatio(light["--faint"]!, light[background]!),
        `light faint on ${background}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("makes dark --faint pass WCAG AA on every actual text surface, including selection", () => {
    expect(dark["--raised"]?.toLowerCase()).toBe("#28231c");
    expect(dark["--selection"]?.toLowerCase()).toBe("#33291f");
    for (const background of [
      "--canvas",
      "--surface",
      "--raised",
      "--selection",
      "--accent-soft",
    ]) {
      expect(
        contrastRatio(dark["--faint"]!, dark[background]!),
        `dark faint on ${background}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    // Preserve the muted > faint hierarchy: faint is dimmer than muted.
    expect(contrastRatio(dark["--faint"]!, dark["--raised"]!)).toBeLessThan(
      contrastRatio(dark["--muted"]!, dark["--raised"]!),
    );
    expect(
      contrastRatio(dark["--faint"]!, dark["--selection"]!),
    ).toBeLessThan(
      contrastRatio(dark["--muted"]!, dark["--selection"]!),
    );
  });

  it("keeps input and textarea placeholders bound to --faint", () => {
    expect(css).toMatch(
      /input::placeholder,\s*textarea::placeholder\s*\{[^}]*color:\s*var\(--faint\)/s,
    );
  });

  it("keeps MiniCalendar out-of-month days opaque --faint and command-palette rows on --selection", () => {
    const miniCalendar = readFileSync(
      join(webRoot, "src", "components", "MiniCalendar.tsx"),
      "utf8",
    );
    expect(miniCalendar).toMatch(
      /isToday\s*\?\s*"bg-accent font-semibold text-accent-ink"\s*:\s*!inMonth\s*\?\s*"text-faint"/,
    );
    expect(miniCalendar).not.toContain("text-faint/70");

    const commandPalette = readFileSync(
      join(webRoot, "src", "components", "CommandPalette.tsx"),
      "utf8",
    );
    expect(commandPalette).toContain("data-[selected=true]:bg-selection");
    expect(commandPalette).toContain("text-faint");
  });

  it("prevents opacity-reduced faint text utilities anywhere in web source", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(join(webRoot, "src"))) {
      const source = readFileSync(file, "utf8");
      if (/\btext-faint\/\d+/.test(source)) {
        offenders.push(file.slice(webRoot.length + 1));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps faint icon opacity floors at WCAG 3:1 non-text contrast", () => {
    // 80% is the floor for icon opacity on --faint; check blended contrast
    // across all surfaces for both themes, including selection.
    for (const [theme, tokens] of [
      ["light", light],
      ["dark", dark],
    ] as const) {
      for (const background of [
        "--canvas",
        "--surface",
        "--raised",
        "--selection",
      ]) {
        expect(
          blendedContrast(tokens["--faint"]!, tokens[background]!, 0.8),
          `${theme} faint at 80% on ${background}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }

    // No base `text-faint opacity-<n>` utility below the 80% floor. Variant
    // states like `md:opacity-0` are excluded by the negative lookbehind.
    const offenders: string[] = [];
    for (const file of sourceFiles(join(webRoot, "src"))) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        if (!/\btext-faint\b/.test(line)) return;
        for (const match of line.matchAll(/(?<![:\w-])opacity-(\d+)\b/g)) {
          if (Number.parseInt(match[1]!, 10) < 80) {
            offenders.push(
              `${file.slice(webRoot.length + 1)}:${index + 1}`,
            );
          }
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe("source guardrails", () => {
  const guardrails = [
    {
      label: "undefined text scale classes",
      pattern: /\btext-(?:11|14|16)\b/,
    },
    {
      label: "hardcoded white/black with opacity",
      pattern: /\b(?:bg|text|border)-(?:white|black)\//,
    },
    {
      label: "native window dialog calls",
      pattern: /\bwindow\.(?:confirm|alert|prompt)\s*\(/,
    },
  ];

  for (const { label, pattern } of guardrails) {
    it(`forbids ${label} in web source`, () => {
      const offenders: string[] = [];
      for (const file of sourceFiles(join(webRoot, "src"))) {
        const lines = stripComments(readFileSync(file, "utf8")).split("\n");
        lines.forEach((line, index) => {
          if (pattern.test(line)) {
            offenders.push(`${file.slice(webRoot.length + 1)}:${index + 1}`);
          }
        });
      }
      expect(offenders).toEqual([]);
    });
  }
});
