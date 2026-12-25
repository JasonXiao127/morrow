import type { HermesTurn } from "./hermes";
import { resetActiveHermesAsk } from "./hermes-active";

/**
 * Session-scoped client storage for the in-app Hermes pocket thread.
 *
 * The server remains stateless (`POST /api/hermes/ask` stores nothing), but
 * the browser keeps the current tab session's thread in `sessionStorage` so
 * closing the rail, switching panels, or reloading does not erase the chat.
 * It is deliberately NOT `localStorage`: a new tab/browser session starts
 * empty, and explicit sign-out, fresh login, session expiry, or a workspace
 * restore clears the key. The stored payload also carries the owner user id,
 * and a mismatch is discarded (never displayed or sent as context).
 */
export const HERMES_THREAD_STORAGE_KEY = "morrow.hermes.thread.v1";
export const HERMES_THREAD_STORAGE_VERSION = 1;

export interface HermesExchange {
  prompt: string;
  reply: string;
  proposalId: string | null;
}

export interface HermesFailedAsk {
  prompt: string;
  priorTurns: HermesTurn[];
  message: string | null;
}

export interface HermesThreadSnapshot {
  turns: HermesTurn[];
  exchange: HermesExchange | null;
  failedAsk?: HermesFailedAsk | null;
}

export interface LoadedHermesThreadSnapshot {
  turns: HermesTurn[];
  exchange: HermesExchange | null;
  failedAsk: HermesFailedAsk | null;
}

interface StoredHermesThread extends LoadedHermesThreadSnapshot {
  version: number;
  userId: string;
}

export const EMPTY_HERMES_THREAD: LoadedHermesThreadSnapshot = {
  turns: [],
  exchange: null,
  failedAsk: null,
};

function defaultSessionStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function isValidTurn(value: unknown): value is HermesTurn {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const row = value as Record<string, unknown>;
  return (
    (row.role === "user" || row.role === "assistant") &&
    typeof row.text === "string" &&
    row.text.trim().length > 0 &&
    row.text.length <= 8000
  );
}

function isValidExchange(value: unknown): value is HermesExchange {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const row = value as Record<string, unknown>;
  return (
    typeof row.prompt === "string" &&
    row.prompt.trim().length > 0 &&
    row.prompt.length <= 4000 &&
    typeof row.reply === "string" &&
    row.reply.trim().length > 0 &&
    row.reply.length <= 8000 &&
    (row.proposalId === null || typeof row.proposalId === "string")
  );
}

function isValidFailedAsk(value: unknown): value is HermesFailedAsk {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const row = value as Record<string, unknown>;
  return (
    typeof row.prompt === "string" &&
    row.prompt.trim().length > 0 &&
    row.prompt.length <= 4000 &&
    Array.isArray(row.priorTurns) &&
    row.priorTurns.every(isValidTurn) &&
    (row.message === null ||
      (typeof row.message === "string" && row.message.length <= 2000))
  );
}

function removeKey(storage: Storage): void {
  try {
    storage.removeItem(HERMES_THREAD_STORAGE_KEY);
  } catch {
    // Storage can be unavailable; nothing else to clear.
  }
}

/**
 * Load the current tab session's Hermes thread for `userId`, or an empty
 * snapshot when absent, malformed, or owned/written by another session state.
 */
export function loadHermesThread(
  userId: string | null,
  storage: Storage | null = defaultSessionStorage(),
): LoadedHermesThreadSnapshot {
  if (!userId || !storage) {
    return { turns: [], exchange: null, failedAsk: null };
  }
  let raw: string | null = null;
  try {
    raw = storage.getItem(HERMES_THREAD_STORAGE_KEY);
  } catch {
    return { turns: [], exchange: null, failedAsk: null };
  }
  if (!raw) return { turns: [], exchange: null, failedAsk: null };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      removeKey(storage);
      return { turns: [], exchange: null, failedAsk: null };
    }
    const row = parsed as Partial<StoredHermesThread>;
    if (
      row.version !== HERMES_THREAD_STORAGE_VERSION ||
      row.userId !== userId ||
      !Array.isArray(row.turns) ||
      !row.turns.every(isValidTurn)
    ) {
      removeKey(storage);
      return { turns: [], exchange: null, failedAsk: null };
    }
    const exchange = row.exchange ?? null;
    if (exchange !== null && !isValidExchange(exchange)) {
      removeKey(storage);
      return { turns: [], exchange: null, failedAsk: null };
    }
    const storedFailedAsk: unknown = row.failedAsk;
    if (
      storedFailedAsk !== undefined &&
      storedFailedAsk !== null &&
      !isValidFailedAsk(storedFailedAsk)
    ) {
      removeKey(storage);
      return { turns: [], exchange: null, failedAsk: null };
    }
    return {
      turns: row.turns.map((turn) => ({ role: turn.role, text: turn.text })),
      exchange: exchange
        ? {
            prompt: exchange.prompt,
            reply: exchange.reply,
            proposalId: exchange.proposalId,
          }
        : null,
      failedAsk: isValidFailedAsk(storedFailedAsk)
        ? {
            prompt: storedFailedAsk.prompt,
            priorTurns: storedFailedAsk.priorTurns.map((turn) => ({
              role: turn.role,
              text: turn.text,
            })),
            message: storedFailedAsk.message,
          }
        : null,
    };
  } catch {
    removeKey(storage);
    return { turns: [], exchange: null, failedAsk: null };
  }
}

/**
 * Persist the thread for the current tab session. An empty thread removes the
 * key so clearing the chat leaves no stale history behind.
 */
export function saveHermesThread(
  userId: string | null,
  snapshot: HermesThreadSnapshot,
  storage: Storage | null = defaultSessionStorage(),
): void {
  if (!storage) return;
  const failedAsk = snapshot.failedAsk ?? null;
  if (
    !userId ||
    (snapshot.turns.length === 0 &&
      snapshot.exchange === null &&
      !failedAsk)
  ) {
    removeKey(storage);
    return;
  }
  try {
    const payload: StoredHermesThread = {
      version: HERMES_THREAD_STORAGE_VERSION,
      userId,
      turns: snapshot.turns,
      exchange: snapshot.exchange,
      failedAsk: failedAsk
        ? {
            prompt: failedAsk.prompt,
            priorTurns: failedAsk.priorTurns.map((turn) => ({
              role: turn.role,
              text: turn.text,
            })),
            message: failedAsk.message,
          }
        : null,
    };
    storage.setItem(HERMES_THREAD_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Quota/disabled storage: the in-memory thread still works.
  }
}

export function clearHermesThread(storage?: Storage | null): void {
  const omitted = storage === undefined;
  let target: Storage | null;
  let usesDefault = omitted;
  if (omitted) {
    target = defaultSessionStorage();
  } else {
    target = storage;
    if (target) {
      try {
        usesDefault =
          typeof window !== "undefined" && target === window.sessionStorage;
      } catch {
        usesDefault = false;
      }
    }
  }
  // Clearing the real browser session thread must also kill any in-flight ask
  // so a late reply can never write the cleared thread back. Mock-storage
  // callers must not disturb unrelated active asks.
  if (usesDefault) resetActiveHermesAsk();
  if (target) removeKey(target);
}
