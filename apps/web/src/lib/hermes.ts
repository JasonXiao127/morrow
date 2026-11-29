/**
 * In-app Hermes Pocket client (v1.1).
 *
 * The server is stateless: this client keeps at most three ephemeral turns in
 * component memory for context and never persists a chat thread.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiErrorMessage, apiFetch } from "@/api";
import { invalidateTaskQueries } from "./query";

export type HermesMode = "off" | "direct_llm" | "hermes_gateway";
export type HermesApprovalPolicy =
  | "always_review"
  | "auto_apply_simple_adds";

export interface HermesSettings {
  mode: HermesMode;
  approvalPolicy: HermesApprovalPolicy;
  gatewayUrl: string | null;
  llmConfigured: boolean;
  model: string;
  available: boolean;
}

export interface HermesTurn {
  role: "user" | "assistant";
  text: string;
}

export interface HermesProposal {
  proposalId: string;
  status: "pending" | "applied" | "dismissed" | "expired";
  appliedImmediately: boolean;
  operationCount: number;
  reviewUrl: string;
  summary: string;
  preview?: Array<{
    operationId: string;
    kind: string;
    title: string | null;
    detail: string;
  }>;
}

export interface HermesAskResult {
  reply: string;
  proposal: HermesProposal | null;
  mode: HermesMode;
  persisted: false;
}

export interface HermesAskInput {
  prompt: string;
  context: {
    activeView: string;
    activeListId?: string | null;
    selectedItemId?: string | null;
  };
  turns?: HermesTurn[];
}

export const hermesKeys = {
  settings: ["hermes", "settings"] as const,
};

export function useHermesSettings(enabled = true) {
  return useQuery({
    queryKey: hermesKeys.settings,
    queryFn: () => apiFetch<HermesSettings>("/hermes/settings"),
    staleTime: 30_000,
    retry: false,
    enabled,
  });
}

export function useAskHermes() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: HermesAskInput) =>
      apiFetch<HermesAskResult>("/hermes/ask", {
        method: "POST",
        body: input,
      }),
    onSuccess: async (result) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["proposals"] }),
        result.proposal
          ? queryClient.invalidateQueries({
              queryKey: ["proposal", result.proposal.proposalId],
            })
          : Promise.resolve(),
        result.proposal?.appliedImmediately
          ? invalidateTaskQueries(queryClient)
          : Promise.resolve(),
      ]);
      if (result.proposal?.appliedImmediately) {
        toast.success("Hermes applied your changes.", {
          description: "Undo is available in the proposal receipt.",
        });
      } else if (result.proposal) {
        toast("Hermes prepared a proposal", {
          description: result.proposal.summary,
        });
      }
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}
