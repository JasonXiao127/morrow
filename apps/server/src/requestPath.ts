/**
 * Canonical request-path classification shared by the maintenance gate, the
 * CSRF/no-store hooks, and the SPA not-found fallback.
 *
 * Decoding is scoped per segment (single decodeURIComponent per segment), NOT
 * on the whole path: the router matches segment-by-segment after decoding, so
 * `/%61pi/tasks` reaches the /api/tasks handler while `/api%2ftasks` is one
 * segment ("api/tasks") that matches nothing and stays 404. Decoding the whole
 * path would wrongly promote `%2f` to a separator. CalDAV hrefs and every
 * non-/api route are never decoded or normalised by this helper.
 */

/**
 * Strip the query/fragment before any decoding, so an encoded `?`/`#`
 * (%3F/%23) stays inside its path segment and a malformed "%zz" in the query
 * can never reach decodeURIComponent.
 */
export function stripQueryAndFragment(rawUrl: string): string {
  let end = rawUrl.length;
  const queryIndex = rawUrl.indexOf("?");
  if (queryIndex !== -1 && queryIndex < end) end = queryIndex;
  const fragmentIndex = rawUrl.indexOf("#");
  if (fragmentIndex !== -1 && fragmentIndex < end) end = fragmentIndex;
  return rawUrl.slice(0, end);
}

/** Decode one path segment exactly once; malformed escapes fall back raw. */
export function decodePathSegmentOnce(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Canonical decoded path segments (path only, query/fragment stripped). */
export function decodedPathSegments(rawUrl: string): string[] {
  return stripQueryAndFragment(rawUrl)
    .split("/")
    .map(decodePathSegmentOnce);
}

export function hasDecodedSegments(
  rawUrl: string,
  expected: string[],
): boolean {
  const segments = decodedPathSegments(rawUrl);
  return (
    segments.length === expected.length &&
    expected.every((segment, index) => segments[index] === segment)
  );
}

/** True for `/api`, `/api/...`, and encoded equivalents such as `/%61pi/...`. */
export function isApiPath(rawUrl: string): boolean {
  const segments = decodedPathSegments(rawUrl);
  return segments[0] === "" && segments[1] === "api";
}

/**
 * True for missing static asset paths (`/assets/...`), including a percent-
 * encoded `assets` segment. `/assets` without a trailing slash keeps its
 * historical client-route fallback.
 */
export function isAssetsPath(rawUrl: string): boolean {
  const segments = decodedPathSegments(rawUrl);
  return segments[0] === "" && segments[1] === "assets" && segments.length >= 3;
}

/**
 * True for CalDAV paths, including percent-encoded equivalents. Keeps the
 * historical prefix exclusion (`/caldav`, `/caldav/...`, `/caldavfoo`).
 */
export function isCalDavPath(rawUrl: string): boolean {
  const segments = decodedPathSegments(rawUrl);
  return (
    segments[0] === "" &&
    typeof segments[1] === "string" &&
    segments[1].startsWith("caldav")
  );
}

/** True for liveness/readiness probe paths (including trailing slash). */
export function isHealthPath(rawUrl: string): boolean {
  const segments = decodedPathSegments(rawUrl);
  return (
    segments[0] === "" &&
    (segments[1] === "healthz" || segments[1] === "readyz")
  );
}

/** Canonical decoded pathname used for client-route setup/login redirects. */
export function decodedPathname(rawUrl: string): string {
  const joined = decodedPathSegments(rawUrl).join("/");
  const trimmed = joined.replace(/\/+$/, "");
  return trimmed || "/";
}
