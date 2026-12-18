/**
 * Host classification and URL guards for server-side outbound requests.
 *
 * One implementation shared by provider base URLs and other owner-configured
 * outbound endpoints. These transmit a secret (`Authorization` headers) to a
 * host the operator chooses, so a DNS name pointing at loopback, a cloud
 * metadata endpoint, or a Docker service name must be refused before the
 * request is made.
 *
 * Two layers:
 * - `guardUrl` is synchronous and inspects only the literal URL (creation-time
 *   validation, and the cheap re-check before every send).
 * - `resolveGuardedUrl` resolves every A/AAAA answer and reclassifies it. Call
 *   it immediately before the network request, with redirects disabled, so a
 *   rebinding host cannot bounce the request to an internal address.
 */
import dns from "node:dns/promises";
import net from "node:net";

export type HostClass =
  | "public"
  | "private"
  | "loopback"
  | "link_local"
  | "metadata"
  | "reserved";

export interface UrlGuardOptions {
  /** Permit private, loopback and link-local targets (trusted LAN). */
  allowPrivate?: boolean;
  /** Permit `http:` in addition to `https:`. */
  allowHttp?: boolean;
  /** Injected for tests: resolve a host to its addresses. */
  resolveHost?: (host: string) => Promise<string[]>;
  /** Creation-time validation for a host that may resolve later. */
  skipDns?: boolean;
  /** Require the default HTTPS port (or an explicit 443). */
  allowPort443Only?: boolean;
  /** Abort a pending DNS resolution (upstream timeout / client disconnect). */
  signal?: AbortSignal;
}

export class UrlGuardError extends Error {
  constructor(
    readonly code:
      | "invalid_url"
      | "invalid_protocol"
      | "url_credentials"
      | "blocked_metadata_url"
      | "blocked_url"
      | "private_address"
      | "dns_failed",
    message: string,
  ) {
    super(message);
    this.name = "UrlGuardError";
  }
}

function ipv4Class(ip: string): HostClass {
  const parts = ip.split(".").map((part) => Number.parseInt(part, 10));
  const [a = 0, b = 0] = parts;
  if (
    ip === "169.254.169.254" ||
    ip === "169.254.170.2" || // ECS task metadata
    ip === "100.100.100.200" ||
    ip === "192.0.0.192" // Oracle Cloud legacy metadata
  ) {
    return "metadata";
  }
  if (a === 127) return "loopback";
  if (a === 0 || a === 10) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 169 && b === 254) return "link_local";
  if (a === 100 && b >= 64 && b <= 127) return "private"; // CGNAT
  // Documentation, benchmarking, and reserved blocks are not valid fetch
  // targets even though they are globally routable in principle. 192.0.0.0/24
  // (except the metadata address above) and AS112/site-local ranges are IANA
  // special-purpose; never classify them as public.
  if (a === 192 && b === 0 && parts[2] === 0) return "reserved";
  if (a === 192 && b === 88 && parts[2] === 99) return "reserved";
  if (a === 192 && b === 175 && parts[2] === 48) return "reserved";
  if (a === 192 && b === 0 && parts[2] === 2) return "reserved";
  if (a === 198 && (b === 18 || b === 19)) return "reserved";
  if (a === 198 && b === 51 && parts[2] === 100) return "reserved";
  if (a === 203 && b === 0 && parts[2] === 113) return "reserved";
  if (a >= 224) return "reserved";
  return "public";
}

function embeddedIpv4FromIpv6(ip: string): string | null {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (dotted) return dotted[1]!;
  // URL parsers normalize `[::ffff:127.0.0.1]` to `[::ffff:7f00:1]`.
  const mapped =
    /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip) ??
    /^::ffff:0:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip) ??
    /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (!mapped) return null;
  const hi = Number.parseInt(mapped[1]!, 16);
  const lo = Number.parseInt(mapped[2]!, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * IANA special-purpose, documentation, transition, and tunnelling IPv6
 * prefixes that must never be treated as public fetch targets. Using
 * `BlockList` keeps the prefix math correct for compressed/expanded forms.
 */
const RESERVED_IPV6_SUBNETS: ReadonlyArray<readonly [string, number]> = [
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard-only
  ["2001::", 32], // Teredo
  ["2001:1::1", 128], // PCP anycast
  ["2001:1::2", 128], // TURN anycast
  ["2001:1::3", 128], // DNS-SD anycast
  ["2001:2::", 48], // benchmarking
  ["2001:3::", 32], // AMT
  ["2001:4:112::", 48], // AS112-v6
  ["2001:10::", 28], // ORCHID
  ["2001:20::", 28], // ORCHIDv2
  ["2001:30::", 28], // DETs prefix
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["2620:4f:8000::", 48], // Direct Delegation AS112 Service
  ["3fff::", 20], // documentation
  ["5f00::", 16], // SRv6 SIDs
];
const RESERVED_IPV6 = new net.BlockList();
for (const [address, prefix] of RESERVED_IPV6_SUBNETS) {
  RESERVED_IPV6.addSubnet(address, prefix, "ipv6");
}

function ipv6Class(raw: string): HostClass {
  const ip = raw.split("%")[0]!.toLowerCase();
  if (ip === "::1") return "loopback";
  if (ip === "::") return "private";
  if (ip === "fd00:ec2::254") return "metadata";
  const embedded = embeddedIpv4FromIpv6(ip);
  if (embedded) return ipv4Class(embedded);
  if (RESERVED_IPV6.check(ip, "ipv6")) return "reserved";
  if (ip.startsWith("fc") || ip.startsWith("fd")) return "private";
  if (/^fe[c-f]/.test(ip)) return "reserved"; // deprecated site-local fec0::/10
  if (/^fe[89ab]/.test(ip)) return "link_local";
  if (ip.startsWith("ff")) return "reserved";
  return "public";
}

export function classifyHost(hostname: string): HostClass {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (net.isIPv4(host)) return ipv4Class(host);
  if (net.isIPv6(host)) return ipv6Class(host);
  if (host === "metadata.google.internal" || host === "metadata") {
    return "metadata";
  }
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  if (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".lan")
  ) {
    return "private";
  }
  // Docker Compose service names (`app`, `db`, a local model) are single
  // labels. Treat them as private so the safety flag is required, while a
  // public FQDN still has a dot.
  if (!host.includes(".") && !host.includes(":")) return "private";
  return "public";
}

