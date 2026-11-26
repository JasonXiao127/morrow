/**
 * Proposal inbox hooks. The in-app chat is gone (ADR-02); this module keeps
 * the deterministic plan, proposal review, apply/dismiss/undo, and the shared
 * query keys. Hermes sends `${APP_URL}/proposal/<id>` links for approval.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiErrorMessage, proposalsApi, type Proposal } from "@/api";
import { invalidateTaskQueries } from "./query";

export const proposalKeys = {
  list: (status: string) => ["proposals", status] as const,
  detail: (id: string) => ["proposal", id] as const,
  all: ["proposals"] as const,
};

export function useProposals(status = "pending", enabled = true) {
  return useQuery({
    queryKey: proposalKeys.list(status),
    queryFn: () => proposalsApi.list({ status, limit: 50 }),
    staleTime: 10_000,
    refetchInterval: 30_000,
    retry: false,
    // Proposals are owner-only; members must not fire a guaranteed 403 on
    // every Today load.
    enabled,
  });
}

export function usePendingProposals(enabled = true) {
  return useProposals("pending", enabled);
}

export function useProposal(id: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: proposalKeys.detail(id ?? ""),
    queryFn: () => proposalsApi.get(id as string),
    staleTime: 10_000,
    retry: false,
    enabled: Boolean(id) && enabled,
  });
}

export function useApplyProposal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      proposal,
      operations,
      payloadHash,
    }: {
      proposal: Proposal;
      operations?: number[];
      payloadHash?: string;
    }) =>
      proposalsApi.apply(proposal.id, {
        operations,
        payloadHash,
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
          description: "Undo all is available on the proposal card.",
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
    mutationFn: (proposal: Proposal) => proposalsApi.undo(proposal.id),
    onSuccess: async (result, proposal) => {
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
