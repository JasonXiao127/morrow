import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api";

function bootstrapResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function mockBootstrap(body: unknown) {
  const fetchMock = vi.fn().mockResolvedValue(bootstrapResponse(body));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const baseBootstrap = {
  user: { id: "user-1", role: "member", timezone: "UTC" },
  lists: [],
  tasks: [],
  settings: {},
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("api.bootstrap mcp tenancy", () => {
  it("preserves per_user from the response", async () => {
    const fetchMock = mockBootstrap({
      ...baseBootstrap,
      mcpTenancy: "per_user",
    });

    const result = await api.bootstrap();

    expect(result.mcpTenancy).toBe("per_user");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/bootstrap",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("defaults a missing value to owner", async () => {
    mockBootstrap(baseBootstrap);

    const result = await api.bootstrap();

    expect(result.mcpTenancy).toBe("owner");
  });

  it("defaults a malformed value to owner", async () => {
    mockBootstrap({ ...baseBootstrap, mcpTenancy: "workspace" });

    const result = await api.bootstrap();

    expect(result.mcpTenancy).toBe("owner");
  });
});
