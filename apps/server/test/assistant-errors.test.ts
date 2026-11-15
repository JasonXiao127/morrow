import { openDatabase } from "@morrow/db";
import { describe, expect, it } from "vitest";
import { mapOpenCodeEvent, TaskStore } from "@morrow/agent";
import { AssistantService } from "../src/assistant.js";

function seedUser(sqlite: ReturnType<typeof openDatabase>["sqlite"]): TaskStore {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at) VALUES ('u1','owner','h','UTC',1,?,?)",
    )
    .run(now, now);
  return new TaskStore(sqlite as never);
}

describe("assistant run error persistence (harness step 1)", () => {
  it("persists a provider 429 and clears it on success", () => {
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    try {
      const store = seedUser(sqlite);
      const conv = store.createConversation("t");
      expect(store.getConversation(conv.id)?.lastError).toBeNull();

      const event = mapOpenCodeEvent({
        type: "session.execution.failed",
        data: {
          sessionID: "ses_1",
          error: {
            type: "provider.free-limit",
            message: "Free usage limit reached. Connect a provider or switch models.",
            status: 429,
          },
        },
      });
      expect(event?.data["code"]).toBe("provider.free-limit");
      store.setConversationError(conv.id, {
        code: typeof event?.data["code"] === "string" ? event.data["code"] : null,
        message: String(event?.data["message"]),
      });

      const failed = store.getConversation(conv.id);
      expect(failed?.lastError?.message).toContain("Free usage limit");
      expect(failed?.lastError?.code).toBe("provider.free-limit");
      expect(failed?.lastError?.at).toBeTruthy();

      store.clearConversationError(conv.id);
      expect(store.getConversation(conv.id)?.lastError).toBeNull();
    } finally {
      close();
    }
  });
});

/**
 * One run per conversation (E2). Two concurrent prompts used to overwrite
 * `activeRuns` and interleave `drafts`, so the second reply was attributed to
 * the wrong run. The guard runs before any runtime work, so it holds even with
 * the sidecar unavailable.
 */
describe("assistant run guard", () => {
  it("rejects a second prompt while a run is active", async () => {
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    try {
      seedUser(sqlite);
      const service = new AssistantService({
        db: sqlite as never,
        logger: {
          info: () => {},
          warn: () => {},
          error: () => {},
          debug: () => {},
        } as never,
      });
      const internals = service as unknown as {
        activeRuns: Map<string, unknown>;
        startingPrompts: Set<string>;
      };
      internals.activeRuns.set("conv-1", {
        runId: "run_1",
        sessionId: "ses_1",
        startedAt: Date.now(),
      });

      await expect(service.sendPrompt("conv-1", "hello")).rejects.toMatchObject({
        code: "run_in_progress",
        status: 409,
      });
      service.close();
    } finally {
      close();
    }
  });

  it("rejects a second prompt while the first is still starting", async () => {
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    try {
      seedUser(sqlite);
      const service = new AssistantService({
        db: sqlite as never,
        logger: {
          info: () => {},
          warn: () => {},
          error: () => {},
          debug: () => {},
        } as never,
      });
      const internals = service as unknown as {
        startingPrompts: Set<string>;
      };
      // The window between the check and the first await: two requests can both
      // arrive before `activeRuns` is populated.
      internals.startingPrompts.add("conv-2");

      await expect(service.sendPrompt("conv-2", "hello")).rejects.toMatchObject({
        code: "run_in_progress",
      });
      service.close();
    } finally {
      close();
    }
  });
});
