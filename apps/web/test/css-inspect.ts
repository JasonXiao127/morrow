/**
 * Small brace-aware CSS parser for tests that assert source rules inside
 * specific at-rule/layer blocks without brittle cross-file regexes.
 */
export type CssDeclaration = {
  property: string;
  value: string;
  important: boolean;
};

export type CssRule = {
  selector: string;
  selectors: string[];
  declarations: CssDeclaration[];
  /** Enclosing at-rule preludes, outermost first. */
  atRules: string[];
  /** Enclosing @layer names, outermost first. Empty means unlayered. */
  layers: string[];
  order: number;
};

type ParseContext = {
  atRules: string[];
  layers: string[];
};

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (comment) =>
    comment.replace(/[^\n]/g, " "),
  );
}

export function normalizeCssText(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/\s*,\s*/g, ", ")
    .trim();
}

function normalizeCssValue(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/\s*,\s*/g, ", ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .trim();
}

function splitTopLevel(text: string, delimiter: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parens = 0;
  let brackets = 0;
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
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
    } else if (char === "(") {
      parens += 1;
    } else if (char === ")") {
      parens = Math.max(0, parens - 1);
    } else if (char === "[") {
      brackets += 1;
    } else if (char === "]") {
      brackets = Math.max(0, brackets - 1);
    } else if (char === delimiter && parens === 0 && brackets === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseDeclarations(body: string): CssDeclaration[] {
  const declarations: CssDeclaration[] = [];
  for (const chunk of splitTopLevel(body, ";")) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    let colon = -1;
    let parens = 0;
    let quote: string | null = null;
    for (let index = 0; index < trimmed.length; index += 1) {
      const char = trimmed[index]!;
      if (quote) {
        if (char === "\\") index += 1;
        else if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'" || char === "`") quote = char;
      else if (char === "(") parens += 1;
      else if (char === ")") parens = Math.max(0, parens - 1);
      else if (char === ":" && parens === 0) {
        colon = index;
        break;
      }
    }
    if (colon === -1) continue;
    const property = trimmed.slice(0, colon).trim().toLowerCase();
    const rawValue = trimmed.slice(colon + 1).trim();
    const important = /!\s*important\s*$/i.test(rawValue);
    const value = normalizeCssValue(
      important ? rawValue.replace(/!\s*important\s*$/i, "") : rawValue,
    );
    declarations.push({ property, value, important });
  }
  return declarations;
}

function matchingBrace(
  source: string,
  openIndex: number,
  limit: number,
): number {
  let depth = 1;
  let quote: string | null = null;
  let index = openIndex + 1;
  while (index < limit && depth > 0) {
    const char = source[index]!;
    if (quote) {
      if (char === "\\") index += 2;
      else {
        if (char === quote) quote = null;
        index += 1;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
    }
    index += 1;
  }
  return index - 1;
}

function parseBlock(
  source: string,
  start: number,
  end: number,
  context: ParseContext,
  rules: CssRule[],
): void {
  let index = start;
  while (index < end) {
    while (index < end && /\s/.test(source[index]!)) index += 1;
    if (index >= end) break;
    if (source[index] === ";") {
      index += 1;
      continue;
    }
    const preludeStart = index;
    let parens = 0;
    let brackets = 0;
    let quote: string | null = null;
    while (index < end) {
      const char = source[index]!;
      if (quote) {
        if (char === "\\") index += 1;
        else if (char === quote) quote = null;
        index += 1;
        continue;
      }
      if (char === '"' || char === "'" || char === "`") {
        quote = char;
      } else if (char === "(") {
        parens += 1;
      } else if (char === ")") {
        parens = Math.max(0, parens - 1);
      } else if (char === "[") {
        brackets += 1;
      } else if (char === "]") {
        brackets = Math.max(0, brackets - 1);
      } else if (
        parens === 0 &&
        brackets === 0 &&
        (char === "{" || char === ";" || char === "}")
      ) {
        break;
      }
      index += 1;
    }
    const prelude = normalizeCssText(source.slice(preludeStart, index));
    if (!prelude) {
      if (source[index] === "}" || source[index] === ";") index += 1;
      else index += 1;
      continue;
    }
    const terminator = source[index];
    if (terminator === ";") {
      index += 1;
      continue;
    }
    if (terminator !== "{") {
      index += 1;
      continue;
    }
    const closeIndex = matchingBrace(source, index, end);
    const bodyStart = index + 1;
    const bodyEnd = closeIndex;
    if (prelude.startsWith("@")) {
      const lower = prelude.toLowerCase();
      if (lower.startsWith("@layer")) {
        const layerName = prelude.slice("@layer".length).trim() || "(anonymous)";
        parseBlock(
          source,
          bodyStart,
          bodyEnd,
          {
            atRules: [...context.atRules, prelude],
            layers: [...context.layers, layerName],
          },
          rules,
        );
      } else if (
        lower.startsWith("@media") ||
        lower.startsWith("@supports") ||
        lower.startsWith("@container")
      ) {
        parseBlock(
          source,
          bodyStart,
          bodyEnd,
          { atRules: [...context.atRules, prelude], layers: context.layers },
          rules,
        );
      }
      // Other at-rule blocks (@keyframes, @theme, @font-face) are not
      // selector rules and are skipped for this structural helper.
    } else {
      rules.push({
        selector: prelude,
        selectors: splitTopLevel(prelude, ",").map(normalizeCssText),
        declarations: parseDeclarations(source.slice(bodyStart, bodyEnd)),
        atRules: [...context.atRules],
        layers: [...context.layers],
        order: rules.length,
      });
    }
    index = closeIndex + 1;
  }
}

export function parseCss(css: string): CssRule[] {
  const source = stripComments(css);
  const rules: CssRule[] = [];
  parseBlock(source, 0, source.length, { atRules: [], layers: [] }, rules);
  return rules;
}

export function getDeclaration(
  rule: CssRule | undefined,
  property: string,
): CssDeclaration | undefined {
  if (!rule) return undefined;
  for (let index = rule.declarations.length - 1; index >= 0; index -= 1) {
    const declaration = rule.declarations[index]!;
    if (declaration.property === property) return declaration;
  }
  return undefined;
}
