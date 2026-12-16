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

describe("api.bootstrap task cap fields", () => {
  it("preserves tasksTotal/tasksTruncated from the response", async () => {
    mockBootstrap({
      ...baseBootstrap,
      tasksTotal: 6001,
      tasksTruncated: true,
    });

    const result = await api.bootstrap();

    expect(result.tasksTotal).toBe(6001);
    expect(result.tasksTruncated).toBe(true);
  });

  it("defaults missing/malformed cap fields", async () => {
    mockBootstrap(baseBootstrap);
    const missing = await api.bootstrap();
    expect(missing.tasksTotal).toBeUndefined();
    expect(missing.tasksTruncated).toBe(false);

    mockBootstrap({ ...baseBootstrap, tasksTotal: "6001", tasksTruncated: "yes" });
    const malformed = await api.bootstrap();
    expect(malformed.tasksTotal).toBeUndefined();
    expect(malformed.tasksTruncated).toBe(false);

    // Non-finite / negative / fractional totals (e.g. JSON `1e999` parses to
    // Infinity) must not reach the UI as a task count.
    for (const bad of [Number.POSITIVE_INFINITY, Number.NaN, -1, 1.5]) {
      mockBootstrap({ ...baseBootstrap, tasksTotal: bad });
      const result = await api.bootstrap();
      expect(result.tasksTotal).toBeUndefined();
    }
  });
});
