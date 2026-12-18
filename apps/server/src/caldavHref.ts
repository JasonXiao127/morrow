/**
 * CalDAV path helpers (Phase 3 split from caldav.ts).
 *
 * Pure conversion between client hrefs and the `/caldav/calendars/...` route
 * shape. No database or Fastify dependency, so the traversal rules are easy to
 * test in isolation.
 */

export function encodeHrefPath(href: string): string {
  return href
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Parse `/calendars/<collection>/<href>` from the `/caldav/*` wildcard.
 * `home` means the calendar-home collection itself.
 */
export function parseDavPath(
  normalized: string,
  options: { alreadyDecoded?: boolean } = {},
): { collectionKey: string; href: string | null } | "home" | null {
  if (normalized === "/calendars" || normalized === "/calendars/") {
    return "home";
  }
  if (!normalized.startsWith("/calendars/")) return null;
  const rest = normalized.slice("/calendars/".length);
  if (!rest) return "home";
  const slash = rest.indexOf("/");
  const collectionKey = slash < 0 ? rest : rest.slice(0, slash);
  if (!collectionKey) return null;
  if (slash < 0) return { collectionKey, href: null };
  const raw = rest.slice(slash + 1);
  if (raw === "") return { collectionKey, href: null };
  const href = normalizeHref(raw, options);
  return href ? { collectionKey, href } : null;
}

/**
 * Accept client-chosen relative resource paths (not just UUIDs). Reject
 * traversal, control characters, empty segments, whitespace-padded segments,
 * and over-long paths.
 *
 * `alreadyDecoded` is for paths that came through Fastify's wildcard router
 * (which decodes the URL path once). Raw hrefs from XML / MOVE Destination /
 * multiget bodies are still percent-encoded and are decoded exactly once here.
 */
export function normalizeHref(
  raw: string,
  options: { alreadyDecoded?: boolean } = {},
): string | null {
  let value = raw;
  if (!options.alreadyDecoded) {
    try {
      value = decodeURIComponent(value);
    } catch {
      return null;
    }
  }
  // Reject leading/trailing slashes instead of trimming them: an encoded
  // `%2Ffoo.ics` or `foo.ics%2F` must not alias `foo.ics` inside the
  // collection. Callers pass a bare resource path after the collection
  // separator; any extra slash is an empty segment/path ambiguity.
  if (!value || value.length > 512) return null;
  if (value.startsWith("/") || value.endsWith("/")) return null;
  const segments = value.split("/");
  for (const segment of segments) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment.trim() !== segment ||
      segment.length > 128 ||
      segment.includes("\\") ||
      /[\u0000-\u001f\u007f]/.test(segment)
    ) {
      return null;
    }
  }
  return segments.join("/");
}

/** Normalize an absolute URL or href to a bare path (no query/fragment). */
export function hrefPath(raw: string): string {
  let value = raw.trim();
  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).pathname;
    } catch {
      return "";
    }
  }
  const cut = value.search(/[?#]/);
  return cut >= 0 ? value.slice(0, cut) : value;
}
