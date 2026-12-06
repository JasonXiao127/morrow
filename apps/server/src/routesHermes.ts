/**
 * In-app Hermes Pocket: `POST /api/hermes/ask` and its SSE twin
 * `POST /api/hermes/ask/stream` (v1.1).
 *
 * Stateless by design. A request carries at most three ephemeral turns from
 * client memory; nothing is written to a conversation table. The endpoint
 * either talks to an OpenAI-compatible model (`direct_llm`) or forwards to an
 * owner-configured gateway (`hermes_gateway`), then normalizes any proposed
 * operations through the same proposal engine the MCP tools use.
 *
 * The stream route keeps the exact same JSON contract for pre-flight errors,
 * then reports progress frames while the upstream call is in flight. There is
 * no reconnection/replay: the POST body is the entire request and the client
 * aborts the fetch by closing the connection.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ServerResponse } from "node:http";
import { z } from "zod";
import { getDb } from "@morrow/db";
import { addWallDays, isWallDate } from "@morrow/shared";
import {
  getProposalWithPreview,
  normalizeItemOperations,
  proposeOperations,
  SnapshotService,
  TaskStore,
  type WorkspaceSnapshot,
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
        activeDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .nullable()
          .optional(),
        selectedItemId: z.string().min(1).max(64).nullable().optional(),
        selectedItemNotes: z.string().max(20_000).nullable().optional(),
        dailyNote: z.string().max(100_000).nullable().optional(),
        listHeaderNote: z.string().max(100_000).nullable().optional(),
      })
      .passthrough()
      .optional(),
    turns: z.array(turnSchema).max(3).optional(),
  })
  .strict();

export type HermesAskContext = z.infer<typeof askSchema>["context"];

const llmResultSchema = z
  .object({
    reply: z.string().trim().min(1).max(8000),
    proposalSummary: z.string().trim().max(500).optional(),
    operations: z.array(z.unknown()).max(20).optional(),
  })
  .passthrough();

const UPSTREAM_TIMEOUT_MS = 20_000;
const PROGRESS_HEARTBEAT_MS = 1_500;
const DIRECT_LLM_MISSING_KEY =
  "Hermes direct_llm needs HERMES_LLM_API_KEY (or OPENAI_API_KEY) in the server environment or SECRETS_DIR/hermes_llm_api_key.";

export type HermesProgressStage =
  | "preparing"
  | "connecting"
  | "waiting"
  | "proposal";

export interface HermesProgressUpdate {
  stage: HermesProgressStage;
  label: string;
}

type ProgressListener = (event: HermesProgressUpdate) => void;

interface UpstreamCallOptions {
  onProgress?: ProgressListener;
  /** Aborted when the client disconnects; combined with the 20s timeout. */
  signal?: AbortSignal;
}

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

interface HermesPreflight {
  auth: NonNullable<ReturnType<typeof authenticateRequest>>;
  input: z.infer<typeof askSchema>;
  settings: ReturnType<typeof readHermesSettings>;
}

/**
 * Auth, schema, mode, and configuration checks shared by the JSON and stream
 * routes. Every failure is written as a normal problem+json response, so the
 * stream route can answer errors before it hijacks the socket.
 */
function hermesPreflight(
  req: FastifyRequest,
  reply: FastifyReply,
): HermesPreflight | null {
  const auth = requireHermesUser(req, reply);
  if (!auth) return null;
  const parsed = askSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    badRequest(
      req,
      reply,
      "Check the Hermes request: prompt, at most 3 turns, and a small context object.",
      "invalid_request",
    );
    return null;
  }
  const settings = readHermesSettings(getDb());
  if (settings.mode === "off") {
    sendProblem(req, reply, 409, "Conflict", {
      detail: "Hermes is off. Turn it on in Settings → Hermes & MCP.",
      code: "hermes_off",
    });
    return null;
  }
  if (settings.mode === "hermes_gateway") {
    if (!mcpGloballyEnabled(getDb())) {
      sendProblem(req, reply, 409, "Conflict", {
        detail:
          "MCP_ENABLED=false disables the gateway path. Enable MCP or switch Hermes to direct_llm.",
        code: "mcp_disabled",
      });
      return null;
    }
    if (!settings.gatewayUrl) {
      sendProblem(req, reply, 503, "Service Unavailable", {
        detail:
          "hermes_gateway needs a gateway URL in Settings → Hermes & MCP (or HERMES_GATEWAY_URL).",
        code: "hermes_config_missing",
      });
      return null;
    }
  }
  if (settings.mode === "direct_llm" && !readLlmConfig().apiKey) {
    sendProblem(req, reply, 503, "Service Unavailable", {
      detail: DIRECT_LLM_MISSING_KEY,
      code: "hermes_config_missing",
    });
    return null;
  }
  return { auth, input: parsed.data, settings };
}

