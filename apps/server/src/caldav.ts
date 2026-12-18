/**
 * Calendar integration (v0.3 VTODO collections).
 *
 * - `GET /api/calendar.ics?token=…` is the existing read-only VEVENT feed.
 * - `GET /api/tasks.ics?token=…` is a separate VTODO feed; the VEVENT feed is
 *   deliberately unchanged.
 * - `/caldav/…` exposes one VTODO collection per accessible list plus the
 *   virtual Inbox: principal/calendar-home discovery, PROPFIND,
 *   calendar-query/calendar-multiget REPORT, sync-collection, collection
 *   management, GET, PUT, DELETE, and MOVE. The legacy all-tasks `morrow`
 *   alias stays readable for older subscribers but rejects every write.
 *
 * Identity:
 * - `tasks.ical_uid` is the client UID (falls back to `<id>@morrow`).
 * - `tasks.caldav_href` is the client-chosen relative resource path (falls
 *   back to `<id>.ics`).
 * - UID/href uniqueness is per collection among live rows.
 *
 * Auth uses a CalDAV-scoped credential: username `owner`, password = a token
 * created with `kind: "caldav"` in Settings → Integrations. Capture/email
 * tokens are deliberately rejected. `CALDAV_TOKEN` is a deprecated
 * headless-deployment fallback that maps only to the workspace owner — never
 * to an arbitrary earliest-created user in a multi-account workspace.
 */
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { getDb } from "@morrow/db";
import { newId, nowIso } from "@morrow/shared";
import { canAccessTask } from "./access.js";
import { requireAuth } from "./authz.js";
import {
  attachmentRowById,
  contentDispositionFilename,
  safeAttachmentPath,
} from "./attachments.js";
import { MAX_ICS_BYTES, parseIcsFile } from "./icsImport.js";
import { publishAfterCommit, writeActivityTx } from "./httpSupport.js";
import { taskMutationService } from "./taskWrites.js";
import type { TaskRow } from "./tasks.js";
import {
  CalDavIcsError,
  calendarObjectForTask,
  entityTagMatches,
  icalUidFor,
  parseCalDavIcs,
  parseEntityTagHeader,
  recurrenceBaseAllDay,
  recurrenceBaseTimezone,
  vtodoFeed,
  type ParsedVtodo,
} from "./caldavVtodo.js";
import { parseDavPath } from "./caldavHref.js";
import { hasDecodedSegments, isCalDavPath } from "./requestPath.js";
import { badRequest, notFound, sendProblem } from "./errors.js";
import {
  CALDAV_CALENDARS,
  type CalDavExceptionRow,
  type CalTask,
} from "./caldavCore.js";
import { challenge, requestUser, requireUser } from "./caldavAuth.js";
import { calendarForTasks } from "./caldavFeed.js";
import {
  collectionByKey,
  collectionsForUser,
  resourceHref,
} from "./caldavCollections.js";
import {
  CALDAV_TASK_COLUMNS,
  exceptionResourceForId,
  exceptionsAccessibleByUser,
  resourceForCollectionHref,
  resourcesForCollection,
  tagsForTask,
  tagsForUserTasks,
  taskForCollectionHref,
  taskForCollectionId,
  taskForCollectionUid,
  tasksOwnedByUser,
} from "./caldavStore.js";
import { etagFor } from "./caldavEtag.js";
import {
  checkWritePreconditions,
  isExceptionUniqueConstraint,
  isUniqueConstraint,
  preconditionFailed,
} from "./caldavPreconditions.js";
import {
  canonicalRecurrenceId,
  effectiveSeriesTimezone,
  isExdateException,
  isRecurrenceOccurrence,
  liveExceptionByRecurrence,
  touchBaseForExdateChange,
  upsertException,
} from "./caldavExceptions.js";
import { canonicalStoredRecurrenceKey } from "./recurrenceKeys.js";
import { importIcsInto, importTarget } from "./caldavImport.js";
import { upsertTask } from "./caldavTaskWrites.js";
import { resetExceptionSkippedDeliveriesForOccurrence } from "./deliveries.js";
import {
  caldavError,
  collectionProps,
  collectionResourceBlock,
  davError,
  multistatus,
  principalProps,
  resourceProps,
  responseBlock,
  uidConflict,
} from "./caldavResponses.js";
import {
  handleCollectionDelete,
  handleMkcalendar,
  handleProppatch,
} from "./caldavCollectionAdmin.js";
import { handleMove } from "./caldavMove.js";
import { handleReport } from "./caldavReports.js";

