/**
 * Hermes proposal push notifications (server side).
 *
 * Fired (fire-and-forget) when Hermes creates a proposal that stays
 * `pending` review: the MCP `morrow_propose_changes` tool and the in-app
 * pocket (`/api/hermes/ask` + `/api/hermes/ask/stream`). Auto-applied
 * batches, plan-my-day proposals, and reply-only pocket answers never
 * reach this helper's send path — the pending re-check below is the last
 * line of defence, so a proposal that was applied/dismissed/expired
 * between creation and notification stays silent.
 *
 * Privacy: the payload is intentionally content-free. It carries no
 * proposal summary, task title, or operation detail — only a fixed title
 * (with the pending count), a fixed body, and a deep link carrying the
 * proposal id. The recipient is always the proposal row's own `user_id`;
 * no caller-supplied user is ever honoured, so one account's proposal can
 * never push another account's devices.
 *
 * Idempotency: `deliveryId` is deterministically `proposal:<id>`, so the
 * service worker dedupes a repeated send for the same proposal (an MCP
 * client retry, a pocket retry) by delivery id even if the transport sees
 * the payload twice. Proposals created in the same 15-minute bucket share
 * one push `Topic`/`tag` per user, so a burst coalesces into a single
 * notification instead of stacking.
 */
import type { BetterDb } from "@morrow/db";
import { recordActivity } from "@morrow/domain";
import { isValidTimeZone, newId, toUtcIso } from "@morrow/shared";
import { readHermesSettings } from "./hermes.js";
import { sendDirectNotificationTargets } from "./notifications.js";
import {
  batchBucket,
  pushTopic,
  sendDirectPush,
  type DirectPushResult,
  type PushSendOptions,
} from "./push.js";
import { isQuietHoursAt, readQuietHours } from "./scheduler.js";

/** Proposals expire after 24h (packages/agent `proposalExpiry`); retain a push no longer. */
export const PROPOSAL_PUSH_TTL_SECONDS = 86_400;

export interface HermesNotifyResult extends DirectPushResult {
  proposalId: string;
  skippedReason?:
    | "proposal_not_found"
    | "not_pending"
    | "no_recipient"
    | "notifications_disabled"
    | "quiet_hours";
}

export type HermesNotifyOptions = PushSendOptions;

/**
 * Process-wide defaults for callers that cannot take per-call options (the
 * pocket routes are registered by `buildApp` without a DI seam). Production
 * never sets this; tests inject a fake transport/config/clock through it
 * and clear it afterwards. Explicit per-call options win over these.
 */
let notifyDefaults: HermesNotifyOptions | null = null;

export function setHermesNotifyDefaultsForTests(
  options: HermesNotifyOptions | null,
): void {
  notifyDefaults = options;
}

