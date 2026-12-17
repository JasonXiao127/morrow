/**
 * CalDAV conditional-write preconditions (If-Match / If-None-Match) and
 * unique-constraint classifiers used by the write routes.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { entityTagMatches, parseEntityTagHeader } from "./caldavVtodo.js";

export function preconditionFailed(reply: FastifyReply, currentEtag: string | null): FastifyReply {
  if (currentEtag) reply.header("ETag", currentEtag);
  return reply.code(412).send();
}

/**
 * CalDAV conditional-write semantics. Unlike the REST API this does not
 * require If-Match, but a supplied header must match; If-None-Match: * blocks
 * overwriting an existing resource.
 */
export function checkWritePreconditions(
  req: FastifyRequest,
  reply: FastifyReply,
  currentEtag: string | null,
): boolean {
  const ifMatchRaw = req.headers["if-match"];
  if (ifMatchRaw !== undefined) {
    const parsed = parseEntityTagHeader(ifMatchRaw);
    if (!parsed) {
      preconditionFailed(reply, currentEtag);
      return false;
    }
    if (parsed.wildcard) {
      if (!currentEtag) {
        preconditionFailed(reply, currentEtag);
        return false;
      }
    } else if (
      !currentEtag ||
      !entityTagMatches(parsed, currentEtag, false)
    ) {
      preconditionFailed(reply, currentEtag);
      return false;
    }
  }

  const ifNoneRaw = req.headers["if-none-match"];
  if (ifNoneRaw !== undefined) {
    const parsed = parseEntityTagHeader(ifNoneRaw);
    if (!parsed) {
      preconditionFailed(reply, currentEtag);
      return false;
    }
    if (parsed.wildcard) {
      if (currentEtag) {
        preconditionFailed(reply, currentEtag);
        return false;
      }
    } else if (
      currentEtag &&
      entityTagMatches(parsed, currentEtag, true)
    ) {
      preconditionFailed(reply, currentEtag);
      return false;
    }
  }
  return true;
}

export function isUniqueConstraint(err: unknown): boolean {
  return (
    err instanceof Error &&
    /UNIQUE constraint failed: (tasks\.(ical_uid|caldav_href)|index 'tasks_collection_(ical_uid|caldav_href)_unique'|task_recurrence_exceptions\.(caldav_href|recurrence_id)|index 'task_recurrence_exceptions_(task_href|task_recurrence)_unique')/.test(
      err.message,
    )
  );
}

export function isExceptionUniqueConstraint(err: unknown): boolean {
  return (
    err instanceof Error &&
    /UNIQUE constraint failed: (task_recurrence_exceptions\.|index 'task_recurrence_exceptions_)/.test(
      err.message,
    )
  );
}
