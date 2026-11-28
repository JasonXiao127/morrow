import { describe, expect, it } from "vitest";
import { canUseMcpProposals } from "@/lib/mcp";

describe("canUseMcpProposals", () => {
  it("allows the owner in owner tenancy", () => {
    expect(
      canUseMcpProposals(
        { mcpTenancy: "owner", user: { role: "owner" } },
        { role: "owner" },
      ),
    ).toBe(true);
  });

  it("denies a member in owner tenancy", () => {
    expect(
      canUseMcpProposals(
        { mcpTenancy: "owner", user: { role: "member" } },
        { role: "member" },
      ),
    ).toBe(false);
  });

  it("allows a member in per-user tenancy", () => {
    expect(
      canUseMcpProposals(
        { mcpTenancy: "per_user", user: { role: "member" } },
        { role: "member" },
      ),
    ).toBe(true);
  });

  it("denies access when bootstrap is missing", () => {
    expect(canUseMcpProposals(undefined, undefined)).toBe(false);
    expect(canUseMcpProposals(null, null)).toBe(false);
  });

  it("lets the explicit user argument override the bootstrap user", () => {
    expect(
      canUseMcpProposals(
        { mcpTenancy: "owner", user: { role: "owner" } },
        { role: "member" },
      ),
    ).toBe(false);
    expect(
      canUseMcpProposals(
        { mcpTenancy: "owner", user: { role: "member" } },
        { role: "owner" },
      ),
    ).toBe(true);
  });
});
