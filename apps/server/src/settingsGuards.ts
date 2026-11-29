/**
 * PATCH /api/settings guards.
 *
 * The route is a generic key/value writer, so it accepted anything the operator
 * could type: it could flip `ai.enabled`, point `ai.model` at a model no
 * provider serves, overwrite internal sync bookkeeping (`workspace.epoch`,
 * `caldav.syncEpoch`), or save an ntfy URL the send path would reject.
 * Assistant and MCP configuration has dedicated, step-up-protected routes with
 * their own validation; this module keeps the generic writer to the preference
 * keys the UI actually edits.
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
        code: z.ZodIssueCode.custom,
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

const ntfySchema = z.object({
  enabled: z.boolean(),
  url: z.string().max(2000),
  topic: z.string().max(200),
  priority: z.number().int().min(1).max(5).optional(),
});

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "invalid value";
  const path = issue.path.join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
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
    case "ntfy": {
      const parsed = ntfySchema.safeParse(value);
      if (!parsed.success) {
        return `ntfy is invalid (${firstIssue(parsed.error)}).`;
      }
      const { enabled, url } = parsed.data;
      // A disabled channel may be saved with no URL yet.
      if (!enabled && url.trim() === "") return null;
      if (url.trim() === "") return "ntfy.url is required when ntfy is enabled.";
      try {
        guardUrl(url, {
          allowHttp: env["NTFY_ALLOW_HTTP"] === "1",
          allowPrivate: env["NTFY_ALLOW_PRIVATE"] === "1",
        });
      } catch (err) {
        if (err instanceof UrlGuardError) {
          return `ntfy.url is not allowed: ${err.message}`;
        }
        return "ntfy.url is invalid.";
      }
      return null;
    }
    default:
      return null;
  }
}
