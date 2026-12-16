/**
 * Hermes configuration readers (v1.1).
 *
 * Modes and approval policy are non-secret settings. Model/gateway
 * credentials live only in the environment or SECRETS_DIR so they can never
 * appear in /api/bootstrap, /api/settings, or a JSON backup.
 */
import type { BetterDb } from "@morrow/db";
import { readSecret } from "./config.js";

export type HermesMode = "off" | "direct_llm" | "hermes_gateway";
export type HermesApprovalPolicy =
  | "always_review"
  | "auto_apply_simple_adds";

export interface HermesSettings {
  mode: HermesMode;
  approvalPolicy: HermesApprovalPolicy;
  gatewayUrl: string | null;
  /**
   * Push-notify when Hermes creates a pending proposal (`hermesNotifyProposals`
   * setting). Effective-default ON: only an explicitly stored `false`
   * disables it, mirroring how an absent `hermesMode` row means `off`.
   */
  hermesNotifyProposals: boolean;
}

function readSetting(db: BetterDb, key: string): unknown {
  try {
    const row = db
      .prepare("SELECT value FROM settings WHERE key = ? AND deleted_at IS NULL")
      .get(key) as { value: string } | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.value) as unknown;
    } catch {
      return row.value;
    }
  } catch {
    return undefined;
  }
}

export function readHermesSettings(db: BetterDb): HermesSettings {
  const rawMode = readSetting(db, "hermesMode");
  const envMode = (process.env["HERMES_MODE"] ?? "").trim();
  const modeValue =
    rawMode === undefined || rawMode === null ? envMode : rawMode;
  const mode: HermesMode =
    modeValue === "direct_llm" || modeValue === "hermes_gateway"
      ? modeValue
      : "off";
  const policyValue = readSetting(db, "hermesApprovalPolicy");
  const approvalPolicy: HermesApprovalPolicy =
    policyValue === "auto_apply_simple_adds"
      ? "auto_apply_simple_adds"
      : "always_review";
  const configuredUrl = readSetting(db, "hermesGatewayUrl");
  const envUrl = process.env["HERMES_GATEWAY_URL"]?.trim();
  const gatewayUrl =
    (typeof configuredUrl === "string" && configuredUrl.trim()) ||
    (envUrl && envUrl !== "" ? envUrl : null);
  // Absent (or any non-`false` stored value) means on; the PATCH writer only
  // ever stores real booleans for this key (see settingsGuards.ts).
  const hermesNotifyProposals =
    readSetting(db, "hermesNotifyProposals") !== false;
  return { mode, approvalPolicy, gatewayUrl, hermesNotifyProposals };
}

export interface LlmConfig {
  apiKey: string | null;
  baseUrl: string;
  model: string;
}

export function readLlmConfig(): LlmConfig {
  const apiKey =
    readSecret("HERMES_LLM_API_KEY", "hermes_llm_api_key", {
      extraEnvKeys: ["OPENAI_API_KEY"],
    }) ?? null;
  const baseUrl =
    (process.env["HERMES_LLM_BASE_URL"] ?? "").trim() ||
    "https://api.openai.com/v1";
  const model =
    (process.env["HERMES_LLM_MODEL"] ?? "").trim() || "gpt-4o-mini";
  return { apiKey, baseUrl: baseUrl.replace(/\/+$/, ""), model };
}
