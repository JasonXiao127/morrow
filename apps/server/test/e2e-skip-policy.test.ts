/**
 * Browser e2e project-gated skip policy.
 *
 * Playwright runs each e2e-browser spec under both named projects (`desktop`
 * and `mobile`). Specs that only apply to one project call
 * `test.skip(testInfo.project.name !== "<project>", "<reason>")` (sometimes via
 * a small helper). This guard keeps those skips honest:
 *  - the project named in the condition exists in playwright.config.ts;
 *  - the spec file and each named test that either contains a project-gated
 *    skip or calls a local project-gated helper (e.g. desktopOnly) are
 *    documented in e2e-browser/README.md's project-gated skip table;
 *  - no spec uses test.only/test.fixme (or describe variants) or an
 *    empty/trivially true test.skip();
 *  - CI runs ./e2e.sh, which invokes playwright.config.ts without filtering
 *    projects, so both named projects execute in the browser job.
 *
 * Checks are source-level and intentionally independent of line numbers and
 * exact reason wording.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const E2E_DIR = path.join(REPO_ROOT, "apps/web/e2e-browser");
const PLAYWRIGHT_CONFIG = "apps/web/playwright.config.ts";
const E2E_README = "apps/web/e2e-browser/README.md";
const CI_WORKFLOW = ".github/workflows/ci.yml";
const E2E_SCRIPT = "e2e.sh";

interface ProjectGatedSkip {
  file: string;
  line: number;
  title: string | null;
  helper: string | null;
  helperTitles: string[];
  projects: string[];
  call: string;
}

interface TestBlock {
  title: string;
  start: number;
  end: number;
}

interface NamedFunctionBlock {
  name: string;
  start: number;
  end: number;
}

interface ForbiddenDirective {
  file: string;
  line: number;
  kind: string;
  detail: string;
}

function readText(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function lineAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

/**
 * Replace comments and string/template literal contents with spaces while
 * preserving length and newlines. This lets us find calls and balance
 * parentheses without being fooled by punctuation inside comments or strings.
 */
function maskNonCode(source: string): string {
  const chars = source.split("");
  const blank = (index: number): void => {
    if (chars[index] !== "\n" && chars[index] !== "\r") chars[index] = " ";
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        blank(i);
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          blank(i);
          blank(i + 1);
          i += 2;
          break;
        }
        blank(i);
        i += 1;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      blank(i);
      i += 1;
      while (i < source.length) {
        const current = source[i]!;
        if (current === "\\") {
          blank(i);
          i += 1;
          if (i < source.length) {
            blank(i);
            i += 1;
          }
          continue;
        }
        if (current === quote) {
          blank(i);
          i += 1;
          break;
        }
        blank(i);
        i += 1;
      }
      continue;
    }

    i += 1;
  }
  return chars.join("");
}

