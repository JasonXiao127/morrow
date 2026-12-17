/**
 * PATCH /api/settings guards.
 *
 * The route is a generic key/value writer, so it accepted anything the operator
 * could type: it could flip `ai.enabled`, point `ai.model` at a model no
 * provider serves, or overwrite internal sync bookkeeping (`workspace.epoch`,
 * `caldav.syncEpoch`). Assistant and MCP configuration has dedicated,
 * step-up-protected routes with their own validation; this module keeps the
 * generic writer to the preference keys the UI actually edits.
 */
import { z } from "zod";
import { timezoneSchema } from "@morrow/shared";
import { UrlGuardError, guardUrl } from "./urlGuard.js";

const MCP_KEYS = ["/api/mcp", "/api/mcp"];

export interface ProtectedSetting {
  endpoint: string | null;
  reason: string;
}

const DIGEST_INTERNAL = new Set(["digest.lastMorning", "digest.lastWeekly"]);

/**
 * Keys that must not be written through the generic settings route. `null`
 * means "internal state, not configurable at all".
 */
export function protectedSettingKey(key: string): ProtectedSetting | null {
  if (key === "internal" || key.startsWith("internal.")) {
    return {
      endpoint: null,
      reason: "Internal state is not configurable through settings.",
    };
  }
  if (DIGEST_INTERNAL.has(key) || key.startsWith("digest.last")) {
    return {
      endpoint: null,
      reason: "Digest delivery bookkeeping is maintained by the scheduler.",
    };
  }
  if (key === "login_reset_required" || key === "push_resubscribe_required") {
    return {
      endpoint: null,
      reason: "Reset advisories are derived state.",
    };
  }
  if (key === "ai" || key.startsWith("ai.")) {
    return {
      endpoint: null,
      reason:
        "In-app assistant settings were removed; use Settings → Hermes / MCP.",
    };
  }
  if (key === "hermesGatewayToken" || key === "hermesLlmApiKey") {
    return {
      endpoint: null,
      reason: "Hermes credentials are read from the server environment or SECRETS_DIR, never settings.",
    };
  }
  if (key === "mcp" || key.startsWith("mcp.")) {
    return {
      endpoint: MCP_KEYS[0]!,
      reason: "MCP configuration has dedicated admin routes.",
    };
  }
  if (key === "workspace" || key.startsWith("workspace.")) {
    return {
      endpoint: null,
      reason: "Workspace state is internal.",
    };
  }
  if (key === "caldav" || key.startsWith("caldav.")) {
    return {
      endpoint: null,
      reason: "CalDAV sync state is internal.",
    };
  }
  return null;
}

const wallTime = z
  .string()
  .regex(/^\d{2}:\d{2}(:\d{2})?$/, "expected HH:mm or HH:mm:ss")
  .refine((value) => {
    const [hour, minute, second = "0"] = value.split(":");
    return (
      Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 59
    );
  }, "expected a valid wall time");

function normalizeWallTime(value: string): string {
  return value.length === 5 ? `${value}:00` : value;
}

const quietHoursSchema = z
  .object({
    enabled: z.boolean(),
    start: wallTime,
    end: wallTime,
  })
  .superRefine((value, ctx) => {
    if (
      value.enabled &&
      normalizeWallTime(value.start) === normalizeWallTime(value.end)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["end"],
        message: "start and end must differ when quiet hours are enabled",
      });
    }
  });

const digestSchema = z.object({
  morning: z.object({ enabled: z.boolean(), time: wallTime }),
  weekly: z.object({
    enabled: z.boolean(),
    day: z.number().int().min(0).max(6),
    time: wallTime,
  }),
});

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "invalid value";
  const path = issue.path.join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
}

function isSettingsRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Fill the defaults the digest reader (`readDigestSettings` in digests.ts)
 * applies to a stored `digest` value, for callers that must produce a
 * schema-valid value from a partial/legacy stored shape without a DB handle
 * (backup export from the owner's own DB). Mirrors that reader: a missing
 * sub-object defaults whole, only literal `true` enables a brief, an
 * invalid/missing time falls back to "08:00", and the weekly day defaults
 * to Monday (1) when missing or out of range. A non-object value is returned
 * unchanged: strict validators reject it, and lenient export callers drop
 * the key rather than inventing a preference.
 */
export function normalizeDigestSetting(value: unknown): unknown {
  if (!isSettingsRecord(value)) return value;
  const sub = (entry: unknown): Record<string, unknown> =>
    isSettingsRecord(entry) ? entry : {};
  const time = (entry: unknown): string =>
    typeof entry === "string" && wallTime.safeParse(entry).success
      ? entry.slice(0, 5)
      : "08:00";
  const morning = sub(value["morning"]);
  const weekly = sub(value["weekly"]);
  const dayRaw = Number(weekly["day"] ?? 1);
  return {
    morning: {
      enabled: morning["enabled"] === true,
      time: time(morning["time"]),
    },
    weekly: {
      enabled: weekly["enabled"] === true,
      day:
        Number.isSafeInteger(dayRaw) && dayRaw >= 0 && dayRaw <= 6
          ? dayRaw
          : 1,
      time: time(weekly["time"]),
    },
  };
}

/**
 * Default-filling normalization for one stored preference value, used on
 * lenient (own-DB export) paths only. Keys without a partial/legacy shape
 * pass through unchanged; strict import validation never normalizes.
 */
export function normalizeSettingValue(key: string, value: unknown): unknown {
  return key === "digest" ? normalizeDigestSetting(value) : value;
}

/**
 * Validate one preference value. Returns an error detail, or null when the
 * value is acceptable (or when the key is a free-form preference).
 */
export function validateSettingValue(
  key: string,
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  switch (key) {
    case "timezone": {
      const parsed = timezoneSchema.safeParse(value);
      return parsed.success ? null : "timezone must be an IANA zone name.";
    }
    case "hermesMode": {
      return value === "off" ||
        value === "direct_llm" ||
        value === "hermes_gateway"
        ? null
        : "hermesMode must be off|direct_llm|hermes_gateway.";
    }
    case "hermesNotifyProposals": {
      return typeof value === "boolean"
        ? null
        : "hermesNotifyProposals must be a boolean.";
    }
    case "hermesApprovalPolicy": {
      return value === "always_review" || value === "auto_apply_simple_adds"
        ? null
        : "hermesApprovalPolicy must be always_review|auto_apply_simple_adds.";
    }
    case "hermesGatewayUrl": {
      if (typeof value !== "string") return "hermesGatewayUrl must be a string.";
      const trimmed = value.trim();
      // An empty value deliberately clears a previously configured gateway.
      if (trimmed === "") return null;
      if (trimmed.length > 2000) return "hermesGatewayUrl is too long.";
      try {
        guardUrl(trimmed, {
          allowHttp:
            env["HERMES_GATEWAY_ALLOW_HTTP"] === "1" ||
            env["HERMES_ALLOW_HTTP"] === "1",
          allowPrivate:
            env["HERMES_GATEWAY_ALLOW_PRIVATE"] === "1" ||
            env["HERMES_ALLOW_PRIVATE"] === "1" ||
            env["HERMES_GATEWAY_ALLOW_LOOPBACK"] === "1",
        });
      } catch (err) {
        if (err instanceof UrlGuardError) {
          return `hermesGatewayUrl is not allowed: ${err.message}`;
        }
        return "hermesGatewayUrl is invalid.";
      }
      return null;
    }
    case "weekStartsOn": {
      return value === 0 || value === 1
        ? null
        : "weekStartsOn must be 0 (Sunday) or 1 (Monday).";
    }
    case "defaultRemindTime": {
      const parsed = wallTime.safeParse(value);
      return parsed.success
        ? null
        : "defaultRemindTime must be a valid HH:mm wall time.";
    }
    case "quietHours": {
      const parsed = quietHoursSchema.safeParse(value);
      return parsed.success
        ? null
        : `quietHours is invalid (${firstIssue(parsed.error)}).`;
    }
    case "digest": {
      const parsed = digestSchema.safeParse(value);
      return parsed.success
        ? null
        : `digest is invalid (${firstIssue(parsed.error)}).`;
    }
    default:
      return null;
  }
}
