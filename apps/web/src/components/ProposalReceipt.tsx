import { Link } from "@tanstack/react-router";
import { ExternalLink, RotateCcw } from "lucide-react";
import type { Proposal } from "@/api";
import {
  proposalReceiptLabel,
  useUndoProposal,
} from "@/lib/proposals";

/**
 * Inline receipt for an applied proposal on the inbox. It keeps the apply →
 * undo loop on one page instead of sending the user back into the detail view.
 * Undo still calls the proposal-scoped endpoint, so it can only replay the
 * snapshots owned by this account.
 */
export function ProposalReceipt({
  proposal,
  undoButtonRef,
  onUndone,
}: {
  proposal: Proposal;
  undoButtonRef?: (element: HTMLButtonElement | null) => void;
  onUndone?: (proposal: Proposal) => void;
}) {
  const undo = useUndoProposal();
  const count = proposal.preview.length;

  return (
    <section
      className="rounded-md border border-hairline bg-surface p-3"
      aria-label={`Applied proposal receipt: ${proposal.summary}`}
      data-testid="proposal-receipt"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="label-caps">Applied · {proposalReceiptLabel(proposal)}</p>
          <p className="serif mt-1 break-words text-15 leading-snug text-ink">
            {proposal.summary}
          </p>
          <p className="mt-1 text-12 text-muted">
            {count === 0
              ? "No task items were changed."
              : "Undo restores the previous state if nothing else changed it first."}
          </p>
        </div>
        <span className="flex items-center gap-1">
          <button
            ref={undoButtonRef}
            type="button"
            className="btn btn-secondary min-h-11 px-3 text-12"
            onClick={() => {
              void undo
                .mutateAsync(proposal)
                .then(() => onUndone?.(proposal))
                .catch(() => {
                  // useUndoProposal already surfaces the error toast.
                });
            }}
            disabled={undo.isPending}
            aria-busy={undo.isPending}
            data-testid="proposal-receipt-undo"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            {undo.isPending ? "Undoing…" : "Undo all"}
          </button>
          <Link
            to="/proposal/$proposalId"
            params={{ proposalId: proposal.id }}
            className="icon-btn"
            title="Review applied proposal"
            aria-label={`Review applied proposal: ${proposal.summary}`}
          >
            <ExternalLink className="h-4 w-4" aria-hidden="true" />
          </Link>
        </span>
      </div>
    </section>
  );
}
