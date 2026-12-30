import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  ArrowLeft,
  CheckCheck,
  ClipboardCheck,
  Sparkles,
} from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { PageHeader } from "@/components/PageHeader";
import { ProposalCard } from "@/components/ProposalCard";
import { ProposalReceipt } from "@/components/ProposalReceipt";
import { TaskListError, TaskListSkeleton } from "@/components/TaskListStates";
import {
  pendingProposalSummary,
  useApproveAllProposals,
  usePlanMyDay,
  useProposals,
} from "@/lib/proposals";
import { canUseMcpProposals } from "@/lib/mcp";
import { useAppData } from "@/lib/queries";

/**
 * Proposal inbox (ADR-02). Hermes and the deterministic Plan my day both write
 * proposals here; nothing changes until the user applies a card or explicitly
 * presses Approve all. Applied receipts stay on this page with their own Undo
 * so approval no longer requires a detour through the detail view.
 */
export function ProposalsPage() {
  const { user, bootstrap } = useAppData();
  const canUseProposals = canUseMcpProposals(bootstrap, user);
  const zone = user?.timezone ?? undefined;
  const navigate = useNavigate();
  const search = useSearch({ from: "/_app/proposals" });
  const plan = usePlanMyDay();
  const approveAll = useApproveAllProposals();
  const proposalsQuery = useProposals("pending", canUseProposals);
  const appliedQuery = useProposals("applied", canUseProposals);
  const pending = proposalsQuery.data?.proposals ?? [];
  const receipts = (appliedQuery.data?.proposals ?? []).slice(0, 3);
  const summary = pendingProposalSummary(pending);
  const ranCommandPlan = useRef(false);
  const planButtonRef = useRef<HTMLButtonElement>(null);
  const receiptButtons = useRef(new Map<string, HTMLButtonElement>());
  const [focusReceipt, setFocusReceipt] = useState<string | "first" | null>(
    null,
  );

  const planMyDay = () => {
    // aria-disabled keeps the button focusable while pending; this guard
    // makes Enter/Space/click a no-op instead of dropping focus to <body>.
    if (plan.isPending) return;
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

  // Keyboard flow: after an approval the pressed card may disappear. Move
  // focus to the inline receipt's Undo button so the loop stays keyboard-only.
  useEffect(() => {
    if (!focusReceipt) return;
    const targetId =
      focusReceipt === "first" ? receipts[0]?.id : focusReceipt;
    const button = targetId ? receiptButtons.current.get(targetId) : null;
    if (button) {
      button.focus();
      setFocusReceipt(null);
    }
  }, [focusReceipt, receipts]);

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
            {pending.length > 0 ? (
              <button
                ref={planButtonRef}
                type="button"
                className="btn btn-secondary"
                onClick={planMyDay}
                aria-disabled={plan.isPending ? true : undefined}
                aria-busy={plan.isPending}
                title="Propose a plan for today without changing anything"
              >
                <Sparkles className="h-4 w-4 text-accent" aria-hidden="true" />
                {plan.isPending ? "Planning…" : "Plan my day"}
              </button>
            ) : null}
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
      ) : (
        <>
          {pending.length === 0 ? (
            <div className="mt-7">
              <EmptyState
                icon={<ClipboardCheck className="h-5 w-5" aria-hidden="true" />}
                title="No proposals waiting."
                description="Nothing needs your approval. Plan my day can suggest a small schedule for today; Hermes will send changes here when it has some."
                action={
                  <button
                    ref={planButtonRef}
                    type="button"
                    className="btn btn-secondary"
                    onClick={planMyDay}
                    aria-disabled={plan.isPending ? true : undefined}
                    aria-busy={plan.isPending}
                    title="Propose a plan for today without changing anything"
                  >
                    <Sparkles
                      className="h-4 w-4 text-accent"
                      aria-hidden="true"
                    />
                    {plan.isPending ? "Planning…" : "Plan my day"}
                  </button>
                }
              />
            </div>
          ) : (
            <div className="mt-7 space-y-3">
              <div className="rounded-md border border-hairline bg-surface p-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <h2
                      tabIndex={-1}
                      className="text-13 font-semibold text-ink"
                    >
                      Waiting for approval
                    </h2>
                    <p
                      id="pending-proposal-summary"
                      className="mt-0.5 break-words text-12 text-muted"
                      role="status"
                    >
                      {summary.text}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary min-h-11 px-3 text-12"
                    onClick={() =>
                      approveAll.mutate(pending, {
                        onSuccess: (result) => {
                          if (result.appliedCount > 0) setFocusReceipt("first");
                        },
                      })
                    }
                    disabled={approveAll.isPending}
                    aria-busy={approveAll.isPending}
                    aria-describedby="pending-proposal-summary"
                  >
                    <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    {approveAll.isPending ? "Approving…" : "Approve all"}
                  </button>
                </div>
                <p className="mt-2 text-12 leading-relaxed text-muted">
                  Approve all applies every item in each proposal, one proposal
                  at a time. Nothing changes until you press it.
                </p>
              </div>
              {pending.map((proposal) => (
                <ProposalCard
                  key={proposal.id}
                  proposal={proposal}
                  compact
                  onApplied={(applied) => setFocusReceipt(applied.id)}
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

          {receipts.length > 0 ? (
            <section className="mt-8" aria-labelledby="applied-proposals-heading">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 id="applied-proposals-heading" className="label-caps">
                  Recently applied
                </h2>
                <p className="text-12 text-muted">
                  Undo restores the previous state in place.
                </p>
              </div>
              <div className="mt-2 space-y-2">
                {receipts.map((proposal) => (
                  <ProposalReceipt
                    key={proposal.id}
                    proposal={proposal}
                    undoButtonRef={(element) => {
                      if (element) receiptButtons.current.set(proposal.id, element);
                      else receiptButtons.current.delete(proposal.id);
                    }}
                    onUndone={() => {
                      // The receipt disappears after invalidation; keep focus
                      // on the stable Plan my day action rather than dropping
                      // it on <body>. Re-apply after the pending/empty swap
                      // commits so the ref points at the mounted button.
                      planButtonRef.current?.focus();
                      window.requestAnimationFrame(() => {
                        window.requestAnimationFrame(() => {
                          planButtonRef.current?.focus();
                        });
                      });
                    }}
                  />
                ))}
              </div>
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}