export function isPrivateClass(cls: HostClass): boolean {
  return cls === "private" || cls === "loopback" || cls === "link_local";
}

/** Metadata and reserved targets stay blocked even when private is allowed. */
function assertClassAllowed(cls: HostClass, options: UrlGuardOptions): void {
  if (cls === "metadata") {
    throw new UrlGuardError(
      "blocked_metadata_url",
      "Cloud metadata endpoints are never allowed.",
    );
  }
  if (cls === "reserved") {
    throw new UrlGuardError(
      "blocked_url",
      "Reserved/multicast addresses are not allowed.",
    );
  }
  if (!options.allowPrivate && isPrivateClass(cls)) {
    throw new UrlGuardError(
      "private_address",
      "Private, loopback and link-local addresses are blocked.",
    );
  }
}

/**
 * Synchronous gate on the literal URL. Rejects credentials in the URL, a
 * disallowed scheme, and a literal private/metadata host.
 */
export function guardUrl(raw: string | URL, options: UrlGuardOptions = {}): URL {
  let url: URL;
  try {
    url = typeof raw === "string" ? new URL(raw.trim()) : raw;
  } catch {
    throw new UrlGuardError("invalid_url", "URL must be absolute.");
  }
  if (url.username || url.password) {
    throw new UrlGuardError(
      "url_credentials",
      "URL must not contain credentials.",
    );
  }
  if (url.protocol !== "https:") {
    if (url.protocol !== "http:") {
      throw new UrlGuardError("invalid_protocol", "URL must use http(s).");
    }
    if (!options.allowHttp) {
      throw new UrlGuardError(
        "invalid_protocol",
        "URL must use https:// (http:// requires an explicit opt-in).",
      );
    }
  }
  if (
    options.allowPort443Only &&
    url.port !== "" &&
    url.port !== "443"
  ) {
    throw new UrlGuardError("blocked_url", "URL must use port 443.");
  }
  assertClassAllowed(classifyHost(url.hostname), options);
  return url;
}

function abortErrorForSignal(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (
    reason !== null &&
    typeof reason === "object" &&
    typeof (reason as { name?: unknown }).name === "string"
  ) {
    return reason as Error;
  }
  const error = new Error("The URL guard resolution was aborted.");
  error.name = "AbortError";
  return error;
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortErrorForSignal(signal));
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortErrorForSignal(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    onAbort = undefined;
  });
}

/**
 * Resolve every answer for the URL's host and reject the URL if any address is
 * disallowed. Returns the parsed URL plus the first validated address, which
 * callers pin their socket lookup to so the name cannot be rebound between
 * validation and connect.
 */
export async function resolveGuardedUrl(
  raw: string | URL,
  options: UrlGuardOptions = {},
): Promise<{ url: URL; address: string; family: 4 | 6 }> {
  const url = guardUrl(raw, options);
  if (options.signal?.aborted) throw abortErrorForSignal(options.signal);
  if (options.skipDns) {
    const literal = url.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(literal)) {
      return { url, address: literal, family: net.isIP(literal) as 4 | 6 };
    }
    throw new UrlGuardError(
      "dns_failed",
      `Host ${literal} requires DNS resolution.`,
    );
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  if (net.isIP(hostname)) {
    addresses = [hostname];
  } else {
    const resolver =
      options.resolveHost ??
      (async (host: string) =>
        (await dns.lookup(host, { all: true, verbatim: true })).map(
          (entry) => entry.address,
        ));
    try {
      addresses = await raceWithSignal(resolver(hostname), options.signal);
    } catch (error) {
      if (options.signal?.aborted) throw abortErrorForSignal(options.signal);
      if (error instanceof UrlGuardError) throw error;
      throw new UrlGuardError(
        "dns_failed",
        `Host ${hostname} could not be resolved.`,
      );
    }
  }
  if (addresses.length === 0) {
    throw new UrlGuardError(
      "dns_failed",
      `Host ${hostname} did not resolve to an address.`,
    );
  }
  for (const address of addresses) {
    assertClassAllowed(classifyHost(address), options);
  }
  const address = addresses[0]!;
  return { url, address, family: (net.isIP(address) || 4) as 4 | 6 };
}

export type PinnedLookup = (
  hostname: string,
  options: { all?: boolean; family?: number | "IPv4" | "IPv6" },
  callback: (
    error: NodeJS.ErrnoException | null,
    address: string | Array<{ address: string; family: number }>,
    family?: number,
  ) => void,
) => void;

/**
 * A `net`/`tls` lookup that always returns the already-validated address. The
 * hostname is ignored on purpose: a second DNS answer must never decide where
 * the socket goes.
 */
export function pinnedLookupFor(address: string): PinnedLookup {
  const family = net.isIP(address) || 4;
  return (_hostname, options, callback) => {
    if (options?.all) {
      callback(null, [{ address, family }]);
      return;
    }
    callback(null, address, family);
  };
}
