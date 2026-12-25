import { describe, expect, it } from "vitest";
import {
  clearHermesThread,
  HERMES_THREAD_STORAGE_KEY,
  loadHermesThread,
  saveHermesThread,
  type HermesFailedAsk,
  type HermesThreadSnapshot,
} from "@/lib/hermes-thread";
import { MemoryStorage } from "./helpers.js";

const SNAPSHOT: HermesThreadSnapshot = {
  turns: [
    { role: "user" as const, text: "Plan my day" },
    { role: "assistant" as const, text: "Here is the plan." },
  ],
  exchange: {
    prompt: "Plan my day",
    reply: "Here is the plan.",
    proposalId: "prop-1",
  },
  failedAsk: null,
};

const EMPTY_LOADED = {
  turns: [],
  exchange: null,
  failedAsk: null,
};

const FAILED_ASK: HermesFailedAsk = {
  prompt: "Plan tomorrow",
  priorTurns: [
    { role: "user", text: "Plan my day" },
    { role: "assistant", text: "Here is the plan." },
  ],
  message: "Hermes is unavailable right now.",
};

describe("Hermes session thread storage", () => {
  it("round-trips the thread for the same user within the tab session", () => {
    const storage = new MemoryStorage();
    saveHermesThread("user-1", SNAPSHOT, storage);

    const restored = loadHermesThread("user-1", storage);
    expect(restored).toEqual(SNAPSHOT);
    expect(restored.failedAsk).toBeNull();
    expect(storage.getItem(HERMES_THREAD_STORAGE_KEY)).not.toBeNull();
  });

  it("round-trips a failed ask with an error message", () => {
    const storage = new MemoryStorage();
    const snapshot: HermesThreadSnapshot = {
      turns: [{ role: "user", text: FAILED_ASK.prompt }],
      exchange: null,
      failedAsk: FAILED_ASK,
    };
    saveHermesThread("user-1", snapshot, storage);

    expect(loadHermesThread("user-1", storage)).toEqual(snapshot);
    expect(storage.getItem(HERMES_THREAD_STORAGE_KEY)).not.toBeNull();
  });

  it("round-trips a stopped ask with a null message", () => {
    const storage = new MemoryStorage();
    const snapshot: HermesThreadSnapshot = {
      turns: [],
      exchange: null,
      failedAsk: { ...FAILED_ASK, message: null },
    };
    saveHermesThread("user-1", snapshot, storage);

    const restored = loadHermesThread("user-1", storage);
    expect(restored).toEqual(snapshot);
    expect(restored.failedAsk).toEqual({ ...FAILED_ASK, message: null });
  });

  it("persists a failed ask even when turns and exchange are empty", () => {
    const storage = new MemoryStorage();
    const snapshot: HermesThreadSnapshot = {
      turns: [],
      exchange: null,
      failedAsk: FAILED_ASK,
    };
    saveHermesThread("user-1", snapshot, storage);

    expect(storage.getItem(HERMES_THREAD_STORAGE_KEY)).not.toBeNull();
    expect(loadHermesThread("user-1", storage)).toEqual(snapshot);
  });

  it("loads a legacy payload without failedAsk as null", () => {
    const storage = new MemoryStorage();
    storage.setItem(
      HERMES_THREAD_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        userId: "user-1",
        turns: SNAPSHOT.turns,
        exchange: SNAPSHOT.exchange,
      }),
    );

    expect(loadHermesThread("user-1", storage)).toEqual({
      turns: SNAPSHOT.turns,
      exchange: SNAPSHOT.exchange,
      failedAsk: null,
    });
    expect(storage.getItem(HERMES_THREAD_STORAGE_KEY)).not.toBeNull();
  });

  it("discards a thread owned by another account", () => {
    const storage = new MemoryStorage();
    saveHermesThread("user-1", SNAPSHOT, storage);

    expect(loadHermesThread("user-2", storage)).toEqual(EMPTY_LOADED);
    expect(storage.getItem(HERMES_THREAD_STORAGE_KEY)).toBeNull();
  });

  it("discards malformed, wrong-version, and invalid-turn payloads", () => {
    for (const raw of [
      "not-json",
      "[]",
      JSON.stringify({ version: 2, userId: "user-1", turns: [], exchange: null }),
      JSON.stringify({
        version: 1,
        userId: "user-1",
        turns: [{ role: "system", text: "nope" }],
        exchange: null,
      }),
      JSON.stringify({
        version: 1,
        userId: "user-1",
        turns: [],
        exchange: { prompt: "q", reply: "a", proposalId: 7 },
      }),
    ]) {
      const storage = new MemoryStorage();
      storage.setItem(HERMES_THREAD_STORAGE_KEY, raw);
      expect(loadHermesThread("user-1", storage), raw).toEqual(EMPTY_LOADED);
      expect(storage.getItem(HERMES_THREAD_STORAGE_KEY)).toBeNull();
    }
  });

  it("discards malformed failedAsk payloads and removes storage", () => {
    const base = {
      version: 1,
      userId: "user-1",
      turns: SNAPSHOT.turns,
      exchange: SNAPSHOT.exchange,
    };
    const malformed = [
      "nope",
      [],
      { ...FAILED_ASK, prompt: "" },
      { ...FAILED_ASK, prompt: "   " },
      { ...FAILED_ASK, prompt: "x".repeat(4001) },
      { ...FAILED_ASK, priorTurns: "not-an-array" },
      {
        ...FAILED_ASK,
        priorTurns: [{ role: "system", text: "nope" }],
      },
      { ...FAILED_ASK, message: 42 },
      { ...FAILED_ASK, message: "x".repeat(2001) },
      { prompt: FAILED_ASK.prompt, priorTurns: FAILED_ASK.priorTurns },
    ];
    for (const failedAsk of malformed) {
      const storage = new MemoryStorage();
      const raw = JSON.stringify({ ...base, failedAsk });
      storage.setItem(HERMES_THREAD_STORAGE_KEY, raw);
      expect(loadHermesThread("user-1", storage), raw).toEqual(EMPTY_LOADED);
      expect(storage.getItem(HERMES_THREAD_STORAGE_KEY)).toBeNull();
    }
  });

  it("removes storage when saving an empty thread and on explicit clear", () => {
    const storage = new MemoryStorage();
    saveHermesThread("user-1", SNAPSHOT, storage);
    saveHermesThread("user-1", { turns: [], exchange: null }, storage);
    expect(storage.getItem(HERMES_THREAD_STORAGE_KEY)).toBeNull();

    saveHermesThread("user-1", SNAPSHOT, storage);
    clearHermesThread(storage);
    expect(storage.getItem(HERMES_THREAD_STORAGE_KEY)).toBeNull();
  });

  it("does not persist without an authenticated user id", () => {
    const storage = new MemoryStorage();
    saveHermesThread(null, SNAPSHOT, storage);
    expect(storage.getItem(HERMES_THREAD_STORAGE_KEY)).toBeNull();
    expect(loadHermesThread(null, storage)).toEqual(EMPTY_LOADED);
  });
});