export { caldavEnvFallbackUser } from "./caldavAuth.js";
export { clearCalDavEtagCache } from "./caldavEtag.js";
export { normalizeCalDavRrule } from "./caldavTaskWrites.js";

/**
 * `/api/tasks.ics` concatenates every accessible collection, where CalDAV
 * UID uniqueness is only per collection. The same client-chosen UID may live
 * in Inbox and a list (or two shared lists); emitting both verbatim violates
 * iCalendar UID identity and collapses one task in subscribers. Disambiguate
 * colliding series deterministically while keeping a base and its own
 * RECURRENCE-ID exceptions (same task id) on the same UID.
 */
function disambiguateAggregateFeedUids(resources: CalTask[]): CalTask[] {
  const rawByTaskId = new Map<string, string>();
  for (const task of resources) {
    if (!rawByTaskId.has(task.id)) {
      rawByTaskId.set(task.id, icalUidFor(task));
    }
  }
  const idsByRaw = new Map<string, string[]>();
  for (const [taskId, raw] of rawByTaskId) {
    const ids = idsByRaw.get(raw) ?? [];
    ids.push(taskId);
    idsByRaw.set(raw, ids);
  }
  const assigned = new Map<string, string>();
  const used = new Set<string>();
  const rawKeys = [...idsByRaw.keys()].sort();
  for (const raw of rawKeys) {
    const ids = [...(idsByRaw.get(raw) ?? [])].sort();
    for (let index = 0; index < ids.length; index += 1) {
      const taskId = ids[index] as string;
      let candidate = index === 0 ? raw : `${raw}~${taskId}`;
      let suffix = 1;
      while (used.has(candidate)) {
        candidate = `${raw}~${taskId}~${suffix}`;
        suffix += 1;
      }
      assigned.set(taskId, candidate);
      used.add(candidate);
    }
  }
  return resources.map((task) => {
    const uid = assigned.get(task.id);
    return uid !== undefined && uid !== icalUidFor(task)
      ? { ...task, ical_uid: uid }
      : task;
  });
}

