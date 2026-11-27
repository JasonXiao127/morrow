import { useEffect, useRef } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowLeft, ClipboardCheck, Sparkles } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { PageHeader } from "@/components/PageHeader";
import { ProposalCard } from "@/components/ProposalCard";
import { TaskListError, TaskListSkeleton } from "@/components/TaskListStates";
import { usePlanMyDay, useProposals } from "@/lib/proposals";
import { useAppData } from "@/lib/queries";

/**
 * Proposal inbox (ADR-02). Hermes and the deterministic Plan my day both write
 * proposals here; nothing changes until the owner applies a card. The old
 * `/assistant` chat route redirects to this page.
 */
export function ProposalsPage() {
  const { user, bootstrap } = useAppData();
  const isOwner = user?.role === "owner";
  const canUseProposals = isOwner || bootstrap?.mcpTenancy === "per_user";
  const zone = user?.timezone ?? undefined;
  const navigate = useNavigate();
  const search = useSearch({ from: "/_app/proposals" });
  const plan = usePlanMyDay();
  const proposalsQuery = useProposals("pending", canUseProposals);
  const pending = proposalsQuery.data?.proposals ?? [];
  const ranCommandPlan = useRef(false);

  const planMyDay = () => {
    plan.mutate({
      timezone: zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  };

  // Cmd+K → "Plan my day" opens this page with ?plan=1 so the command does
  // not need a QueryClient hook in the palette itself.
  useEffect(() => {
    if (search.plan !== "1") {
      ranCommandPlan.current = false;
      return;
    }
    if (ranCommandPlan.current) return;
    ranCommandPlan.current = true;
    planMyDay();
    void navigate({
      to: "/proposals",
      search: { plan: undefined },
      replace: true,
    });
    // The command is a one-shot; planMyDay closes over the current zone.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search.plan]);

  if (!canUseProposals) {
    return (
      <div className="mx-auto w-full max-w-3xl px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8">
        <PageHeader
          eyebrow={<span className="label-caps">Owner only</span>}
          title="Proposal inbox"
          description="Proposals belong to the workspace owner and are not shared with member accounts."
          actions={
            <Link to="/today" className="btn btn-secondary">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              Back to Today
            </Link>
          }
        />
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8">
      <PageHeader
        eyebrow={<span className="label-caps">Approvals</span>}
        title="Proposal inbox"
        description="Changes Hermes or Plan my day prepared. Nothing changes until you approve it."
        actions={
          <>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={planMyDay}
              disabled={plan.isPending}
              aria-busy={plan.isPending}
              title="Propose a plan for today without changing anything"
            >
              <Sparkles className="h-4 w-4 text-accent" aria-hidden="true" />
              {plan.isPending ? "Planning…" : "Plan my day"}
            </button>
            <Link to="/today" className="btn btn-secondary">
              Today
            </Link>
          </>
        }
      />

      <p className="mt-4 text-12 leading-relaxed text-muted">
        Hermes sends approval links here. Add the Morrow MCP server in{" "}
        <Link
          to="/settings"
          search={{ section: "mcp" }}
          className="font-semibold text-accent underline underline-offset-2"
        >
          Settings → Hermes / MCP
        </Link>
        ; the deterministic Plan my day works with AI off.
      </p>

      {proposalsQuery.isPending ? (
        <TaskListSkeleton rows={3} />
      ) : proposalsQuery.isError ? (
        <TaskListError
          error={proposalsQuery.error}
          onRetry={() => void proposalsQuery.refetch()}
          isRetrying={proposalsQuery.isFetching}
        />
      ) : pending.length === 0 ? (
        <div className="mt-7">
          <EmptyState
            icon={<ClipboardCheck className="h-5 w-5" aria-hidden="true" />}
            title="No proposals waiting."
            description="Nothing needs your approval. Plan my day can suggest a small schedule for today; Hermes will send changes here when it has some."
            action={
              <button
                type="button"
                className="btn btn-secondary"
                onClick={planMyDay}
                disabled={plan.isPending}
                aria-busy={plan.isPending}
              >
                <Sparkles className="h-4 w-4 text-accent" aria-hidden="true" />
                {plan.isPending ? "Planning…" : "Plan my day"}
              </button>
            }
          />
        </div>
      ) : (
        <div className="mt-7 space-y-3">
          <p className="text-12 text-muted" role="status">
            {pending.length} proposal{pending.length === 1 ? "" : "s"} waiting
            for approval.
          </p>
          {pending.map((proposal) => (
            <ProposalCard
              key={proposal.id}
              proposal={proposal}
              compact
              onReview={() =>
                void navigate({
                  to: "/proposal/$proposalId",
                  params: { proposalId: proposal.id },
                })
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}