function matchingDelimiter(
  masked: string,
  openIndex: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractReferencedProjects(callText: string): string[] {
  const names = new Set<string>();
  const patterns = [
    // testInfo.project.name !== "desktop" (with optional parentheses)
    /\b(?:project\s*\.\s*name|projectName)\s*(?:!==|!=|===|==)\s*\(?\s*(["'`])([^"'`]+)\1/g,
    // "desktop" === testInfo.project.name
    /(["'`])([^"'`]+)\1\s*\)?\s*(?:!==|!=|===|==)\s*\(?\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)*(?:project\s*\.\s*name|projectName)\b/g,
    // testInfo.project.name.startsWith("mobile") and friends
    /\b(?:project\s*\.\s*name|projectName)\s*\.\s*(?:includes|startsWith|endsWith)\s*\(\s*(["'`])([^"'`]+)\1/g,
  ];
  for (const pattern of patterns) {
    for (const match of callText.matchAll(pattern)) {
      const name = match[2];
      if (name) names.add(name);
    }
  }
  return [...names];
}

function readStringLiteralAt(
  source: string,
  startIndex: number,
  limit: number,
): { value: string; end: number } | null {
  let i = startIndex;
  while (i < limit && /\s/.test(source[i]!)) i += 1;
  const quote = source[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let value = "";
  for (i += 1; i < limit; i += 1) {
    const ch = source[i]!;
    if (ch === "\\") {
      const escaped = source[i + 1];
      if (escaped === undefined) return null;
      if (escaped === "n") value += "\n";
      else if (escaped === "t") value += "\t";
      else if (escaped === "r") value += "\r";
      else value += escaped;
      i += 1;
      continue;
    }
    if (ch === quote) return { value, end: i };
    value += ch;
  }
  return null;
}

/**
 * Locate top-level `test("title", ...)` blocks so a skip call can be tied to
 * the named test that contains it. `test.describe(...)`, `test.skip(...)`, and
 * other dotted Playwright calls are not matched.
 */
function findTestBlocks(source: string, masked: string): TestBlock[] {
  const blocks: TestBlock[] = [];
  const testCall = /\btest\s*\(/g;
  for (const match of masked.matchAll(testCall)) {
    const start = match.index;
    if (start === undefined) continue;
    const openIndex = start + match[0].length - 1;
    const closeIndex = matchingDelimiter(masked, openIndex, "(", ")");
    if (closeIndex === -1) continue;
    const title = readStringLiteralAt(source, openIndex + 1, closeIndex);
    if (!title) continue;
    blocks.push({ title: title.value, start, end: closeIndex });
  }
  return blocks;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function firstTopLevelArgument(code: string): string {
  let depth = 0;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}")
      depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) return code.slice(0, i);
  }
  return code;
}

function unwrapParens(value: string): string {
  let current = value.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < current.length; i += 1) {
      const ch = current[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0 && i < current.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

/**
 * Reject focused/disabled Playwright tests and unconditional skips in code.
 * Comments and string literals are masked first so documentation or test data
 * mentioning these tokens is not flagged.
 */
function scanForbiddenDirectives(
  file: string,
  source: string,
): ForbiddenDirective[] {
  const masked = maskNonCode(source);
  const violations: ForbiddenDirective[] = [];

  const focusOrFixme =
    /\btest\s*\.\s*(?:(?:describe\s*\.\s*)?(?:only|fixme))\b/g;
  for (const match of masked.matchAll(focusOrFixme)) {
    const start = match.index;
    if (start === undefined) continue;
    const kind = match[0].replace(/\s+/g, "");
    violations.push({
      file,
      line: lineAt(source, start),
      kind,
      detail: kind,
    });
  }

  const skipCall = /\btest\s*\.\s*(?:describe\s*\.\s*)?skip\s*\(/g;
  for (const match of masked.matchAll(skipCall)) {
    const start = match.index;
    if (start === undefined) continue;
    const openIndex = start + match[0].length - 1;
    const closeIndex = matchingDelimiter(masked, openIndex, "(", ")");
    if (closeIndex === -1) continue;
    const callCode = masked.slice(openIndex + 1, closeIndex);
    const condition = unwrapParens(firstTopLevelArgument(callCode));
    if (condition !== "" && condition !== "true") continue;
    const kind = match[0]
      .replace(/\s*\(\s*$/, "")
      .replace(/\s+/g, "");
    violations.push({
      file,
      line: lineAt(source, start),
      kind,
      detail: `${kind}(${condition})`,
    });
  }

  return violations;
}

/**
 * Locate local helper functions whose bodies can wrap a project-gated skip
 * (e.g. `const desktopOnly = (testInfo) => { test.skip(...); };`) so named
 * tests that invoke them can be tied to the skip.
 */
function findNamedFunctionBlocks(masked: string): NamedFunctionBlock[] {
  const blocks: NamedFunctionBlock[] = [];

  for (const match of masked.matchAll(
    /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g,
  )) {
    const start = match.index;
    if (start === undefined) continue;
    const name = match[1];
    if (!name) continue;
    const openParen = start + match[0].length - 1;
    const closeParen = matchingDelimiter(masked, openParen, "(", ")");
    if (closeParen === -1) continue;
    const openBrace = masked.indexOf("{", closeParen);
    if (openBrace === -1) continue;
    const closeBrace = matchingDelimiter(masked, openBrace, "{", "}");
    if (closeBrace === -1) continue;
    blocks.push({ name, start, end: closeBrace });
  }

  for (const match of masked.matchAll(
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*/g,
  )) {
    const start = match.index;
    if (start === undefined) continue;
    const name = match[1];
    if (!name) continue;
    let i = start + match[0].length;
    if (masked.startsWith("async", i) && /\s/.test(masked[i + 5] ?? "")) {
      i += 5;
      while (i < masked.length && /\s/.test(masked[i]!)) i += 1;
    }

    let afterParams: number;
    if (masked[i] === "(") {
      const closeParen = matchingDelimiter(masked, i, "(", ")");
      if (closeParen === -1) continue;
      afterParams = closeParen + 1;
    } else {
      const identifier = /^[A-Za-z_$][\w$]*/.exec(masked.slice(i));
      if (!identifier) continue;
      afterParams = i + identifier[0].length;
    }

    const arrow = masked.indexOf("=>", afterParams);
    if (arrow === -1 || arrow - afterParams > 200) continue;
    if (masked.slice(afterParams, arrow).includes(";")) continue;

    let bodyStart = arrow + 2;
    while (bodyStart < masked.length && /\s/.test(masked[bodyStart]!)) {
      bodyStart += 1;
    }
    if (masked[bodyStart] === "{") {
      const closeBrace = matchingDelimiter(masked, bodyStart, "{", "}");
      if (closeBrace === -1) continue;
      blocks.push({ name, start, end: closeBrace });
    } else {
      const semicolon = masked.indexOf(";", bodyStart);
      blocks.push({
        name,
        start,
        end: semicolon === -1 ? masked.length - 1 : semicolon,
      });
    }
  }

  return blocks;
}

function callsIdentifier(maskedCode: string, name: string): boolean {
  return new RegExp(`\\b${escapeRegExp(name)}\\s*\\(`).test(maskedCode);
}

/**
 * Find every test.skip(...) / test.describe.skip(...) call whose condition
 * refers to the Playwright project name. Non-project skips (e.g. env-gated
 * chaos runs) are ignored. A skip inside a named `test("...")` block carries
 * that title; a skip inside a local helper carries the helper name plus the
 * titles of test blocks that invoke that helper.
 */
function scanProjectGatedSkips(
  file: string,
  source: string,
): ProjectGatedSkip[] {
  const masked = maskNonCode(source);
  const testBlocks = findTestBlocks(source, masked);
  const functionBlocks = findNamedFunctionBlocks(masked);
  const skips: ProjectGatedSkip[] = [];
  const skipCall = /\btest\s*\.\s*(?:describe\s*\.\s*)?skip\s*\(/g;

  for (const match of masked.matchAll(skipCall)) {
    const start = match.index;
    if (start === undefined) continue;
    const openIndex = start + match[0].length - 1;
    const closeIndex = matchingDelimiter(masked, openIndex, "(", ")");
    if (closeIndex === -1) {
      throw new Error(
        `Unclosed test.skip call in ${file}:${lineAt(source, start)}`,
      );
    }
    const callText = source.slice(openIndex + 1, closeIndex);
    const callCode = masked.slice(openIndex + 1, closeIndex);
    if (!/\b(?:project\s*\.\s*name|projectName)\b/.test(callCode)) continue;
    const enclosingTest = testBlocks
      .filter((block) => block.start < start && start < block.end)
      .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
    const enclosingFunction = functionBlocks
      .filter((block) => block.start < start && start < block.end)
      .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
    const helper =
      enclosingTest === undefined ? (enclosingFunction?.name ?? null) : null;
    const helperTitles =
      helper === null
        ? []
        : testBlocks
            .filter((block) =>
              callsIdentifier(
                masked.slice(block.start, block.end + 1),
                helper,
              ),
            )
            .map((block) => block.title);
    skips.push({
      file,
      line: lineAt(source, start),
      title: enclosingTest?.title ?? null,
      helper,
      helperTitles,
      projects: extractReferencedProjects(callText),
      call: callText.trim().replace(/\s+/g, " "),
    });
  }
  return skips;
}

function undocumentedSkipTitles(
  skips: ProjectGatedSkip[],
  section: string,
): string[] {
  const missing: string[] = [];
  for (const skip of skips) {
    const titles = new Set<string>();
    if (skip.title !== null) titles.add(skip.title);
    for (const title of skip.helperTitles) titles.add(title);
    for (const title of titles) {
      if (!section.includes(title)) missing.push(`${skip.file}: ${title}`);
    }
  }
  return missing;
}

function specFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return specFiles(full);
      return entry.isFile() && /\.spec\.tsx?$/.test(entry.name) ? [full] : [];
    })
    .sort();
}

function playwrightProjectNames(config: string): string[] {
  const masked = maskNonCode(config);
  const projectsKey = /\bprojects\s*:\s*\[/.exec(masked);
  if (!projectsKey || projectsKey.index === undefined) return [];
  const openIndex = projectsKey.index + projectsKey[0].length - 1;
  const closeIndex = matchingDelimiter(masked, openIndex, "[", "]");
  if (closeIndex === -1) return [];
  const projectsText = config.slice(openIndex + 1, closeIndex);
  const names: string[] = [];
  for (const match of projectsText.matchAll(
    /\bname\s*:\s*(["'`])([^"'`]+)\1/g,
  )) {
    if (match[2]) names.push(match[2]);
  }
  return names;
}

function projectGatedSkipSection(readme: string): string | null {
  const heading = /^##\s+Project-gated skips\b.*$/im.exec(readme);
  if (!heading || heading.index === undefined) return null;
  const rest = readme.slice(heading.index + heading[0].length);
  const nextHeading = /\n##\s+/m.exec(rest);
  return nextHeading ? rest.slice(0, nextHeading.index) : rest;
}

function nonCommentLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => !/^\s*#/.test(line));
}

describe("e2e project-gated skip policy", () => {
  const scans = specFiles(E2E_DIR).map((fullPath) => {
    const file = path.relative(E2E_DIR, fullPath).replaceAll(path.sep, "/");
    return scanProjectGatedSkips(file, readFileSync(fullPath, "utf8"));
  });
  const skips = scans.flat();
  const skippedFiles = [...new Set(skips.map((skip) => skip.file))].sort();
  const configuredProjects = playwrightProjectNames(
    readText(PLAYWRIGHT_CONFIG),
  );
  const readme = readText(E2E_README);
  const skipSection = projectGatedSkipSection(readme);

  it("recognizes inline, multiline, helper-wrapped, and describe project-gated skips", () => {
    const sample = [
      `test("inline skip test", async ({ page }, testInfo) => { test.skip(testInfo.project.name !== "desktop", "desktop only"); });`,
      `test(\n  "multiline skip test",\n  async ({ page }, testInfo) => {\n    test.skip(\n      testInfo.project.name !== "mobile",\n      "mobile only",\n    );\n  },\n);`,
      `const desktopOnly = (testInfo: { project: { name: string } }): void => { test.skip(testInfo.project.name !== 'desktop', "helper"); };`,
      `test("helper-called test", async ({ page }, testInfo) => { desktopOnly(testInfo); await page.goto("/"); });`,
      `test.describe.skip("mobile" === testInfo.project.name, "describe skip");`,
      `test.skip(process.env["QA_CHAOS"] !== "1", "not project-gated");`,
    ].join("\n");
    const found = scanProjectGatedSkips("sample.spec.ts", sample);
    expect(found.map((skip) => skip.projects)).toEqual([
      ["desktop"],
      ["mobile"],
      ["desktop"],
      ["mobile"],
    ]);
    expect(found.map((skip) => skip.title)).toEqual([
      "inline skip test",
      "multiline skip test",
      null,
      null,
    ]);
    expect(found.map((skip) => skip.helper)).toEqual([
      null,
      null,
      "desktopOnly",
      null,
    ]);
    expect(found.map((skip) => skip.helperTitles)).toEqual([
      [],
      [],
      ["helper-called test"],
      [],
    ]);
  });

  it("detects a README section that omits a helper-wrapped project-gated test title", () => {
    const source = [
      `const desktopOnly = (testInfo: { project: { name: string } }): void => { test.skip(testInfo.project.name !== "desktop", "desktop only"); };`,
      `test("helper-gated desktop test", async ({ page }, testInfo) => { desktopOnly(testInfo); });`,
    ].join("\n");
    const found = scanProjectGatedSkips("sample.spec.ts", source);
    expect(found).toHaveLength(1);
    expect(found[0]?.helper).toBe("desktopOnly");
    expect(found[0]?.helperTitles).toEqual(["helper-gated desktop test"]);
    const incompleteSection =
      "| `sample.spec.ts` | `desktopOnly` helper | desktop only | `desktop` |";
    expect(undocumentedSkipTitles(found, incompleteSection)).toEqual([
      "sample.spec.ts: helper-gated desktop test",
    ]);
    expect(
      undocumentedSkipTitles(
        found,
        `${incompleteSection}\n\`helper-gated desktop test\``,
      ),
    ).toEqual([]);
  });

  it("detects a README section that omits a named project-gated test title", () => {
    const source = `test("sidebar list actions and Upcoming day add are visible 44px targets", async ({ page }, testInfo) => { test.skip(testInfo.project.name !== "mobile", "mobile only"); });`;
    const found = scanProjectGatedSkips("sample.spec.ts", source);
    expect(found).toHaveLength(1);
    expect(found[0]?.title).toBe(
      "sidebar list actions and Upcoming day add are visible 44px targets",
    );
    const incompleteSection =
      "| `sample.spec.ts` | project-gated skip | mobile only | `mobile` |";
    expect(undocumentedSkipTitles(found, incompleteSection)).toEqual([
      "sample.spec.ts: sidebar list actions and Upcoming day add are visible 44px targets",
    ]);
    expect(
      undocumentedSkipTitles(
        found,
        `${incompleteSection}\n| \`sample.spec.ts\` | \`sidebar list actions and Upcoming day add are visible 44px targets\` | ... |`,
      ),
    ).toEqual([]);
  });

  it("rejects only/fixme directives and empty or trivially true skips", () => {
    const sample = [
      `test.only("focused", async () => {});`,
      `test.describe.only("focused describe", () => {});`,
      `test.fixme("known broken", async () => {});`,
      `test.describe.fixme("known broken describe", () => {});`,
      `test.skip();`,
      `test.skip(true, "always skipped");`,
      `test.skip( true );`,
      `test.skip((true), "parenthesized");`,
      `test.describe.skip(true, "always skipped");`,
    ].join("\n");
    const found = scanForbiddenDirectives("sample.spec.ts", sample);
    expect(found.map((item) => item.kind).sort()).toEqual(
      [
        "test.describe.fixme",
        "test.describe.only",
        "test.describe.skip",
        "test.fixme",
        "test.only",
        "test.skip",
        "test.skip",
        "test.skip",
        "test.skip",
      ].sort(),
    );
    expect(
      found
        .filter((item) => item.kind === "test.skip")
        .map((item) => item.detail),
    ).toEqual([
      "test.skip()",
      "test.skip(true)",
      "test.skip(true)",
      "test.skip(true)",
    ]);
  });

  it("allows conditional skips and ignores forbidden tokens in comments/strings", () => {
    const allowed = [
      `// test.only("commented", async () => {});`,
      `/* test.fixme("commented"); test.skip(); */`,
      `const label = "test.only test.fixme test.skip()";`,
      `test("project-gated test", async ({ page }, testInfo) => { test.skip(testInfo.project.name !== "desktop", "desktop only"); });`,
      `test.skip(process.env["QA_CHAOS"] !== "1", "chaos");`,
      `test.skip(false, "disabled");`,
      `test.skip((testInfo) => testInfo.project.name !== "mobile", "callback");`,
    ].join("\n");
    expect(scanForbiddenDirectives("sample.spec.ts", allowed)).toEqual([]);
  });

  it("has no test.only/test.fixme directives or empty/trivial skips in e2e-browser specs", () => {
    const violations = specFiles(E2E_DIR).flatMap((fullPath) => {
      const file = path.relative(E2E_DIR, fullPath).replaceAll(path.sep, "/");
      return scanForbiddenDirectives(file, readFileSync(fullPath, "utf8"));
    });
    expect(
      violations.map(
        (violation) =>
          `${violation.file}:${violation.line} ${violation.detail}`,
      ),
    ).toEqual([]);
  });

  it("references only projects configured in playwright.config.ts", () => {
    const unresolved = skips
      .filter((skip) => skip.projects.length === 0)
      .map(
        (skip) =>
          `${skip.file}:${skip.line} has a project-gated skip whose project literal could not be parsed (${skip.call})`,
      );
    expect(unresolved).toEqual([]);

    const unknown = skips.flatMap((skip) =>
      skip.projects
        .filter((project) => !configuredProjects.includes(project))
        .map(
          (project) =>
            `${skip.file}:${skip.line} skips for unknown project "${project}" (configured: ${configuredProjects.join(", ")})`,
        ),
    );
    expect(unknown).toEqual([]);
  });

  it("documents every project-gated skip spec in e2e-browser/README.md", () => {
    expect(
      skipSection,
      "apps/web/e2e-browser/README.md needs a '## Project-gated skips' section",
    ).not.toBeNull();
    if (skipSection === null) return;

    const undocumented = skippedFiles.filter(
      (file) => !skipSection.includes(file),
    );
    expect(undocumented).toEqual([]);
  });

  it("documents every named project-gated test title in e2e-browser/README.md", () => {
    expect(
      skipSection,
      "apps/web/e2e-browser/README.md needs a '## Project-gated skips' section",
    ).not.toBeNull();
    if (skipSection === null) return;

    expect(undocumentedSkipTitles(skips, skipSection)).toEqual([]);
  });

  it("runs ./e2e.sh from CI with both desktop and mobile Playwright projects", () => {
    expect(
      configuredProjects,
      "playwright.config.ts must define both named projects",
    ).toEqual(expect.arrayContaining(["desktop", "mobile"]));

    const ciLines = nonCommentLines(readText(CI_WORKFLOW));
    const ciE2eRuns = ciLines.filter(
      (line) =>
        /^\s*(?:-\s*)?run:\s*/.test(line) &&
        /(?:^|\s)\.\/e2e\.sh(?:\s|$)/.test(line),
    );
    expect(
      ciE2eRuns.length,
      ".github/workflows/ci.yml must run ./e2e.sh in a job",
    ).toBeGreaterThan(0);

    const e2eShLines = nonCommentLines(readText(E2E_SCRIPT));
    const playwrightRuns = e2eShLines.filter((line) =>
      /\bplaywright\s+test\b/.test(line),
    );
    expect(
      playwrightRuns.length,
      "e2e.sh must invoke playwright test",
    ).toBeGreaterThan(0);

    const configRuns = playwrightRuns.filter((line) =>
      /--config(?:=|\s+)playwright\.config\.ts\b/.test(line),
    );
    expect(
      configRuns.length,
      "e2e.sh must invoke playwright with playwright.config.ts",
    ).toBeGreaterThan(0);

    for (const line of configRuns) {
      expect(
        line,
        "e2e.sh must not filter projects so both desktop and mobile run",
      ).not.toMatch(/--project\b/);
    }
  });
});
