// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { providersApi } from "@/api";

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  } as unknown as Response;
}

describe("provider model normalization", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps object model ids without stringifying them", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          test: {
            ok: true,
            models: [{ id: "openai/gpt-5" }, { name: "fallback-name" }],
          },
        }),
      ),
    );

    const result = await providersApi.test("provider-1");
    expect(result.models).toEqual(["openai/gpt-5", "fallback-name"]);
    expect(result.models).not.toContain("[object Object]");
  });

  it("keeps object model ids in discovery results", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          discovery: {
            models: [{ modelId: "deepseek-v4" }, "plain-model"],
          },
        }),
      ),
    );

    const result = await providersApi.discoverModels("provider-1");
    expect(result.models).toEqual(["deepseek-v4", "plain-model"]);
    expect(result.models).not.toContain("[object Object]");
  });
});
