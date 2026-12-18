/**
 * Proposal inbox hooks. The in-app chat is gone (ADR-02); this module keeps
 * the deterministic plan, proposal review, apply/dismiss/undo, and the shared
 * query keys. Hermes sends `${APP_URL}/?review=<id>` links for approval.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ApiError, apiErrorMessage, proposalsApi, type Proposal } from "@/api";
import { invalidateTaskQueries } from "./query";

export const proposalKeys = {
  list: (status: string) => ["proposals", status] as const,
  detail: (id: string) => ["proposal", id] as const,
  all: ["proposals"] as const,
};

/**
 * Offline reads: when a persisted/live copy exists, a failed refetch (e.g.
 * offline) must not replace it with an error state — the page renders the
 * last-known proposals and the offline banner carries the explanation.
 * Masking is limited to queries that actually hold data, so a genuine
 * first-load failure with nothing cached still surfaces its error.
 */
function maskErrorWhenDataPresent<T extends { data: unknown; isError: boolean }>(
  query: T,
): T {
  if (query.data === undefined || !query.isError) return query;
  return {
    ...query,
    isError: false,
    error: null,
    status: "success",
  } as T;
}

export function useProposals(status = "pending", enabled = true) {
  const query = useQuery({
    queryKey: proposalKeys.list(status),
    queryFn: () => proposalsApi.list({ status, limit: 50 }),
    staleTime: 10_000,
    // A restored IndexedDB copy can look fresh within staleTime even when
    // Hermes/plan-my-day created a proposal out of band; opening the inbox or
    // Today must still check the server (offline failures are masked below).
    refetchOnMount: "always",
    refetchInterval: 30_000,
    retry: false,
    // Proposals are owner-only by default; members must not fire a guaranteed
    // 403 on every Today load. Per-user mode enables the member's own inbox.
    enabled,
  });
  return maskErrorWhenDataPresent(query);
}

export function usePendingProposals(enabled = true) {
  return useProposals("pending", enabled);
}

export function useProposal(id: string | null | undefined, enabled = true) {
  const query = useQuery({
    queryKey: proposalKeys.detail(id ?? ""),
    queryFn: () => proposalsApi.get(id as string),
    staleTime: 10_000,
    refetchOnMount: "always",
    retry: false,
    enabled: Boolean(id) && enabled,
  });
  return maskErrorWhenDataPresent(query);
}

export function useApplyProposal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      proposal,
      operations,
      selectedIndices,
      payloadHash,
      overrides,
    }: {
      proposal: Proposal;
      operations?: number[];
      selectedIndices?: number[];
      payloadHash?: string;
      overrides?: Record<
        number,
        {
          listId?: string | null;
          dueDate?: string | null;
          remindTime?: string | null;
        }
      >;
    }) =>
      proposalsApi.apply(proposal.id, {
        operations,
        selectedIndices,
        payloadHash,
        overrides,
        baseRev: proposal.baseRev ?? undefined,
      }),
    onSuccess: async (result, { proposal }) => {
      await Promise.all([
        invalidateTaskQueries(queryClient),
        queryClient.invalidateQueries({ queryKey: proposalKeys.all }),
        queryClient.invalidateQueries({
          queryKey: proposalKeys.detail(proposal.id),
        }),
      ]);
      toast.success(
        result.applied === 1
          ? "Applied 1 change."
          : `Applied ${result.applied} changes.`,
        {
          duration: 8_000,
          action: {
            label: "Undo",
            onClick: () => {
              void (async () => {
                try {
                  await proposalsApi.undo(proposal.id);
                  await Promise.all([
                    invalidateTaskQueries(queryClient),
                    queryClient.invalidateQueries({ queryKey: proposalKeys.all }),
                    queryClient.invalidateQueries({
                      queryKey: proposalKeys.detail(proposal.id),
                    }),
                  ]);
                  toast.success("Undone.");
                } catch (error) {
                  if (
                    error instanceof ApiError &&
                    error.status === 409 &&
                    error.code === "undo_conflict"
                  ) {
                    const raw = error.problem?.["modifiedTitles"];
                    const titles = Array.isArray(raw)
                      ? raw.filter((entry): entry is string => typeof entry === "string")
                      : [];
                    toast.error("Some items changed after this was applied.", {
                      description:
                        titles.length > 0
                          ? titles.join(", ")
                          : "Undo anyway will overwrite the newer edits.",
                      action: {
                        label: "Undo anyway",
                        onClick: () => {
                          void (async () => {
                            try {
                              await proposalsApi.undo(proposal.id, { force: true });
                              await Promise.all([
                                invalidateTaskQueries(queryClient),
                                queryClient.invalidateQueries({ queryKey: proposalKeys.all }),
                                queryClient.invalidateQueries({
                                  queryKey: proposalKeys.detail(proposal.id),
                                }),
                              ]);
                              toast.success("Undone.");
                            } catch (forceError) {
                              toast.error(apiErrorMessage(forceError));
                            }
                          })();
                        },
                      },
                    });
                    return;
                  }
                  toast.error(apiErrorMessage(error));
                }
              })();
            },
          },
        },
      );
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}

