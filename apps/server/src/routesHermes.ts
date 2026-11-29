/**
 * In-app Hermes Pocket: `POST /api/hermes/ask` (v1.1).
 *
 * Stateless by design. A request carries at most three ephemeral turns from
 * client memory; nothing is written to a conversation table. The endpoint
 * either talks to an OpenAI-compatible model (`direct_llm`) or forwards to an
 * owner-configured gateway (`hermes_gateway`), then normalizes any proposed
 * operations through the same proposal engine the MCP tools use.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb } from "@morrow/db";
import {
  getProposalWithPreview,
  normalizeItemOperations,
  proposeOperations,
  SnapshotService,
  TaskStore,
} from "@morrow/agent";
import { authenticateRequest, isOwner } from "./auth.js";
import {
  badRequest,
  forbidden,
  sendProblem,
  unauthorized,
} from "./errors.js";
import { loadConfig } from "./config.js";
import { readLlmConfig, readHermesSettings } from "./hermes.js";
import { mcpGloballyEnabled, mcpTenancyMode } from "./mcp.js";
import { guardResolvedUrl, guardUrl, UrlGuardError } from "./urlGuard.js";
import { publishLatestActivity } from "./sse.js";

const turnSchema = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string().min(1).max(4000),
});

const askSchema = z
  .object({
    prompt: z.string().trim().min(1).max(4000),
    context: z
      .object({
        activeView: z.string().min(1).max(32),
        activeListId: z.string().min(1).max(64).nullable().optional(),
        selectedItemId: z.string().min(1).max(64).nullable().optional(),
      })
      .passthrough()
      .optional(),
    turns: z.array(turnSchema).max(3).optional(),
  })
  .strict();

const llmResultSchema = z
  .object({
    reply: z.string().trim().min(1).max(8000),
    proposalSummary: z.string().trim().max(500).optional(),
    operations: z.array(z.unknown()).max(20).optional(),
  })
  .passthrough();

interface HermesReply {
  reply: string;
  proposal: unknown | null;
}

function requireHermesUser(
  req: FastifyRequest,
  reply: FastifyReply,
): ReturnType<typeof authenticateRequest> {
  const auth = authenticateRequest(req);
  if (!auth) {
    unauthorized(req, reply);
    return null;
  }
  if (!isOwner(auth.user) && mcpTenancyMode() !== "per_user") {
    forbidden(
      req,
      reply,
      "owner_only",
      "Only the workspace owner can use Hermes.",
    );
    return null;
  }
  return auth;
}

function userStore(userId: string): TaskStore {
  return new TaskStore(getDb(), userId);
}

function parseStructured(text: string): unknown {
  const trimmed = text.trim();
  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  try {
    return JSON.parse(withoutFence) as unknown;
  } catch {
    const start = withoutFence.indexOf("{");
    const end = withoutFence.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(withoutFence.slice(start, end + 1)) as unknown;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function buildSystemPrompt(
  snapshot: ReturnType<SnapshotService["getWorkspace"]>,
  context: z.infer<typeof askSchema>["context"],
): string {
  return [
    "You are Hermes, the optional assistant inside Morrow, a reminders app.",
    "Answer briefly and concretely. Never claim you changed anything: you can only propose changes for the user to approve.",
    "Return ONLY one JSON object with this shape:",
    '{"reply":"short answer","proposalSummary":"one line","operations":[{"kind":"create_item|update_item|complete_item|delete_item|create_list", ...}]}',
    "Use local dueDate (YYYY-MM-DD) and remindTime (HH:mm), never UTC timestamps. repeat is none|daily|weekly|monthly or an RRULE.",
    "Only include operations when the user asked for a change. Omit the field otherwise.",
    "Workspace snapshot:",
    JSON.stringify(snapshot),
    `Active view: ${context?.activeView ?? "today"}`,
    context?.activeListId ? `Active list id: ${context.activeListId}` : "",
    context?.selectedItemId
      ? `Selected item id: ${context.selectedItemId}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

async function callDirectLlm(
  store: TaskStore,
  input: z.infer<typeof askSchema>,
): Promise<HermesReply> {
  const config = readLlmConfig();
  if (!config.apiKey) {
    throw Object.assign(
      new Error(
        "Hermes direct_llm needs HERMES_LLM_API_KEY (or OPENAI_API_KEY) in the server environment or SECRETS_DIR/hermes_llm_api_key.",
      ),
      { status: 503, code: "hermes_config_missing" },
    );
  }
  const snapshot = new SnapshotService(store).getWorkspace();
  const messages = [
    { role: "system", content: buildSystemPrompt(snapshot, input.context) },
    ...(input.turns ?? []).map((turn) => ({
      role: turn.role,
      content: turn.text,
    })),
    { role: "user", content: input.prompt },
  ];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        messages,
        temperature: 0.2,
        response_format: { type: "json_object" },
      }),
      signal: controller.signal,
      redirect: "error",
    });
  } catch {
    throw Object.assign(
      new Error("The configured model endpoint could not be reached."),
      { status: 502, code: "hermes_upstream_error" },
    );
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    throw Object.assign(
      new Error(`The model endpoint returned HTTP ${response.status}.`),
      { status: 502, code: "hermes_upstream_error" },
    );
  }
  let text = "";
  try {
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    text = String(payload.choices?.[0]?.message?.content ?? "");
  } catch {
    throw Object.assign(
      new Error("The model endpoint returned an unreadable response."),
      { status: 502, code: "hermes_upstream_error" },
    );
  }
  const parsed = llmResultSchema.safeParse(parseStructured(text));
  if (!parsed.success) {
    throw Object.assign(
      new Error("The model response was not the required JSON shape."),
      { status: 502, code: "hermes_bad_response" },
    );
  }
  return {
    reply: parsed.data.reply,
    proposal: await proposalFromResult(store, parsed.data),
  };
}

async function proposalFromResult(
  store: TaskStore,
  result: z.infer<typeof llmResultSchema>,
): Promise<unknown | null> {
  if (!result.operations || result.operations.length === 0) return null;
  const normalized = normalizeItemOperations(store, result.operations);
  if (normalized.length === 0) return null;
  const appUrl = loadConfig().appUrl;
  const proposed = proposeOperations(
    { store, appUrl },
    {
      summary: result.proposalSummary?.trim() || "Hermes suggestion",
      rawOperations: result.operations,
    },
  );
  return proposed;
}

async function adoptGatewayProposal(
  store: TaskStore,
  reply: string,
  value: unknown,
): Promise<unknown | null> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const proposalRecord = value as Record<string, unknown>;
  const id = proposalRecord["id"] ?? proposalRecord["proposalId"];
  if (typeof id === "string") {
    const existing = getProposalWithPreview(store, id);
    if (existing) return existing;
  }
  if (Array.isArray(proposalRecord["operations"])) {
    return proposalFromResult(store, {
      reply,
      proposalSummary:
        typeof proposalRecord["summary"] === "string"
          ? proposalRecord["summary"]
          : undefined,
      operations: proposalRecord["operations"] as unknown[],
    });
  }
  return proposalRecord;
}

function gatewayGuardOptions(): {
  allowHttp: boolean;
  allowPrivate: boolean;
} {
  return {
    allowHttp:
      process.env["HERMES_GATEWAY_ALLOW_HTTP"] === "1" ||
      process.env["HERMES_ALLOW_HTTP"] === "1",
    allowPrivate:
      process.env["HERMES_GATEWAY_ALLOW_PRIVATE"] === "1" ||
      process.env["HERMES_ALLOW_PRIVATE"] === "1" ||
      process.env["HERMES_GATEWAY_ALLOW_LOOPBACK"] === "1",
  };
}

async function callGateway(
  store: TaskStore,
  input: z.infer<typeof askSchema>,
  gatewayUrl: string,
): Promise<HermesReply> {
  let url: URL;
  try {
    const options = gatewayGuardOptions();
    url = guardUrl(gatewayUrl, options);
    // A public-looking hostname can still resolve to loopback, a private
    // range, or a cloud metadata endpoint. Re-check every DNS answer at send
    // time, with redirects disabled, so a rebinding name cannot reach the
    // host's internal network.
    await guardResolvedUrl(url, options);
  } catch (error) {
    if (error instanceof UrlGuardError) {
      throw Object.assign(
        new Error(`The Hermes gateway URL is not allowed: ${error.message}`),
        { status: 400, code: "hermes_gateway_blocked" },
      );
    }
    throw error;
  }
  const snapshot = new SnapshotService(store).getWorkspace();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: input.prompt,
        turns: input.turns ?? [],
        context: input.context ?? { activeView: "today" },
        workspaceSnapshot: snapshot,
      }),
      signal: controller.signal,
      redirect: "error",
    });
  } catch {
    throw Object.assign(
      new Error("The Hermes gateway could not be reached."),
      { status: 502, code: "hermes_upstream_error" },
    );
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    throw Object.assign(
      new Error(`The Hermes gateway returned HTTP ${response.status}.`),
      { status: 502, code: "hermes_upstream_error" },
    );
  }
  let payload: unknown;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    throw Object.assign(
      new Error("The Hermes gateway returned an unreadable response."),
      { status: 502, code: "hermes_upstream_error" },
    );
  }
  const parsed = llmResultSchema.safeParse(payload);
  const record =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  if (parsed.success) {
    // `.passthrough()` means a gateway's `{ reply, proposal }` also passes the
    // simple result schema; adopt that proposal before falling through.
    if (record?.["proposal"] !== undefined) {
      return {
        reply: parsed.data.reply,
        proposal: await adoptGatewayProposal(
          store,
          parsed.data.reply,
          record["proposal"],
        ),
      };
    }
    return {
      reply: parsed.data.reply,
      proposal: await proposalFromResult(store, parsed.data),
    };
  }
  const reply = typeof record?.["reply"] === "string" ? record["reply"] : null;
  if (!reply) {
    throw Object.assign(
      new Error("The Hermes gateway response was not the required shape."),
      { status: 502, code: "hermes_bad_response" },
    );
  }
  // A gateway may return an already-created local proposal by id.
  if (record?.["proposal"] !== undefined) {
    return {
      reply,
      proposal: await adoptGatewayProposal(store, reply, record["proposal"]),
    };
  }
  if (Array.isArray(record?.["operations"])) {
    const proposed = await proposalFromResult(store, {
      reply,
      proposalSummary:
        typeof record?.["proposalSummary"] === "string"
          ? record["proposalSummary"]
          : undefined,
      operations: record["operations"] as unknown[],
    });
    return { reply, proposal: proposed };
  }
  return { reply, proposal: null };
}

export async function registerHermesRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/hermes/settings", async (req, reply) => {
    const auth = requireHermesUser(req, reply);
    if (!auth) return;
    const settings = readHermesSettings(getDb());
    return reply.send({
      ...settings,
      llmConfigured: Boolean(readLlmConfig().apiKey),
      model: readLlmConfig().model,
      available: settings.mode !== "off",
    });
  });

  app.post("/api/hermes/ask", async (req, reply) => {
    const auth = requireHermesUser(req, reply);
    if (!auth) return;
    const parsed = askSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return badRequest(
        req,
        reply,
        "Check the Hermes request: prompt, at most 3 turns, and a small context object.",
        "invalid_request",
      );
    }
    const settings = readHermesSettings(getDb());
    if (settings.mode === "off") {
      return sendProblem(req, reply, 409, "Conflict", {
        detail: "Hermes is off. Turn it on in Settings → Hermes & MCP.",
        code: "hermes_off",
      });
    }
    if (settings.mode === "hermes_gateway") {
      if (!mcpGloballyEnabled(getDb())) {
        return sendProblem(req, reply, 409, "Conflict", {
          detail:
            "MCP_ENABLED=false disables the gateway path. Enable MCP or switch Hermes to direct_llm.",
          code: "mcp_disabled",
        });
      }
      if (!settings.gatewayUrl) {
        return sendProblem(req, reply, 503, "Service Unavailable", {
          detail:
            "hermes_gateway needs a gateway URL in Settings → Hermes & MCP (or HERMES_GATEWAY_URL).",
          code: "hermes_config_missing",
        });
      }
    }

    const store = userStore(auth.user.id);
    try {
      const answer =
        settings.mode === "direct_llm"
          ? await callDirectLlm(store, parsed.data)
          : await callGateway(
              store,
              parsed.data,
              settings.gatewayUrl as string,
            );
      if (answer.proposal) {
        const proposal = answer.proposal as { proposalId?: string; status?: string };
        if (proposal.proposalId) {
          publishLatestActivity("proposal", proposal.proposalId);
        }
      }
      return reply.send({
        reply: answer.reply,
        proposal: answer.proposal,
        mode: settings.mode,
        // Ephemeral by contract: the client may keep at most 3 turns locally.
        persisted: false,
      });
    } catch (error) {
      const status =
        typeof (error as { status?: unknown }).status === "number"
          ? (error as { status: number }).status
          : 502;
      const code =
        typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : "hermes_upstream_error";
      return sendProblem(
        req,
        reply,
        status,
        status === 503
          ? "Service Unavailable"
          : status === 400
            ? "Bad Request"
            : "Bad Gateway",
        {
          detail:
            error instanceof Error ? error.message.slice(0, 500) : "Hermes failed.",
          code,
        },
      );
    }
  });
}
