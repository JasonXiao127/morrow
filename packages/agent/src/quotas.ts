/**
 * Per-MCP-session quotas (plan §6).
 *
 * - 10 writes per run
 * - 20 proposal operations (including operations already pending)
 * - 30 tool calls per minute
 *
 * The tracker is in-memory by design: it is a blast-radius limiter, not an
 * audit ledger. Every write is separately recorded in `activity`.
 */
import { AgentError } from "./types.js";

export const DEFAULT_QUOTAS = {
  writesPerRun: 10,
  proposalOperations: 20,
  toolCallsPerMinute: 30,
  /** A run that never gets an explicit begin() expires after this window. */
  staleRunMs: 30 * 60 * 1000,
} as const;

interface SessionQuota {
  runStartedAt: number;
  writes: number;
  callTimes: number[];
  /** Token bucket for immediate writes: burst `writesPerRun`, 1/20s refill. */
  writeTokens: number;
  lastWriteRefillAt: number;
}

const WRITE_REFILL_MS = 20_000;

export class QuotaTracker {
  private readonly sessions = new Map<string, SessionQuota>();
  private readonly limits: {
    writesPerRun: number;
    proposalOperations: number;
    toolCallsPerMinute: number;
    staleRunMs: number;
  };

  constructor(limits: Partial<typeof DEFAULT_QUOTAS> = {}) {
    this.limits = { ...DEFAULT_QUOTAS, ...limits };
  }

  /** Called by the app when a user prompt is enqueued. */
  beginRun(sessionKey: string, now = Date.now()): void {
    this.sessions.set(sessionKey, {
      runStartedAt: now,
      writes: 0,
      callTimes: this.sessions.get(sessionKey)?.callTimes ?? [],
      writeTokens: this.limits.writesPerRun,
      lastWriteRefillAt: now,
    });
  }

  private session(sessionKey: string, now: number): SessionQuota {
    const existing = this.sessions.get(sessionKey);
    if (existing && now - existing.runStartedAt <= this.limits.staleRunMs) {
      return existing;
    }
    const fresh: SessionQuota = {
      runStartedAt: now,
      writes: 0,
      callTimes: existing?.callTimes ?? [],
      writeTokens: this.limits.writesPerRun,
      lastWriteRefillAt: now,
    };
    this.sessions.set(sessionKey, fresh);
    return fresh;
  }

  /** Throws when the per-minute tool-call budget is exhausted. */
  checkToolCall(sessionKey: string, now = Date.now()): void {
    const session = this.session(sessionKey, now);
    const cutoff = now - 60_000;
    session.callTimes = session.callTimes.filter((at) => at > cutoff);
    if (session.callTimes.length >= this.limits.toolCallsPerMinute) {
      throw new AgentError(
        "quota_tool_calls",
        `Tool-call quota exhausted (${this.limits.toolCallsPerMinute}/minute). Ask the user to retry shortly.`,
        429,
      );
    }
    session.callTimes.push(now);
  }

  private refillWrites(session: SessionQuota, now: number): void {
    const elapsed = Math.max(0, now - session.lastWriteRefillAt);
    const refill = Math.floor(elapsed / WRITE_REFILL_MS);
    if (refill > 0) {
      session.writeTokens = Math.min(
        this.limits.writesPerRun,
        session.writeTokens + refill,
      );
      session.lastWriteRefillAt += refill * WRITE_REFILL_MS;
    }
  }

  /**
   * Reserve one immediate write from a token bucket: burst `writesPerRun`,
   * refilling one token every 20 seconds. A retry that succeeds through
   * idempotency never reaches this check.
   */
  checkWrite(sessionKey: string, now = Date.now()): void {
    if (!this.tryReserveWrites(sessionKey, 1, now)) {
      throw new AgentError(
        "quota_writes",
        `Write quota exhausted (burst ${this.limits.writesPerRun}, refill 1/20s). Use morrow_propose_changes for structural changes.`,
        429,
      );
    }
  }

  /**
   * All-or-nothing reservation of `count` immediate writes (one per task
   * write in a batch). Returns false without consuming any token when the
   * bucket cannot cover the whole batch, so callers can degrade to a
   * pending proposal instead of partially applying.
   */
  tryReserveWrites(
    sessionKey: string,
    count: number,
    now = Date.now(),
  ): boolean {
    if (!Number.isInteger(count) || count < 0) return false;
    if (count === 0) return true;
    const session = this.session(sessionKey, now);
    this.refillWrites(session, now);
    if (session.writeTokens < count) return false;
    session.writeTokens -= count;
    session.writes += count;
    return true;
  }

  /**
   * Validate a proposal's operation count against both this request and the
   * operations already pending for the same conversation.
   */
  checkProposalOps(
    sessionKey: string,
    requested: number,
    alreadyPending: number,
    now = Date.now(),
  ): void {
    const session = this.session(sessionKey, now);
    if (!Number.isInteger(requested) || requested < 1) {
      throw new AgentError("quota_proposal", "A proposal needs at least one operation.", 400);
    }
    if (
      requested > this.limits.proposalOperations ||
      alreadyPending + requested > this.limits.proposalOperations
    ) {
      throw new AgentError(
        "quota_proposal",
        `Proposal quota exhausted (${this.limits.proposalOperations} operations, pending proposals included). Apply or dismiss pending proposals first.`,
        429,
      );
    }
    void session;
  }

  snapshot(sessionKey: string): {
    writes: number;
    toolCallsLastMinute: number;
  } {
    const session = this.sessions.get(sessionKey);
    const cutoff = Date.now() - 60_000;
    return {
      writes: session?.writes ?? 0,
      toolCallsLastMinute:
        session?.callTimes.filter((at) => at > cutoff).length ?? 0,
    };
  }

  reset(sessionKey?: string): void {
    if (sessionKey) this.sessions.delete(sessionKey);
    else this.sessions.clear();
  }
}

/** Process-wide tracker used by MCP and the proposal routes. */
export const quotas = new QuotaTracker();