export function useDismissProposal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (proposal: Proposal) => proposalsApi.dismiss(proposal.id),
    onSuccess: async (_result, proposal) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: proposalKeys.all }),
        queryClient.invalidateQueries({
          queryKey: proposalKeys.detail(proposal.id),
        }),
      ]);
      toast("Proposal dismissed", {
        description: "Nothing changed.",
      });
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}

export function useUndoProposal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: Proposal | { proposal: Proposal; force?: boolean }) => {
      const proposal = "proposal" in input ? input.proposal : input;
      const force = "proposal" in input ? input.force : undefined;
      return proposalsApi.undo(proposal.id, { force });
    },
    onSuccess: async (result, input) => {
      const proposal = "proposal" in input ? input.proposal : input;
      await Promise.all([
        invalidateTaskQueries(queryClient),
        queryClient.invalidateQueries({ queryKey: proposalKeys.all }),
        queryClient.invalidateQueries({
          queryKey: proposalKeys.detail(proposal.id),
        }),
      ]);
      toast.success("Undone.", {
        description: `${result.undone} change${result.undone === 1 ? "" : "s"} restored.`,
      });
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}

export function usePlanMyDay() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { timezone?: string } = {}) =>
      proposalsApi.planMyDay(input),
    onSuccess: async (result) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: proposalKeys.all }),
        invalidateTaskQueries(queryClient),
      ]);
      if (!result.proposal) {
        toast(result.summary);
      } else {
        toast("A plan is ready", {
          description: result.summary,
        });
      }
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}

export interface ApproveAllResult {
  appliedIds: string[];
  appliedCount: number;
  appliedChanges: number;
  failed: Array<{ proposal: Proposal; message: string }>;
}

/**
 * Approve every pending proposal as one explicit user action. Each proposal
 * still goes through the same atomic `/apply` route with its own baseRev and
 * payload hash, so this only removes repeated clicks; it never bypasses the
 * human-approval invariant.
 */