function mergeNotifyOptions(
  options: HermesNotifyOptions,
): HermesNotifyOptions {
  const merged: HermesNotifyOptions = { ...(notifyDefaults ?? {}) };
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

function skipped(
  proposalId: string,
  reason: NonNullable<HermesNotifyResult["skippedReason"]>,
): HermesNotifyResult {
  return {
    proposalId,
    sent: 0,
    failed: 0,
    disabled: 0,
    skipped: true,
    skippedReason: reason,
  };
}

/**
 * Best-effort `proposal.notified` audit row mirroring `recordBriefActivity`
 * in digests.ts (actor `scheduler`, counts in `after`). `activity` has no
 * entity-type enum/check constraint, so `proposal` is a valid entity type
 * alongside `brief`/`push_subscription`. The row deliberately carries only
 * counts — never the proposal summary or any task title.
 */
function recordNotifyActivity(
  db: BetterDb,
  proposalId: string,
  userId: string,
  result: DirectPushResult,
  now: Date,
): void {
  try {
    recordActivity(db, {
      batchId: newId(),
      actor: "scheduler",
      actorId: userId,
      userId,
      action: "proposal.notified",
      entityType: "proposal",
      entityId: proposalId,
      after: {
        sent: result.sent,
        failed: result.failed,
        disabled: result.disabled,
      },
      summary:
        result.sent > 0
          ? `Hermes proposal notification sent (${result.sent} ${result.sent === 1 ? "notification" : "notifications"})`
          : "Hermes proposal notification not sent",
      createdAt: toUtcIso(now),
    });
  } catch {
    // Best-effort audit; the push attempt already happened.
  }
}

/**
 * Notify `proposal.user_id`'s devices that a Hermes proposal is waiting.
 * Never throws: every failure path returns a `skipped`/zero-count result
 * (and logs through `options.logger` when one is supplied), because
 * callers fire-and-forget this after the proposal already exists — a push
 * outage must never fail the MCP tool call or the pocket reply.
 */
export async function notifyProposalCreated(
  db: BetterDb,
  proposalId: string,
  options: HermesNotifyOptions = {},
): Promise<HermesNotifyResult> {
  const opts = mergeNotifyOptions(options);
  const now = opts.now ?? new Date();
  try {
    const proposal = db
      .prepare(
        `SELECT id, user_id, status FROM proposals
          WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(proposalId) as
        | { id: string; user_id: string | null; status: string }
        | undefined;
    if (!proposal) return skipped(proposalId, "proposal_not_found");
    if (proposal.status !== "pending") {
      return skipped(proposalId, "not_pending");
    }
    const userId = proposal.user_id;
    if (!userId) return skipped(proposalId, "no_recipient");

    // Effective-default ON: only an explicitly stored `false` disables.
    if (readHermesSettings(db).hermesNotifyProposals === false) {
      return skipped(proposalId, "notifications_disabled");
    }

    // Quiet hours use the recipient's own timezone and there is no urgent
    // bypass for proposals: inside the window the push is dropped, not
    // deferred (the proposal itself waits in the review queue regardless).
    const quiet = readQuietHours(db);
    if (quiet) {
      const user = db
        .prepare(
          "SELECT timezone FROM users WHERE id = ? AND deleted_at IS NULL",
        )
        .get(userId) as { timezone: string | null } | undefined;
      const timezone =
        user?.timezone && isValidTimeZone(user.timezone)
          ? user.timezone
          : "UTC";
      if (isQuietHoursAt(now, timezone, quiet)) {
        return skipped(proposalId, "quiet_hours");
      }
    }

    const pendingRow = db
      .prepare(
        `SELECT COUNT(*) AS n FROM proposals
          WHERE user_id = ? AND status = 'pending' AND deleted_at IS NULL`,
      )
      .get(userId) as { n: number };
    const pendingCount = Number(pendingRow?.n ?? 0);
    const title =
      pendingCount > 1
        ? `${pendingCount} Hermes proposals waiting`
        : "Hermes proposal waiting";
    const topic = pushTopic("proposal", userId, batchBucket(now));

    // `sendDirectPush` resolves the recipient's enabled subscriptions from
    // `user_id` itself (the existing push-subscription query path) and
    // returns `skipped` cleanly when VAPID is unconfigured or the user has
    // no devices — the transport is never touched in those cases.
    const proposalUrl = `/today?review=${encodeURIComponent(proposalId)}`;
    const push = await sendDirectPush(
      db,
      userId,
      {
        title,
        body: "Tap to review in Morrow.",
        url: proposalUrl,
        taskId: null,
        deliveryId: `proposal:${proposalId}`,
        tag: topic,
        kind: "proposal",
      },
      {
        ...opts,
        topic,
        ttl: PROPOSAL_PUSH_TTL_SECONDS,
        urgency: "normal",
        now,
      },
    );
    const external = await sendDirectNotificationTargets(
      db,
      userId,
      {
        kind: "proposal",
        title,
        body: "Tap to review in Morrow.",
        url: proposalUrl,
        priority: 1,
        deliveryId: `proposal:${proposalId}`,
        tag: topic,
        taskId: null,
      },
      { ...(opts.notification ?? {}), now },
    );
    const result: DirectPushResult = {
      sent: push.sent + external.sent,
      failed: push.failed + external.failed,
      disabled: push.disabled + external.disabled,
      skipped: push.skipped && external.skipped,
    };
    recordNotifyActivity(db, proposalId, userId, result, now);
    return { proposalId, ...result };
  } catch (error) {
    try {
      opts.logger?.warn(
        { err: error, proposalId },
        "hermes proposal notification failed",
      );
    } catch {
      // Logging must never turn a swallowed notification failure into a throw.
    }
    return {
      proposalId,
      sent: 0,
      failed: 0,
      disabled: 0,
      skipped: true,
    };
  }
}
