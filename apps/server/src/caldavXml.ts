/**
 * Minimal, bounded XML scanner for the CalDAV subset Morrow consumes.
 *
 * The old helpers used unanchored regexes over the raw body. Two DAV clients
 * (and any proxy that rewrites bodies) can legally wrap a property in an XML
 * comment or a CDATA section, which made `<displayname>` extraction miss or
 * return markup. This scanner:
 * - strips comments,
 * - turns `<![CDATA[...]]>` into escaped text,
 * - walks tags with a quote-aware `>` search,
 * - matches local names (`d:displayname` → `displayname`) and attributes.
 *
 * It is not a general XML parser; it is intentionally limited to the elements
 * the CalDAV handlers ask for and never expands external entities.
 */

export interface XmlTag {
  /** Qualified name as written, lower-cased (`d:displayname`). */
  name: string;
  /** Local name without a namespace prefix, lower-cased. */
  local: string;
  closing: boolean;
  selfClosing: boolean;
  attrs: Record<string, string>;
  /** Offset of `>` in the sanitized source. */
  end: number;
  /** Offset of `<` in the sanitized source. */
  start: number;
}

export function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function xmlUnescape(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/** Remove comments and turn CDATA into ordinary escaped text. */
export function sanitizeXml(xml: string): string {
  return xml
    .replaceAll(/<!--[\s\S]*?-->/g, "")
    .replaceAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_match, content: string) =>
      xmlEscape(content),
    );
}

function findTagEnd(xml: string, start: number): number {
  let quote = "";
  for (let i = start; i < xml.length; i += 1) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return i;
  }
  return -1;
}

function parseAttrs(body: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    attrs[(match[1] as string).toLowerCase()] = xmlUnescape(
      (match[3] ?? match[4] ?? "") as string,
    );
  }
  return attrs;
}

function localName(name: string): string {
  const colon = name.indexOf(":");
  return (colon >= 0 ? name.slice(colon + 1) : name).toLowerCase();
}

export function scanXmlTags(xml: string): {
  source: string;
  tags: XmlTag[];
} {
  const source = sanitizeXml(xml);
  const tags: XmlTag[] = [];
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf("<", i);
    if (lt < 0) break;
    if (source.startsWith("<?", lt) || source.startsWith("<!", lt)) {
      const gt = findTagEnd(source, lt + 2);
      i = gt < 0 ? source.length : gt + 1;
      continue;
    }
    const gt = findTagEnd(source, lt + 1);
    if (gt < 0) break;
    const raw = source.slice(lt + 1, gt).trim();
    if (raw === "") {
      i = gt + 1;
      continue;
    }
    const closing = raw.startsWith("/");
    const selfClosing = raw.endsWith("/");
    const body = closing
      ? raw.slice(1).trim()
      : selfClosing
        ? raw.slice(0, -1).trim()
        : raw;
    const space = body.search(/\s/);
    const name = (space >= 0 ? body.slice(0, space) : body).toLowerCase();
    if (!name) {
      i = gt + 1;
      continue;
    }
    tags.push({
      name,
      local: localName(name),
      closing,
      selfClosing,
      attrs: space >= 0 ? parseAttrs(body.slice(space + 1)) : {},
      start: lt,
      end: gt,
    });
    i = gt + 1;
  }
  return { source, tags };
}

function textBetween(
  source: string,
  open: XmlTag,
  close: XmlTag | undefined,
): string {
  if (open.selfClosing) return "";
  const start = open.end + 1;
  const end = close ? close.start : source.length;
  return xmlUnescape(source.slice(start, Math.max(start, end)).trim());
}

/** Text of the first element with this local name, or null. */
export function xmlTextProperty(body: string, name: string): string | null {
  const { source, tags } = scanXmlTags(body);
  const target = name.toLowerCase();
  let depth = 0;
  let open: XmlTag | null = null;
  for (const tag of tags) {
    if (tag.local !== target) continue;
    if (tag.closing) {
      if (depth > 0) depth -= 1;
      if (open && depth === 0) return textBetween(source, open, tag);
      continue;
    }
    if (tag.selfClosing) {
      if (!open) return "";
      continue;
    }
    if (depth === 0) open = tag;
    depth += 1;
  }
  if (open) return textBetween(source, open, undefined);
  return null;
}

export function xmlEmptyProperty(body: string, name: string): boolean {
  const target = name.toLowerCase();
  return scanXmlTags(body).tags.some(
    (tag) => tag.local === target && tag.selfClosing,
  );
}

export function extractHrefs(body: string): string[] {
  const { source, tags } = scanXmlTags(body);
  const hrefs: string[] = [];
  for (const tag of tags) {
    if (tag.closing || tag.local !== "href") continue;
    if (tag.selfClosing) continue;
    const close = tags.find(
      (candidate) =>
        candidate.closing &&
        candidate.local === "href" &&
        candidate.start > tag.end,
    );
    hrefs.push(textBetween(source, tag, close));
  }
  return hrefs;
}

export function componentFilters(body: string): string[] {
  return scanXmlTags(body)
    .tags.filter((tag) => !tag.closing && tag.local === "comp-filter")
    .map((tag) => (tag.attrs["name"] ?? "").trim().toUpperCase())
    .filter(Boolean);
}

export function syncTokenFromBody(body: string): string | null {
  return xmlTextProperty(body, "sync-token");
}

export function syncLevelFromBody(body: string): string | null {
  return xmlTextProperty(body, "sync-level")?.toLowerCase() ?? null;
}

export function reportKind(body: string): {
  multiget: boolean;
  query: boolean;
  sync: boolean;
} {
  const locals = new Set(
    scanXmlTags(body)
      .tags.filter((tag) => !tag.closing)
      .map((tag) => tag.local),
  );
  return {
    multiget: locals.has("calendar-multiget"),
    query: locals.has("calendar-query"),
    sync: locals.has("sync-collection"),
  };
}

const UNSUPPORTED_FILTERS = new Set([
  "time-range",
  "prop-filter",
  "param-filter",
  "text-match",
  "is-not-defined",
]);

export function unsupportedFilterPrecondition(body: string): string | null {
  const found = scanXmlTags(body).tags.some(
    (tag) => !tag.closing && UNSUPPORTED_FILTERS.has(tag.local),
  );
  return found ? "supported-filter" : null;
}