export function useApproveAllProposals() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (proposals: Proposal[]): Promise<ApproveAllResult> => {
      const appliedIds: string[] = [];
      let appliedChanges = 0;
      const failed: ApproveAllResult["failed"] = [];
      for (const proposal of proposals) {
        try {
          const result = await proposalsApi.apply(proposal.id, {
            payloadHash: proposal.payloadHash,
            baseRev: proposal.baseRev ?? undefined,
          });
          appliedIds.push(proposal.id);
          appliedChanges += result.applied;
        } catch (error) {
          failed.push({ proposal, message: apiErrorMessage(error) });
        }
      }
      return {
        appliedIds,
        appliedCount: appliedIds.length,
        appliedChanges,
        failed,
      };
    },
    onSuccess: async (result) => {
      await Promise.all([
        invalidateTaskQueries(queryClient),
        queryClient.invalidateQueries({ queryKey: proposalKeys.all }),
        // Detail caches live under ["proposal", id], not ["proposals"]; an
        // open review panel must refresh after its proposal was applied here.
        ...result.appliedIds.map((id) =>
          queryClient.invalidateQueries({ queryKey: proposalKeys.detail(id) }),
        ),
      ]);
      if (result.appliedCount > 0) {
        toast.success(
          result.appliedCount === 1
            ? "Approved 1 proposal."
            : `Approved ${result.appliedCount} proposals.`,
          {
            description: `${result.appliedChanges} change${
              result.appliedChanges === 1 ? "" : "s"
            } applied. Undo is available below.`,
          },
        );
      }
      if (result.failed.length > 0) {
        toast.error(
          result.failed.length === 1
            ? "One proposal needs another look."
            : `${result.failed.length} proposals need another look.`,
          {
            description: result.failed[0]?.message,
          },
        );
      }
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}

export function proposalChangeCount(proposal: Proposal): number {
  return proposal.preview.length;
}

export function pendingProposalSummary(proposals: Proposal[]): {
  proposalCount: number;
  changeCount: number;
  text: string;
} {
  const proposalCount = proposals.length;
  const changeCount = proposals.reduce(
    (total, proposal) => total + proposalChangeCount(proposal),
    0,
  );
  return {
    proposalCount,
    changeCount,
    text: `${proposalCount} proposal${
      proposalCount === 1 ? "" : "s"
    } · ${changeCount} change${
      changeCount === 1 ? "" : "s"
    } waiting for approval.`,
  };
}

export function proposalReceiptLabel(proposal: Proposal): string {
  const count = proposalChangeCount(proposal);
  return `${count} change${count === 1 ? "" : "s"} applied`;
}

/**
 * The server reuses `dismissed` after Undo all. A dismissed proposal that was
 * previously applied is not the same as one the user dismissed without
 * applying it.
 */
export function isProposalUndone(proposal: Proposal): boolean {
  return proposal.status === "dismissed" && proposal.appliedActivityId != null;
}

export function proposalStateLabel(proposal: Proposal): string {
  return isProposalUndone(proposal) ? "undone" : proposal.status;
}

export function proposalCardSummary(proposal: Proposal): string {
  if (isProposalUndone(proposal)) {
    return "Undone. The previous state was restored.";
  }
  if (proposal.status === "applied") {
    return "Applied. Undo all restores the previous state.";
  }
  if (proposal.status === "dismissed") return "Dismissed. Nothing changed.";
  if (proposal.status === "expired") {
    return "Expired. Ask again for a fresh plan.";
  }
  return proposal.summary;
}

/**
 * Page-level heading and intro for a proposal. The pending copy ("Nothing
 * changed yet.") is only true before a decision; once applied, undone,
 * dismissed, or expired, the page must describe the actual state.
 */
export function proposalPageCopy(proposal: Proposal): {
  title: string;
  description: string;
} {
  switch (proposalStateLabel(proposal)) {
    case "applied":
      return {
        title: "Proposal applied",
        description:
          "Applied. Review the items below; Undo all restores the previous state.",
      };
    case "undone":
      return {
        title: "Proposal undone",
        description:
          "Undone. The items below were rolled back to their previous state.",
      };
    case "dismissed":
      return {
        title: "Proposal dismissed",
        description: "Dismissed. No tasks were changed.",
      };
    case "expired":
      return {
        title: "Proposal expired",
        description: "Expired. Ask for a fresh plan when you are ready.",
      };
    default:
      return {
        title: proposal.summary,
        description:
          "Nothing changes until you apply it. Keep or drop items below, then decide.",
      };
  }
}
