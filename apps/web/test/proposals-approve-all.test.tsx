// @vitest-environment jsdom
/**
 * Approve-all continuation: `useApproveAllProposals` applies each pending
 * proposal through its own atomic apply and must keep going when one fails.
 * A failure in the middle of the batch must neither abort the remaining
 * proposals nor be swallowed silently.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Proposal } from "@/api";

const mocks = vi.hoisted(() => ({
  apply: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    proposalsApi: {
      ...actual.proposalsApi,
      apply: mocks.apply,
    },
  };
});

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  }),
}));

import { ApiError } from "@/api";
import { proposalKeys, useApproveAllProposals } from "@/lib/proposals";

function makeProposal(id: string): Proposal {
  return {
    id,
    conversationId: "conv-1",
    summary: `Proposal ${id}`,
    operations: [],
    baseRev: 7,
    payloadHash: `hash-${id}`,
    expiresAt: "2026-11-15T00:00:00.000Z",
    status: "pending",
    appliedRev: null,
    appliedActivityId: null,
    createdAt: "2026-11-14T00:00:00.000Z",
    updatedAt: "2026-11-14T00:00:00.000Z",
    rev: 1,
    preview: [],
  };
}

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
}

function renderApproveAll() {
  const client = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
  const hook = renderHook(() => useApproveAllProposals(), {
    wrapper: makeWrapper(client),
  });
  return { ...hook, client };
}

describe("useApproveAllProposals failure continuation", () => {
  beforeEach(() => {
    mocks.apply.mockReset();
    mocks.toastSuccess.mockReset();
    mocks.toastError.mockReset();
  });

  it("still attempts item 3 when item 2 of 3 fails, and records the failure", async () => {
    const [p1, p2, p3] = [makeProposal("p1"), makeProposal("p2"), makeProposal("p3")];
    mocks.apply.mockImplementation(async (id: string) => {
      if (id === "p2") {
        throw new ApiError(409, { detail: "Proposal expired." } as never, "Conflict");
      }
      return { applied: id === "p1" ? 2 : 1 };
    });

    const { result } = renderApproveAll();
    let outcome: Awaited<ReturnType<typeof result.current.mutateAsync>>;
    await act(async () => {
      outcome = await result.current.mutateAsync([p1!, p2!, p3!]);
    });

    // Every proposal was attempted, in order, each with its own hash/baseRev.
    expect(mocks.apply.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      "p1",
      "p2",
      "p3",
    ]);
    expect(mocks.apply.mock.calls[1]?.[1]).toEqual({
      payloadHash: "hash-p2",
      baseRev: 7,
    });

    expect(outcome!.appliedIds).toEqual(["p1", "p3"]);
    expect(outcome!.appliedCount).toBe(2);
    expect(outcome!.appliedChanges).toBe(3);
    expect(outcome!.failed).toHaveLength(1);
    expect(outcome!.failed[0]?.proposal.id).toBe("p2");
    expect(outcome!.failed[0]?.message).toContain("Proposal expired");
    expect(mocks.toastSuccess).toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalled();
  });

  it("attempts every proposal when all fail and records each failure", async () => {
    const proposals = [makeProposal("p1"), makeProposal("p2"), makeProposal("p3")];
    mocks.apply.mockRejectedValue(new Error("server unavailable"));

    const { result } = renderApproveAll();
    let outcome: Awaited<ReturnType<typeof result.current.mutateAsync>>;
    await act(async () => {
      outcome = await result.current.mutateAsync(proposals);
    });

    expect(mocks.apply).toHaveBeenCalledTimes(3);
    expect(outcome!.appliedIds).toEqual([]);
    expect(outcome!.appliedCount).toBe(0);
    expect(outcome!.appliedChanges).toBe(0);
    expect(outcome!.failed.map((f) => f.proposal.id)).toEqual(["p1", "p2", "p3"]);
    expect(outcome!.failed.every((f) => f.message.includes("server unavailable"))).toBe(
      true,
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalled();
  });

  it("applies every proposal and reports no failures when all pass", async () => {
    const proposals = [makeProposal("p1"), makeProposal("p2"), makeProposal("p3")];
    mocks.apply.mockResolvedValue({ applied: 2 });

    const { result } = renderApproveAll();
    let outcome: Awaited<ReturnType<typeof result.current.mutateAsync>>;
    await act(async () => {
      outcome = await result.current.mutateAsync(proposals);
    });

    expect(mocks.apply).toHaveBeenCalledTimes(3);
    expect(outcome!.appliedIds).toEqual(["p1", "p2", "p3"]);
    expect(outcome!.appliedCount).toBe(3);
    expect(outcome!.appliedChanges).toBe(6);
    expect(outcome!.failed).toEqual([]);
    expect(mocks.toastSuccess).toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("invalidates cached proposal detail queries for every applied proposal", async () => {
    const [p1, p2] = [makeProposal("p1"), makeProposal("p2")];
    mocks.apply.mockResolvedValue({ applied: 1 });
    const { result, client } = renderApproveAll();
    client.setQueryData(proposalKeys.detail("p1"), p1);
    client.setQueryData(proposalKeys.detail("p2"), p2);
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    await act(async () => {
      await result.current.mutateAsync([p1!, p2!]);
    });

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: proposalKeys.detail("p1"),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: proposalKeys.detail("p2"),
    });
    expect(client.getQueryState(proposalKeys.detail("p1"))?.isInvalidated).toBe(
      true,
    );
    expect(client.getQueryState(proposalKeys.detail("p2"))?.isInvalidated).toBe(
      true,
    );
  });
});