/**
 * One 20s upstream budget per call, plus the stream's disconnect signal. A
 * client close aborts the fetch immediately so the server does not keep a
 * paid model request alive for a tab that is gone.
 */
function upstreamSignal(external?: AbortSignal): {
  signal: AbortSignal;
  clear: () => void;
} {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), UPSTREAM_TIMEOUT_MS);
  return {
    signal: external
      ? AbortSignal.any([external, timeout.signal])
      : timeout.signal,
    clear: () => clearTimeout(timer),
  };
}

function upstreamError(error: unknown): {
  status: number;
  code: string;
  detail: string;
} {
  return {
    status:
      typeof (error as { status?: unknown }).status === "number"
        ? (error as { status: number }).status
        : 502,
    code:
      typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "hermes_upstream_error",
    detail:
      error instanceof Error ? error.message.slice(0, 500) : "Hermes failed.",
  };
}

function problemTitleFor(status: number): string {
  return status === 503
    ? "Service Unavailable"
    : status === 400
      ? "Bad Request"
      : "Bad Gateway";
}

function writeSseFrame(
  res: ServerResponse,
  event: string,
  data: unknown,
): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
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

const PROMPT_NOTE_MAX = 4_000;
const WEEK_ITEM_LIMIT = 30;
const UPCOMING_ITEM_LIMIT = 10;

export interface HermesPromptContext {
  activeView: string;
  activeListId: string | null;
  activeListName: string | null;
  activeDate: string;
  selectedItemId: string | null;
  selectedItemTitle: string | null;
  selectedItemNotes: string | null;
  todayNote: string | null;
  activeDateNote: string | null;
  listHeaderNote: string | null;
  clientDailyNote: string | null;
}

function clipPromptNote(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  return trimmed.length > PROMPT_NOTE_MAX
    ? `${trimmed.slice(0, PROMPT_NOTE_MAX - 1)}…`
    : trimmed;
}

/**
 * Resolve the request context against server-side note truth. Exported for
 * unit tests; this is read-only and never writes a note.
 */
export function buildHermesContext(
  store: TaskStore,
  snapshot: WorkspaceSnapshot,
  context: HermesAskContext,
): HermesPromptContext {
  const today = snapshot.localDate;
  const requestedDate = context?.activeDate;
  const activeDate =
    typeof requestedDate === "string" && isWallDate(requestedDate)
      ? requestedDate
      : today;
  const activeListId = context?.activeListId ?? null;
  const activeList = activeListId
    ? (snapshot.lists.find((list) => list.id === activeListId) ?? null)
    : null;
  const listRow = activeListId ? store.getList(activeListId) : null;
  const listHeaderNote =
    clipPromptNote(listRow?.["header_note"]) ??
    clipPromptNote(context?.listHeaderNote);

  const todayNote = clipPromptNote(store.getDailyNote(today)?.content);
  const activeDateNote =
    activeDate === today
      ? todayNote
      : clipPromptNote(store.getDailyNote(activeDate)?.content);

  const selectedItemId = context?.selectedItemId ?? null;
  const selectedItem = selectedItemId
    ? (snapshot.items.find((item) => item.id === selectedItemId) ?? null)
    : null;
  const clientNote = clipPromptNote(context?.dailyNote);
  // Only repeat the client's scratchpad when it differs from the stored note;
  // it may be an unsaved edit that is newer than the last autosave.
  const clientDailyNote =
    clientNote && clientNote !== todayNote ? clientNote : null;

  return {
    activeView: context?.activeView ?? "today",
    activeListId,
    activeListName: activeList?.name ?? null,
    activeDate,
    selectedItemId,
    selectedItemTitle: selectedItem?.title ?? null,
    selectedItemNotes:
      clipPromptNote(context?.selectedItemNotes) ??
      clipPromptNote(selectedItem?.notes),
    todayNote,
    activeDateNote,
    listHeaderNote,
    clientDailyNote,
  };
}

