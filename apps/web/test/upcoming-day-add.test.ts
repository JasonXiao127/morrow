import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * P3: the per-day "Add a reminder for …" button was a 32px hover-only
 * control (`opacity-0` until `group-hover/day`), so it was invisible on
 * touch screens. Pin its mobile/touch presentation: visible default, 44px
 * target, and the desktop md+ hover-only reveal preserved.
 *
 * UpcomingPage needs the router/query/shell stack to render, so — following
 * the password-a11y source-pin precedent — parse the button's JSX attributes
 * order-independently and assert its class tokens.
 */
function readSrc(relative: string): string {
  const candidates = [
    resolve(process.cwd(), "src", relative),
    resolve(process.cwd(), "apps/web/src", relative),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  expect(found, `${relative} not found from process.cwd()`).toBeTruthy();
  return readFileSync(found!, "utf8");
}

/** Find the end of a JSX opening tag, ignoring `>` inside strings/braces. */
function openingTagEnd(source: string, start: number): number {
  let braceDepth = 0;
  let quote: "`" | '"' | "'" | null = null;
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index]!;
    if (quote) {
      if (char === "\\") {
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
    } else if (char === "{") {
      braceDepth += 1;
    } else if (char === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (char === ">" && braceDepth === 0) {
      return index;
    }
  }
  return -1;
}

function extractOpeningTags(source: string, tagName: string): string[] {
  const tags: string[] = [];
  const opener = `<${tagName}`;
  let searchFrom = 0;
  while (true) {
    const start = source.indexOf(opener, searchFrom);
    if (start === -1) break;
    const next = source[start + opener.length];
    if (next && !/[\s/>]/.test(next)) {
      searchFrom = start + opener.length;
      continue;
    }
    const end = openingTagEnd(source, start);
    if (end === -1) break;
    tags.push(source.slice(start, end + 1));
    searchFrom = end + 1;
  }
  return tags;
}

/** Parse JSX attributes into name -> raw string/expression value. */
function parseJsxAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const end = tag.length - 1; // closing '>'
  let index = tag.indexOf("<") + 1;
  while (index < end && /[A-Za-z0-9_:-]/.test(tag[index]!)) index += 1;
  while (index < end) {
    while (index < end && /\s/.test(tag[index]!)) index += 1;
    if (index >= end) break;
    if (tag[index] === "/" || tag[index] === ">") {
      index += 1;
      continue;
    }
    const nameStart = index;
    while (index < end && /[A-Za-z0-9_:-]/.test(tag[index]!)) index += 1;
    const name = tag.slice(nameStart, index);
    if (!name) {
      index += 1;
      continue;
    }
    while (index < end && /\s/.test(tag[index]!)) index += 1;
    if (tag[index] !== "=") {
      attributes.set(name, "");
      continue;
    }
    index += 1;
    while (index < end && /\s/.test(tag[index]!)) index += 1;
    const char = tag[index];
    if (char === '"' || char === "'") {
      index += 1;
      const valueStart = index;
      while (index < end && tag[index] !== char) index += 1;
      attributes.set(name, tag.slice(valueStart, index));
      index += 1;
    } else if (char === "{") {
      const expressionStart = index;
      let depth = 0;
      let quote: string | null = null;
      for (; index < end; index += 1) {
        const current = tag[index]!;
        if (quote) {
          if (current === "\\") {
            index += 1;
          } else if (current === quote) {
            quote = null;
          }
          continue;
        }
        if (current === '"' || current === "'" || current === "`") {
          quote = current;
        } else if (current === "{") {
          depth += 1;
        } else if (current === "}") {
          depth -= 1;
          if (depth === 0) {
            index += 1;
            break;
          }
        }
      }
      attributes.set(name, tag.slice(expressionStart, index));
    } else {
      const valueStart = index;
      while (index < end && !/\s/.test(tag[index]!)) index += 1;
      attributes.set(name, tag.slice(valueStart, index));
    }
  }
  return attributes;
}

function classTokens(rawClassName: string | undefined): Set<string> {
  if (!rawClassName) return new Set();
  if (rawClassName.trim().startsWith("{")) {
    const literals = [...rawClassName.matchAll(/["'`]([^"'`]*)["'`]/g)]
      .map((match) => match[1]!)
      .join(" ");
    return new Set(literals.split(/\s+/).filter(Boolean));
  }
  return new Set(rawClassName.split(/\s+/).filter(Boolean));
}

describe("Upcoming day add action touch visibility", () => {
  it("is visible and 44px by default, hiding only on md+ hover/focus", () => {
    const source = readSrc("pages/UpcomingPage.tsx");
    const button = extractOpeningTags(source, "button")
      .map((tag) => ({ tag, attributes: parseJsxAttributes(tag) }))
      .find(({ attributes }) => {
        const label = attributes.get("aria-label") ?? "";
        return /Add a reminder for\s*\$\{\s*label\s*\}/.test(label);
      });
    expect(button, "day add button not found").toBeDefined();

    const classes = classTokens(button!.attributes.get("className"));
    expect(classes.has("touch-reveal-action")).toBe(true);
    expect(classes.has("opacity-100")).toBe(true);
    expect(classes.has("h-11")).toBe(true);
    expect(classes.has("w-11")).toBe(true);
    expect(classes.has("opacity-0")).toBe(false);
    expect(classes.has("md:opacity-0")).toBe(true);
    expect(classes.has("md:h-8")).toBe(true);
    expect(classes.has("md:w-8")).toBe(true);
    expect(classes.has("md:group-hover/day:opacity-100")).toBe(true);
    expect(classes.has("md:group-focus-within/day:opacity-100")).toBe(true);
  });
});