export async function registerCalendarRoutes(app: FastifyInstance): Promise<void> {
  // WebDAV methods outside Node's built-in list.
  app.addHttpMethod("MKCALENDAR", { hasBody: true });
  // PROPPATCH was already registered in index.ts; overrideExisting silences
  // Fastify v5 FSTDEP025 and preserves the identical { hasBody: true }.
  app.addHttpMethod("PROPPATCH", { hasBody: true, overrideExisting: true });
  app.addHttpMethod("MOVE");
  // Unsupported DAV methods are registered only so the DAV handler can answer
  // them itself with a DAV-shaped 501 instead of the framework's default.
  app.addHttpMethod("COPY");
  app.addHttpMethod("LOCK", { hasBody: true });
  app.addHttpMethod("UNLOCK");
  app.addHttpMethod("MKCOL", { hasBody: true });

  // CalDAV PUT content types. index.ts registers string parsers for
  // text/calendar + XML media types; add the other calendar media types here
  // so they reach the DAV handler (which still validates the media type and
  // 415s anything else). The wildcard string parser is a last-resort fallback
  // (Fastify only consults it when no specific parser matches) that lets a
  // PUT with no Content-Type at all reach the handler, where the body is
  // sniffed for BEGIN:VCALENDAR before being accepted.
  for (const contentType of ["application/calendar", "application/calendar+xml"]) {
    try {
      app.addContentTypeParser(
        contentType,
        { parseAs: "string", bodyLimit: 1024 * 1024 },
        (_req, body, done) => done(null, body),
      );
    } catch {
      // A duplicate registration must not take the routes down.
    }
  }
  // Scope the catch-all string parser to CalDAV (and the raw ICS import
  // route, whose handler validates the media type itself): every other
  // route with an unknown media type must fail as 415
  // FST_ERR_CTP_INVALID_MEDIA_TYPE instead of reaching the handler with a
  // string body. The unified error handler normalizes this to the standard
  // problem+json shape.
  const scopedStringParser: (
    req: { url?: string; headers: Record<string, unknown> },
    body: string,
    done: (error: Error | null, body?: string) => void,
  ) => void = (req, body, done) => {
    const rawUrl = String(req.url ?? "");
    const isCalendarContext = isCalDavPath(rawUrl);
    const isIcsImport = hasDecodedSegments(rawUrl, [
      "",
      "api",
      "import",
      "ics",
    ]);
    if (isCalendarContext || isIcsImport) {
      done(null, body);
      return;
    }
    const error = new Error(
      `Unsupported Media Type: ${String(req.headers["content-type"] ?? "")}`,
    ) as Error & { statusCode?: number; code?: string };
    error.statusCode = 415;
    error.code = "FST_ERR_CTP_INVALID_MEDIA_TYPE";
    done(error);
  };
  try {
    app.addContentTypeParser(
      "*",
      { parseAs: "string", bodyLimit: 1024 * 1024 },
      scopedStringParser,
    );
  } catch {
    // See above.
  }
  // Fastify ships a default text/plain parser that would otherwise
  // preempt the wildcard fallback and deliver a string body to REST
  // handlers (which then answer a misleading 400). Replace it with the
  // same scoped parser: CalDAV and the ICS import keep their string
  // bodies; REST text/plain is a 415 like any other unknown media type.
  try {
    app.removeContentTypeParser("text/plain");
  } catch {
    // No default parser registered in this build; adding below still works.
  }
  try {
    app.addContentTypeParser(
      "text/plain",
      { parseAs: "string", bodyLimit: 1024 * 1024 },
      scopedStringParser,
    );
  } catch {
    // See above.
  }

  // RFC 6764 discovery starts at the well-known URI. Real clients send GET
  // and PROPFIND; both redirect to the calendar context path.
  app.route({
    method: ["GET", "PROPFIND", "HEAD"],
    url: "/.well-known/caldav",
    handler: async (_req, reply) =>
      reply.code(301).header("location", "/caldav/").send(),
  });
  // A client configured with the bare calendar context path (no trailing
  // slash) must be redirected to the canonical /caldav/ root rather than
  // hitting the framework 404 for a path the wildcard route cannot match.
  app.route({
    method: ["GET", "PROPFIND", "HEAD"],
    url: "/caldav",
    handler: async (_req, reply) =>
      reply.code(301).header("location", "/caldav/").send(),
  });

  /**
   * Authenticated file import. Raw `text/calendar` (optional `?listId=`) or
   * JSON `{ ics, listId? }`. The target defaults to the user's Inbox and must
   * be owned by or shared with the authenticated user.
   */
  app.post(
    "/api/import/ics",
    { bodyLimit: MAX_ICS_BYTES * 3 + 64 * 1024 },
    async (req, reply) => {
      const auth = requireAuth(req, reply);
      if (!auth) return reply;
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      const query = req.query as { listId?: unknown } | undefined;
      let ics: string;
      let requestedList: string | null = null;

      if (contentType.includes("application/json")) {
        const body = req.body as { ics?: unknown; listId?: unknown } | null;
        if (!body || typeof body.ics !== "string" || body.ics.trim() === "") {
          return badRequest(
            req,
            reply,
            "JSON import bodies must include a non-empty ics string.",
            "invalid_import",
          );
        }
        if (body.listId !== undefined && body.listId !== null) {
          if (typeof body.listId !== "string" || body.listId.trim() === "") {
            return badRequest(
              req,
              reply,
              "listId must be a non-empty string.",
              "invalid_import",
            );
          }
          requestedList = body.listId.trim();
        }
        ics = body.ics;
      } else if (
        contentType === "" ||
        contentType.includes("text/calendar") ||
        contentType.includes("text/plain") ||
        contentType.includes("application/octet-stream")
      ) {
        if (typeof req.body !== "string") {
          return badRequest(
            req,
            reply,
            "Raw imports must use text/calendar.",
            "invalid_import",
          );
        }
        ics = req.body;
        // A repeated `?listId=` parses to an array and would crash
        // `.trim()`. Reject it as a bad listId param, the same 400
        // `invalid_import` shape this handler uses for a non-string
        // body listId above. (The JSON branch never reads the query
        // listId, so it is untouched.)
        if (query?.listId !== undefined && typeof query.listId !== "string") {
          return badRequest(
            req,
            reply,
            "listId must appear at most once.",
            "invalid_import",
          );
        }
        requestedList = query?.listId?.trim() || null;
      } else {
        return sendProblem(req, reply, 415, "Unsupported Media Type", {
          detail: "Send text/calendar or application/json { ics }.",
          code: "unsupported_media_type",
        });
      }

      if (Buffer.byteLength(ics, "utf8") > MAX_ICS_BYTES) {
        return sendProblem(req, reply, 413, "Payload Too Large", {
          detail: `A calendar file may be at most ${MAX_ICS_BYTES} bytes.`,
          code: "ics_too_large",
        });
      }

      const target = importTarget(auth.user, requestedList);
      if (!target) {
        return notFound(
          req,
          reply,
          "list_not_found",
          "The target list does not exist or is not accessible.",
        );
      }

      let file;
      try {
        file = parseIcsFile(ics);
      } catch (err) {
        if (err instanceof CalDavIcsError) {
          return sendProblem(req, reply, err.status, "Invalid Calendar File", {
            detail: err.message,
            code: err.code,
          });
        }
        throw err;
      }

      if (file.objects.length === 0 && file.failures.length === 0) {
        return badRequest(
          req,
          reply,
          "The calendar file contains no VTODO or VEVENT components.",
          "no_importable_objects",
        );
      }

      const { results, counts } = importIcsInto(auth.user, target, file.objects);
      const itemFailures = [
        ...file.failures,
        ...results
          .filter((result) => result.status === "failed")
          .map((result) => ({
            index: result.index,
            uid: result.uid,
            code: "import_failed",
            detail: result.detail ?? "Import failed.",
          })),
      ];
      return reply.code(200).send({
        ok: itemFailures.length === 0 && counts.conflict === 0,
        target: { listId: target.listId },
        totals: {
          ...counts,
          failed: itemFailures.length,
          ignored: file.ignored,
          components:
            file.objects.length + file.failures.length + file.ignored,
        },
        results,
        failures: itemFailures,
      });
    },
  );

  app.get("/api/calendar.ics", async (req, reply) => {
    const query = req.query as { token?: unknown } | undefined;
    const user = requireUser(req, reply, query?.token);
    if (!user) return reply;
    const body = calendarForTasks(tasksOwnedByUser(user.id, false));
    return reply
      .header("content-type", 'text/calendar; charset="utf-8"')
      .header("content-disposition", 'attachment; filename="morrow.ics"')
      .send(body);
  });

  app.get("/api/tasks.ics", async (req, reply) => {
    const query = req.query as { token?: unknown } | undefined;
    const user = requireUser(req, reply, query?.token);
    if (!user) return reply;
    const tags = tagsForUserTasks(user.id);
    const resources = disambiguateAggregateFeedUids([
      ...tasksOwnedByUser(user.id, true),
      ...exceptionsAccessibleByUser(user.id, true),
    ]);
    const body = vtodoFeed(
      resources.map((task) => ({
        task,
        tags: tags.get(task.id) ?? [],
      })),
      "Morrow tasks",
    );
    return reply
      .header("content-type", 'text/calendar; charset="utf-8"')
      .header("content-disposition", 'attachment; filename="morrow-tasks.ics"')
      .send(body);
  });

  app.get("/caldav/attachments/:id", async (req, reply) => {
    const user = requestUser(req);
    if (!user) return challenge(req, reply);
    const id = (req.params as { id?: string }).id ?? "";
    const row = attachmentRowById(id);
    if (
      !row ||
      row.deleted_at !== null ||
      !canAccessTask(user.id, row.task_id)
    ) {
      return reply.code(404).send();
    }
    const filePath = safeAttachmentPath(row.storage_path);
    if (!filePath) return reply.code(404).send();
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return reply.code(404).send();
    } catch {
      return reply.code(404).send();
    }
    return reply
      .header("content-type", row.mime_type || "application/octet-stream")
      .header("content-length", String(row.bytes))
      .header(
        "content-disposition",
        contentDispositionFilename(row.filename),
      )
      .header("x-content-type-options", "nosniff")
      .send(fs.createReadStream(filePath));
  });

  app.route({
    method: [
      "OPTIONS",
      "PROPFIND",
      "REPORT",
      "GET",
      "HEAD",
      "PUT",
      "DELETE",
      "MKCALENDAR",
      "PROPPATCH",
      "MOVE",
      "COPY",
      "LOCK",
      "UNLOCK",
      "MKCOL",
      "POST",
      "PATCH",
    ],
    url: "/caldav/*",
    async handler(req, reply) {
      reply.header("DAV", "1, calendar-access, sync-collection");
      reply.header("MS-Author-Via", "DAV");
      if (req.method === "OPTIONS") {
        return reply
          .header(
            "Allow",
            "OPTIONS, GET, HEAD, PROPFIND, REPORT, PUT, DELETE, MKCALENDAR, PROPPATCH, MOVE",
          )
          .code(200)
          .send();
      }
      // Methods this DAV space does not implement get a DAV-shaped 501 with
      // an empty body, mirroring OPTIONS above, instead of falling through
      // to the framework's problem+json 404.
      if (
        ["COPY", "LOCK", "UNLOCK", "MKCOL", "POST", "PATCH"].includes(
          req.method,
        )
      ) {
        return reply.code(501).send();
      }
      const user = requestUser(req);
      if (!user) return challenge(req, reply);
      const params = req.params as { "*"?: string };
      // Fastify has already percent-decoded the wildcard parameter exactly
      // once. Do not decode it again in normalizeHref, and do not collapse
      // repeated slashes: an encoded `%2F%2F` must remain an empty segment
      // and be rejected rather than aliasing a different nested href.
      const normalized = `/${params["*"] ?? ""}`;
      const depth = String(req.headers.depth ?? "0");
      const collectionContentType =
        "<d:getcontenttype>text/calendar; component=VTODO</d:getcontenttype>";

      if (normalized === "/" || normalized === "") {
        if (req.method !== "PROPFIND") {
          return reply.code(405).header("allow", "OPTIONS, PROPFIND, HEAD").send();
        }
        return reply
          .code(207)
          .header("content-type", "application/xml; charset=utf-8")
          .send(
            multistatus([
              // Exactly one displayname: the root advertises "Morrow CalDAV"
              // instead of the username principalProps would otherwise emit.
              responseBlock("/caldav/", principalProps(user, "Morrow CalDAV")),
            ]),
          );
      }
      if (normalized === "/principal/" || normalized === "/principal") {
        if (req.method !== "PROPFIND") {
          return reply.code(405).header("allow", "OPTIONS, PROPFIND, HEAD").send();
        }
        return reply
          .code(207)
          .header("content-type", "application/xml; charset=utf-8")
          .send(
            multistatus([
              responseBlock("/caldav/principal/", principalProps(user)),
            ]),
          );
      }

      const davPath = parseDavPath(normalized, { alreadyDecoded: true });
      if (davPath === null) return reply.code(404).send();

      if (
        davPath !== "home" &&
        req.method === "MKCALENDAR"
      ) {
        if (davPath.href !== null) return reply.code(405).send();
        return handleMkcalendar(req, reply, user, davPath.collectionKey);
      }

      if (davPath === "home") {
        if (req.method !== "PROPFIND") {
          return reply.code(405).header("allow", "OPTIONS, PROPFIND, HEAD").send();
        }
        const blocks = [
          responseBlock(
            CALDAV_CALENDARS,
            "<d:displayname>Morrow calendars</d:displayname>" +
              "<d:resourcetype><d:collection/></d:resourcetype>",
          ),
        ];
        if (depth !== "0") {
          for (const collection of collectionsForUser(user.id)) {
            blocks.push(
              responseBlock(
                collection.path,
                collectionProps(collection) + collectionContentType,
              ),
            );
          }
        }
        return reply
          .code(207)
          .header("content-type", "application/xml; charset=utf-8")
          .send(multistatus(blocks));
      }

      const collection = collectionByKey(user.id, davPath.collectionKey);
      if (!collection) return reply.code(404).send();

      // The legacy all-tasks alias has one flat href namespace across every
      // list. Writes there can resolve a duplicate href to the wrong row, so
      // it stays readable for migration but all mutations use per-list
      // collections (or the virtual Inbox).
      if (
        collection.kind === "all" &&
        ["PUT", "DELETE", "MOVE", "PROPPATCH"].includes(req.method)
      ) {
        return sendProblem(req, reply, 403, "Forbidden", {
          detail:
            "The legacy /caldav/calendars/morrow/ collection is read-only. Use a per-list collection or /caldav/calendars/inbox/ for writes.",
          code: "legacy_collection_read_only",
        });
      }

      if (davPath.href === null) {
        if (req.method === "PROPPATCH") {
          return handleProppatch(req, reply, user, collection);
        }
        if (req.method === "DELETE") {
          return handleCollectionDelete(reply, user, collection);
        }
        if (req.method === "REPORT") {
          return handleReport(
            req,
            reply,
            user,
            collection,
            String(req.body ?? ""),
          );
        }
        if (req.method !== "PROPFIND") {
          // Same status as a GET on a collection (405), now with Allow;
          // this is also the HEAD-on-a-collection answer (empty body).
          return reply
            .code(405)
            .header(
              "allow",
              "OPTIONS, PROPFIND, REPORT, PUT, DELETE, MKCALENDAR, PROPPATCH, MOVE, HEAD",
            )
            .send();
        }
        const blocks = [
          responseBlock(
            collection.path,
            collectionProps(collection) + collectionContentType,
          ),
        ];
        if (depth !== "0") {
          const tasks = resourcesForCollection(collection, true);
          const tags = tagsForUserTasks(user.id);
          for (const task of tasks) {
            blocks.push(
              collectionResourceBlock(
                task,
                etagFor(task, tags.get(task.id) ?? []),
                collection,
              ),
            );
          }
        }
        return reply
          .code(207)
          .header("content-type", "application/xml; charset=utf-8")
          .send(multistatus(blocks));
      }

      const href = davPath.href;
      if (req.method === "MOVE") {
        return handleMove(req, reply, user, collection, href);
      }
      if (req.method === "GET" || req.method === "HEAD") {
        const resource = resourceForCollectionHref(collection, href);
        const task = resource?.task ?? null;
        if (!task) return reply.code(404).send();
        const tags = tagsForTask(user.id, task.id);
        const etag = etagFor(task, tags);
        const ifNoneMatch = parseEntityTagHeader(req.headers["if-none-match"]);
        if (ifNoneMatch && entityTagMatches(ifNoneMatch, etag, true)) {
          return reply.code(304).header("etag", etag).send();
        }
        const representation = calendarObjectForTask(task, tags);
        if (req.method === "HEAD") {
          // Mirror GET's headers (including the representation length)
          // with an empty body.
          return reply
            .header("content-type", 'text/calendar; charset="utf-8"')
            .header("etag", etag)
            .header(
              "content-length",
              String(Buffer.byteLength(representation, "utf8")),
            )
            .send();
        }
        return reply
          .header("content-type", 'text/calendar; charset="utf-8"')
          .header("etag", etag)
          .send(representation);
      }

      if (req.method === "PUT") {
        const rawBody = String(req.body ?? "");
        const mediaType = String(req.headers["content-type"] ?? "")
          .split(";")[0]
          ?.trim()
          .toLowerCase();
        const acceptedMediaTypes = [
          "text/calendar",
          "application/calendar",
          "application/calendar+xml",
          "text/xml",
          "application/xml",
        ];
        if (!mediaType || !acceptedMediaTypes.includes(mediaType)) {
          // No Content-Type at all: sniff the body. Anything else is a 415
          // with an empty body (DAV space), not a problem document.
          const sniffedCalendar =
            mediaType === "" &&
            rawBody.replace(/^\uFEFF/, "").trimStart().startsWith("BEGIN:VCALENDAR");
          if (!sniffedCalendar) return reply.code(415).send();
        }
        let parsed: ParsedVtodo;
        try {
          parsed = parseCalDavIcs(rawBody);
        } catch (err) {
          if (err instanceof CalDavIcsError) {
            return caldavError(reply, err.status, err.precondition ?? "valid-calendar-data", err.message);
          }
          throw err;
        }
        if (parsed.method) {
          return caldavError(
            reply,
            400,
            "valid-calendar-data",
            "METHOD is not allowed in a CalDAV calendar object resource.",
          );
        }

        const existingResource = resourceForCollectionHref(collection, href);
        const existingException = existingResource?.exception ?? null;
        const existing = existingException ? null : (existingResource?.task ?? null);

        if (parsed.recurrenceId) {
          if (!parsed.recurrenceId.date && !parsed.recurrenceId.instant) {
            return caldavError(
              reply,
              400,
              "valid-calendar-data",
              "RECURRENCE-ID is not a valid date or date-time.",
            );
          }
          if (
            parsed.recurrenceRange &&
            parsed.recurrenceRange !== "THIS"
          ) {
            return caldavError(
              reply,
              400,
              "valid-calendar-data",
              "Only RANGE=THIS recurrence exceptions are supported.",
            );
          }
          let uid = parsed.uid?.trim() || null;
          let base = uid ? taskForCollectionUid(collection, uid) : null;
          if (!base && existingException) {
            base = taskForCollectionId(
              collection,
              existingException.task_id,
            );
          }
          if (!base) {
            return caldavError(
              reply,
              404,
              "valid-calendar-data",
              "The recurring series for this RECURRENCE-ID does not exist.",
            );
          }
          const baseAllDay = recurrenceBaseAllDay(base);
          if (parsed.recurrenceId.date && !baseAllDay) {
            return caldavError(
              reply,
              400,
              "valid-calendar-data",
              "RECURRENCE-ID;VALUE=DATE requires an all-day series.",
            );
          }
          const recurrenceId = canonicalRecurrenceId(parsed.recurrenceId, {
            allDay: baseAllDay,
            timezone: base.timezone,
            userId: base.user_id,
          });
          if (!recurrenceId) {
            return caldavError(
              reply,
              400,
              "valid-calendar-data",
              "RECURRENCE-ID is not a valid date or date-time.",
            );
          }
          if (!base.rrule) {
            return caldavError(
              reply,
              400,
              "valid-calendar-data",
              "RECURRENCE-ID requires a recurring series with an RRULE.",
            );
          }
          if (!isRecurrenceOccurrence(base, recurrenceId)) {
            return caldavError(
              reply,
              400,
              "valid-calendar-data",
              "RECURRENCE-ID does not name an occurrence of the recurring series.",
            );
          }
          if (!uid) uid = icalUidFor(base);
          if (uid !== icalUidFor(base)) {
            return uidConflict(reply, resourceHref(collection, base));
          }
          if (!existingException && existing) {
            return reply.code(409).send();
          }
          // The href may already be a different series' exception. Rebinding
          // that row to this UID would corrupt the other series.
          if (existingException && existingException.task_id !== base.id) {
            return davError(
              reply,
              409,
              "no-uid-conflict",
              "The resource href is already used by a recurrence exception of another series.",
            );
          }
          const byRecurrence = liveExceptionByRecurrence(
            base.id,
            recurrenceId,
          );
          if (
            existingException &&
            byRecurrence &&
            existingException.id !== byRecurrence.id
          ) {
            return reply.code(409).send();
          }
          const effective = existingException
            ? { task: existingResource!.task, exception: existingException }
            : byRecurrence
              ? exceptionResourceForId(collection, byRecurrence.id)
              : null;
          const existingEtag = effective
            ? etagFor(
                effective.task,
                tagsForTask(user.id, effective.task.id),
              )
            : null;
          if (!checkWritePreconditions(req, reply, existingEtag)) return reply;
          // SEQUENCE floor, same rule as base resources: a present-but-lower
          // SEQUENCE is stale (412, no mutation); equal applies; omitted
          // leaves the stored sequence untouched (see upsertException).
          if (
            effective &&
            parsed.sequence !== null &&
            parsed.sequence < effective.exception.ical_sequence
          ) {
            return preconditionFailed(reply, existingEtag);
          }

          let task: CalTask;
          try {
            task = upsertException(
              collection,
              parsed,
              base,
              effective,
              href,
              recurrenceId,
            );
          } catch (err) {
            if (err instanceof CalDavIcsError) {
              return caldavError(
                reply,
                err.status,
                err.precondition ?? "valid-calendar-data",
                err.message,
              );
            }
            if (isExceptionUniqueConstraint(err)) {
              return davError(
                reply,
                409,
                "no-uid-conflict",
                "The recurrence exception identity is already live in this collection.",
              );
            }
            if (isUniqueConstraint(err)) return reply.code(409).send();
            throw err;
          }
          return reply
            .code(effective ? 204 : 201)
            .header(
              "etag",
              etagFor(task, tagsForTask(user.id, task.id)),
            )
            .send();
        }

        // A base resource must not take an exception resource's href: reads
        // resolve the base first and would permanently shadow the exception.
        if (existingException) {
          return davError(
            reply,
            409,
            "no-uid-conflict",
            "The resource href is already used by a recurrence exception. Use a distinct href for the base series.",
          );
        }
        const existingTags = existing ? tagsForTask(user.id, existing.id) : [];
        const existingEtag = existing ? etagFor(existing, existingTags) : null;
        if (!checkWritePreconditions(req, reply, existingEtag)) return reply;

        const existingUid = existing ? icalUidFor(existing) : null;
        let uid = parsed.uid?.trim() || null;
        if (!uid && !existing) {
          return caldavError(
            reply,
            400,
            "valid-calendar-data",
            "A VTODO created through CalDAV must include UID.",
          );
        }
        if (!uid && existing) uid = existingUid;
        if (!uid) {
          return caldavError(
            reply,
            400,
            "valid-calendar-data",
            "A VTODO must include UID.",
          );
        }
        if (existing && uid !== existingUid) {
          return uidConflict(reply, resourceHref(collection, existing));
        }
        const byUid = taskForCollectionUid(collection, uid);
        if (byUid && byUid.id !== existing?.id) {
          return uidConflict(reply, resourceHref(collection, byUid));
        }
        // SEQUENCE floor: a present SEQUENCE lower than the stored one is a
        // stale write (412, no mutation). Equal SEQUENCE always applies
        // (many clients never increment), greater stores the new maximum,
        // and an omitted SEQUENCE leaves the stored floor unchanged.
        if (
          existing &&
          parsed.sequence !== null &&
          parsed.sequence < existing.ical_sequence
        ) {
          return preconditionFailed(reply, existingEtag);
        }

        let task: CalTask;
        try {
          const written = upsertTask(
            user,
            collection,
            parsed,
            existing,
            href,
            uid,
          );
          task = written.task;
          if (written.event) publishAfterCommit(written.event);
        } catch (err) {
          if (err instanceof CalDavIcsError) {
            return caldavError(
              reply,
              err.status,
              err.precondition ?? "valid-calendar-data",
              err.message,
            );
          }
          if (isUniqueConstraint(err)) {
            if (isExceptionUniqueConstraint(err)) {
              return davError(
                reply,
                409,
                "no-uid-conflict",
                "The recurrence exception identity is already live in this collection.",
              );
            }
            const conflict = taskForCollectionUid(collection, uid);
            if (conflict) {
              return uidConflict(
                reply,
                resourceHref(collection, conflict),
              );
            }
            return reply.code(409).send();
          }
          throw err;
        }

        const fresh = taskForCollectionHref(collection, href) ?? task;
        return reply
          .code(existing ? 204 : 201)
          .header(
            "etag",
            etagFor(fresh, tagsForTask(user.id, fresh.id)),
          )
          .send();
      }

      if (req.method === "DELETE") {
        const resource = resourceForCollectionHref(collection, href);
        const existing = resource?.task ?? null;
        if (!existing) return reply.code(404).send();
        const existingEtag = etagFor(
          existing,
          tagsForTask(user.id, existing.id),
        );
        if (!checkWritePreconditions(req, reply, existingEtag)) return reply;
        const now = nowIso();
        const db = getDb();
        if (resource?.exception) {
          const base = resource.task;
          const exception = resource.exception;
          const removeException = db.transaction(() => {
            const priorRow =
              (db
                .prepare(
                  "SELECT * FROM task_recurrence_exceptions WHERE id = ?",
                )
                .get(exception.id) as CalDavExceptionRow | undefined) ??
              exception;
            const wasTerminal =
              exception.status === "done" || exception.status === "cancelled";
            db.prepare(
              `UPDATE task_recurrence_exceptions
                  SET deleted_at = ?, rev = rev + 1, updated_at = ?
                WHERE id = ?`,
            ).run(now, now, exception.id);
            if (wasTerminal) {
              resetExceptionSkippedDeliveriesForOccurrence(
                db,
                base.id,
                canonicalStoredRecurrenceKey(exception.recurrence_id, {
                  allDay: recurrenceBaseAllDay(base),
                  timezone: effectiveSeriesTimezone(
                    recurrenceBaseTimezone(base),
                    base.user_id,
                  ),
                }),
                new Date(now),
              );
            }
            if (isExdateException(exception)) {
              touchBaseForExdateChange(exception.task_id, now);
            }
            // Full exception-row journal (see upsertException): undoing this
            // delete re-inserts/revives `before` exactly. The previous shape
            // (task.update with before=after=base) recorded no revertible
            // exception state and stays undo_unavailable for legacy rows.
            writeActivityTx({
              batchId: newId(),
              opId: null,
              actorId: user.id,
              actor: "caldav",
              action: "task.recurrence_exception.delete",
              entityType: "task",
              entityId: base.id,
              before: { ...priorRow },
              after: null,
              summary: `deleted a recurrence override for "${base.title}" via CalDAV`,
            });
          });
          removeException();
          const fresh = db
            .prepare(`SELECT ${CALDAV_TASK_COLUMNS} FROM tasks t WHERE t.id = ?`)
            .get(base.id) as CalTask | undefined;
          publishAfterCommit({
            type: "task.update",
            entityKind: "task",
            entityId: base.id,
            rev: fresh?.rev ?? base.rev + 1,
          });
          return reply.code(204).send();
        }
        const before = db
          .prepare("SELECT * FROM tasks WHERE id = ?")
          .get(existing.id) as TaskRow;
        const after: TaskRow = {
          ...before,
          deleted_at: now,
          rev: before.rev + 1,
          updated_at: now,
          updated_by: "caldav",
        };
        const written = taskMutationService.persistTask({
          mode: "delete",
          before,
          after,
          actor: "caldav",
          actorId: user.id,
          action: "task.delete",
          eventType: "task.delete",
          summary: `deleted task "${before.title}" via CalDAV`,
          deliveryPolicy: "all",
        });
        if (written.event) publishAfterCommit(written.event);
        return reply.code(204).send();
      }

      if (req.method === "PROPFIND") {
        const resource = resourceForCollectionHref(collection, href);
        const task = resource?.task ?? null;
        if (!task) return reply.code(404).send();
        const etag = etagFor(task, tagsForTask(user.id, task.id));
        return reply
          .code(207)
          .header("content-type", "application/xml; charset=utf-8")
          .send(
            multistatus([
              responseBlock(resourceHref(collection, task), resourceProps(etag)),
            ]),
          );
      }

      return reply.code(404).send();
    },
  });
}