function promptItemLine(item: {
  dueDate: string | null;
  title: string;
  id: string;
  listName: string | null;
}): string {
  return [
    item.dueDate ?? "",
    `“${item.title}”`,
    `id ${item.id}`,
    item.listName ? `list “${item.listName}”` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Pure prompt assembly, capped so one long note cannot crowd out the rest. */
export function buildSystemPrompt(
  snapshot: WorkspaceSnapshot,
  context: HermesPromptContext,
): string {
  const weekEnd = addWallDays(snapshot.localDate, 7);
  const datedOpen = snapshot.items.filter(
    (item) => !item.completed && item.dueDate,
  );
  const weekItems = datedOpen
    .filter(
      (item) =>
        (item.dueDate as string) >= snapshot.localDate &&
        (item.dueDate as string) <= weekEnd,
    )
    .slice(0, WEEK_ITEM_LIMIT);
  const upcoming = datedOpen
    .filter((item) => (item.dueDate as string) > weekEnd)
    .slice(0, UPCOMING_ITEM_LIMIT);

  const listLine = context.activeListName
    ? `Active list: ${context.activeListName}${context.activeListId ? ` (id ${context.activeListId})` : ""}`
    : context.activeListId
      ? `Active list id: ${context.activeListId}`
      : "Active list: none";

  const lines = [
    "You are Hermes, the optional assistant inside Morrow, a reminders app.",
    "Answer briefly and concretely. Never claim you changed anything: you can only propose changes for the user to approve.",
    "Return ONLY one JSON object with this shape:",
    '{"reply":"short answer","proposalSummary":"one line","operations":[{"kind":"create_item|update_item|complete_item|delete_item|create_list|update_task_note|uncomplete_task|update_daily_note|update_list_note", ...}]}',
    "Use local dueDate (YYYY-MM-DD) and remindTime (HH:mm), never UTC timestamps. repeat is none|daily|weekly|monthly or an RRULE.",
    'Note operations: update_task_note takes taskId/itemId, note and mode; update_daily_note takes date, content and mode; update_list_note takes listId or listName, content and mode. mode is "append" to add text without losing existing content or "replace" to rewrite it.',
    "Never delete or rewrite user notes unless asked; for Extract tasks use create_item only and do not modify the source note.",
    "When asked to summarize or plan my day, synthesize the daily scratchpads, list header notes, inbox, overdue tasks, and upcoming deadlines.",
    "Only include operations when the user asked for a change. Omit the field otherwise.",
    "Current context:",
    `Active view: ${context.activeView}`,
    listLine,
    `Active date: ${context.activeDate}`,
    `Inbox open items: ${snapshot.counts.inbox} · Overdue open items: ${snapshot.counts.overdue}`,
    context.selectedItemTitle
      ? `Selected reminder: “${context.selectedItemTitle}”${context.selectedItemId ? ` (id ${context.selectedItemId})` : ""}`
      : "Selected reminder: none",
    context.selectedItemNotes
      ? `Selected reminder notes: ${context.selectedItemNotes}`
      : "",
    context.todayNote
      ? `Today's scratchpad (${snapshot.localDate}): ${context.todayNote}`
      : `Today's scratchpad (${snapshot.localDate}): (empty)`,
    context.activeDate !== snapshot.localDate
      ? context.activeDateNote
        ? `Scratchpad for ${context.activeDate}: ${context.activeDateNote}`
        : `Scratchpad for ${context.activeDate}: (empty)`
      : "",
    context.listHeaderNote
      ? `Active list header note: ${context.listHeaderNote}`
      : "",
    context.clientDailyNote
      ? `Live scratchpad text from the client (may be newer than the saved note): ${context.clientDailyNote}`
      : "",
    `This week's open reminders (${snapshot.localDate}..${weekEnd}, ${weekItems.length} shown):`,
    ...(weekItems.length > 0
      ? weekItems.map((item) => `- ${promptItemLine(item)}`)
      : ["- none"]),
    `Upcoming deadlines after ${weekEnd} (${upcoming.length} shown):`,
    ...(upcoming.length > 0
      ? upcoming.map((item) => `- ${promptItemLine(item)}`)
      : ["- none"]),
    "Workspace snapshot:",
    JSON.stringify(snapshot),
  ];
  return lines.filter(Boolean).join("\n");
}

async function callDirectLlm(
  store: TaskStore,
  input: z.infer<typeof askSchema>,
  options: UpstreamCallOptions = {},
): Promise<HermesReply> {
  const report = (stage: HermesProgressStage, label: string) =>
    options.onProgress?.({ stage, label });
  const config = readLlmConfig();
  if (!config.apiKey) {
    throw Object.assign(new Error(DIRECT_LLM_MISSING_KEY), {
      status: 503,
      code: "hermes_config_missing",
    });
  }
  report("preparing", "Reading workspace context…");
  const snapshot = new SnapshotService(store).getWorkspace();
  const promptContext = buildHermesContext(store, snapshot, input.context);
  const messages = [
    { role: "system", content: buildSystemPrompt(snapshot, promptContext) },
    ...(input.turns ?? []).map((turn) => ({
      role: turn.role,
      content: turn.text,
    })),
    { role: "user", content: input.prompt },
  ];
  report("connecting", `Contacting ${config.model}…`);
  const { signal, clear } = upstreamSignal(options.signal);
  let response: Response;
  try {
    report("waiting", "Waiting for Hermes…");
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
      signal,
      redirect: "error",
    });
  } catch {
    throw Object.assign(
      new Error("The configured model endpoint could not be reached."),
      { status: 502, code: "hermes_upstream_error" },
    );
  } finally {
    clear();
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
  if (parsed.data.operations && parsed.data.operations.length > 0) {
    report("proposal", "Preparing proposal…");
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
  options: UpstreamCallOptions = {},
): Promise<HermesReply> {
  const report = (stage: HermesProgressStage, label: string) =>
    options.onProgress?.({ stage, label });
  report("preparing", "Reading workspace context…");
  const snapshot = new SnapshotService(store).getWorkspace();
  report("connecting", "Checking Hermes gateway…");
  let url: URL;
  try {
    const guardOptions = gatewayGuardOptions();
    url = guardUrl(gatewayUrl, guardOptions);
    // A public-looking hostname can still resolve to loopback, a private
    // range, or a cloud metadata endpoint. Re-check every DNS answer at send
    // time, with redirects disabled, so a rebinding name cannot reach the
    // host's internal network.
    await guardResolvedUrl(url, guardOptions);
  } catch (error) {
    if (error instanceof UrlGuardError) {
      throw Object.assign(
        new Error(`The Hermes gateway URL is not allowed: ${error.message}`),
        { status: 400, code: "hermes_gateway_blocked" },
      );
    }
    throw error;
  }
  const { signal, clear } = upstreamSignal(options.signal);
  let response: Response;
  try {
    report("waiting", "Waiting for Hermes…");
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: input.prompt,
        turns: input.turns ?? [],
        context: input.context ?? { activeView: "today" },
        workspaceSnapshot: snapshot,
      }),
      signal,
      redirect: "error",
    });
  } catch {
    throw Object.assign(
      new Error("The Hermes gateway could not be reached."),
      { status: 502, code: "hermes_upstream_error" },
    );
  } finally {
    clear();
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
      report("proposal", "Preparing proposal…");
      return {
        reply: parsed.data.reply,
        proposal: await adoptGatewayProposal(
          store,
          parsed.data.reply,
          record["proposal"],
        ),
      };
    }
    if (parsed.data.operations && parsed.data.operations.length > 0) {
      report("proposal", "Preparing proposal…");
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
    report("proposal", "Preparing proposal…");
    return {
      reply,
      proposal: await adoptGatewayProposal(store, reply, record["proposal"]),
    };
  }
  if (Array.isArray(record?.["operations"])) {
    report("proposal", "Preparing proposal…");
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
    const preflight = hermesPreflight(req, reply);
    if (!preflight) return;
    const { auth, input, settings } = preflight;
    const store = userStore(auth.user.id);
    try {
      const answer =
        settings.mode === "direct_llm"
          ? await callDirectLlm(store, input)
          : await callGateway(store, input, settings.gatewayUrl as string);
      if (answer.proposal) {
        const proposal = answer.proposal as { proposalId?: string };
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
      const problem = upstreamError(error);
      return sendProblem(
        req,
        reply,
        problem.status,
        problemTitleFor(problem.status),
        { detail: problem.detail, code: problem.code },
      );
    }
  });

  /**
   * Live-progress twin of `/ask`. Pre-flight failures stay ordinary
   * problem+json; only after every check passes do we hijack the response.
   * Frames are `progress`, `done`, or `error`, and the stream is not
   * replayable: a dropped connection simply aborts the upstream call.
   */
  app.post("/api/hermes/ask/stream", async (req, reply) => {
    const preflight = hermesPreflight(req, reply);
    if (!preflight) return;
    const { auth, input, settings } = preflight;
    const store = userStore(auth.user.id);
    const startedAt = Date.now();

    reply.hijack();
    const res = reply.raw;
    let ended = false;
    let disconnected = false;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let waitingLabel = "Waiting for Hermes…";
    const controller = new AbortController();

    const stopHeartbeat = (): void => {
      if (!heartbeat) return;
      clearInterval(heartbeat);
      heartbeat = null;
    };

    const cleanup = (): void => {
      req.raw.off("close", onRequestClose);
      req.raw.off("aborted", onRequestClose);
      res.off("close", onResponseClose);
      res.off("error", onResponseClose);
    };

    const finish = (): void => {
      if (ended) return;
      ended = true;
      stopHeartbeat();
      cleanup();
      try {
        res.end();
      } catch {
        // already closed
      }
    };

    const disconnect = (): void => {
      if (ended) return;
      disconnected = true;
      // Abort the in-flight upstream fetch immediately. The helper turns that
      // into an error, but `disconnected` suppresses any write to a dead
      // socket and `finish` tears the stream down.
      controller.abort();
      finish();
    };

    const onRequestClose = (): void => {
      if (!res.writableEnded) disconnect();
    };
    const onResponseClose = (): void => {
      if (!ended) disconnect();
    };

    const writeEvent = (event: string, data: unknown): void => {
      if (ended || disconnected) return;
      try {
        writeSseFrame(res, event, data);
      } catch {
        disconnect();
      }
    };

    const report = (update: HermesProgressUpdate): void => {
      if (ended || disconnected) return;
      if (update.stage === "waiting") {
        waitingLabel = update.label;
        if (!heartbeat) {
          heartbeat = setInterval(() => {
            writeEvent("progress", {
              stage: "waiting",
              label: waitingLabel,
              elapsedMs: Date.now() - startedAt,
            });
          }, PROGRESS_HEARTBEAT_MS);
          // Never keep a test process or a draining server alive for a timer.
          heartbeat.unref?.();
        }
      } else if (update.stage === "proposal") {
        stopHeartbeat();
      }
      writeEvent("progress", {
        stage: update.stage,
        label: update.label,
        elapsedMs: Date.now() - startedAt,
      });
    };

    try {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        // Compression must not buffer a live progress stream.
        "content-encoding": "identity",
      });
      res.flushHeaders?.();
    } catch {
      try {
        res.end();
      } catch {
        // already closed
      }
      return;
    }

    req.raw.on("close", onRequestClose);
    req.raw.on("aborted", onRequestClose);
    res.on("close", onResponseClose);
    res.on("error", onResponseClose);

    try {
      const answer =
        settings.mode === "direct_llm"
          ? await callDirectLlm(store, input, {
              onProgress: report,
              signal: controller.signal,
            })
          : await callGateway(store, input, settings.gatewayUrl as string, {
              onProgress: report,
              signal: controller.signal,
            });
      if (answer.proposal) {
        const proposal = answer.proposal as { proposalId?: string };
        if (proposal.proposalId) {
          publishLatestActivity("proposal", proposal.proposalId);
        }
      }
      writeEvent("done", {
        reply: answer.reply,
        proposal: answer.proposal,
        mode: settings.mode,
        // Ephemeral by contract: the client may keep at most 3 turns locally.
        persisted: false,
        elapsedMs: Date.now() - startedAt,
      });
    } catch (error) {
      if (!disconnected) {
        const problem = upstreamError(error);
        writeEvent("error", problem);
      }
    } finally {
      finish();
    }
  });
}
