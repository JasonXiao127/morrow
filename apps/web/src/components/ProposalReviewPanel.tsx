import { useEffect, useMemo, useState } from "react";
import {
  Check,
  CheckCheck,
  ListPlus,
  Pencil,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { ApiError, type Proposal, type ProposalPreview } from "@/api";
import { listDisplayName } from "@/lib/format";
import { useAppData } from "@/lib/queries";
import {
  proposalCardSummary,
  proposalStateLabel,
  useApplyProposal,
  useDismissProposal,
  useProposal,
  useUndoProposal,
} from "@/lib/proposals";
import { cn } from "@/lib/utils";

const KIND_META: Record<
  string,
  { label: string; icon: typeof Check; tone: string }
> = {
  create_task: { label: "Create", icon: Sparkles, tone: "text-success" },
  update_task: { label: "Update", icon: Pencil, tone: "text-info" },
  complete_task: { label: "Complete", icon: Check, tone: "text-success" },
  snooze_task: { label: "Snooze", icon: CheckCheck, tone: "text-warning" },
  skip_task: { label: "Skip", icon: CheckCheck, tone: "text-warning" },
  delete_task: { label: "Delete", icon: Trash2, tone: "text-danger" },
  create_list: { label: "Create list", icon: ListPlus, tone: "text-accent" },
};

function DiffCard({
  item,
  index,
  pending,
  checked,
  onToggle,
  listId,
  onListChange,
  lists,
}: {
  item: ProposalPreview;
  index: number;
  pending: boolean;
  checked: boolean;
  onToggle: () => void;
  listId: string | null | undefined;
  onListChange: (value: string | null | undefined) => void;
  lists: Array<{ id: string; name?: string; title?: string }>;
}) {
  const meta = KIND_META[item.kind] ?? {
    label: item.kind.replace(/_/g, " "),
    icon: Pencil,
    tone: "text-muted",
  };
  const Icon = meta.icon;
  const canMove = item.kind === "create_task" || item.kind === "update_task";
  return (
    <li
      className={cn(
        "rounded-md border px-2.5 py-2 transition-colors",
        checked
          ? "border-hairline-strong bg-surface"
          : "border-hairline bg-transparent",
      )}
    >
      <div className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-1 h-4 w-4 shrink-0 accent-[var(--accent)]"
          checked={checked}
          disabled={!pending}
          onChange={onToggle}
          aria-label={item.detail}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <Icon
              className={cn("h-3.5 w-3.5 shrink-0", meta.tone)}
              aria-hidden="true"
            />
            <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">
              {meta.label}
            </span>
          </div>
          <p className="mt-0.5 break-words text-13 leading-snug text-ink">
            {item.detail}
          </p>
          {canMove ? (
            <label className="mt-1.5 flex min-w-0 flex-col gap-1 text-[11px] text-muted">
              <span className="shrink-0">● List</span>
              <select
                className="touch-min-44 min-h-8 w-full min-w-[140px] rounded border border-hairline bg-canvas px-1.5 text-[11px] text-ink-soft"
                value={listId === undefined ? "" : (listId ?? "__inbox__")}
                disabled={!pending}
                onChange={(event) => {
                  const value = event.target.value;
                  onListChange(
                    value === "" ? undefined : value === "__inbox__" ? null : value,
                  );
                }}
                aria-label={`List override for ${item.detail}`}
              >
                <option value="">Keep suggestion</option>
                <option value="__inbox__">Inbox (no list)</option>
                {lists.map((list) => (
                  <option key={list.id} value={list.id}>
                    {listDisplayName(list)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
      </div>
    </li>
  );
}

export function ProposalReviewPanel({
  proposalId,
  onClose,
}: {
  proposalId: string;
  onClose?: () => void;
}) {
  const { lists } = useAppData();
  const query = useProposal(proposalId);
  const apply = useApplyProposal();
  const dismiss = useDismissProposal();
  const undo = useUndoProposal();
  const proposal: Proposal | undefined = query.data?.proposal;
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [overrides, setOverrides] = useState<
    Record<number, { listId?: string | null }>
  >({});

  const preview = proposal?.preview ?? [];
  useEffect(() => {
    setSelected(new Set(preview.map((_, index) => index)));
    setOverrides({});
  }, [proposal?.id, proposal?.rev]);

  const pending = proposal?.status === "pending";
  const applied = proposal?.status === "applied";
  const allSelected = selected.size === preview.length && preview.length > 0;
  const selectedIndexes = useMemo(
    () => [...selected].sort((a, b) => a - b),
    [selected],
  );

  if (query.isPending) {
    return (
      <div className="space-y-2 p-4" aria-busy="true">
        <div className="skeleton h-4 w-32" />
        <div className="skeleton h-16 w-full" />
        <div className="skeleton h-16 w-full" />
      </div>
    );
  }

  if (query.isError || !proposal) {
    return (
      <div className="p-4">
        <p className="text-13 text-danger">Proposal could not be loaded.</p>
        <button
          type="button"
          className="btn btn-secondary mt-2"
          onClick={() => void query.refetch()}
        >
          Try again
        </button>
      </div>
    );
  }

  const toggle = (index: number) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const runApply = () => {
    if (selected.size === 0) {
      toast.error("Choose at least one item.");
      return;
    }
    apply.mutate(
      {
        proposal,
        selectedIndices: selectedIndexes,
        payloadHash: allSelected ? proposal.payloadHash : undefined,
        overrides,
      },
      {
        onSuccess: () => onClose?.(),
      },
    );
  };

  const runUndo = (force = false) => {
    undo.mutate(
      { proposal, force },
      {
        onError: (error) => {
          if (
            !force &&
            error instanceof ApiError &&
            error.status === 409 &&
            error.code === "undo_conflict"
          ) {
            const raw = error.problem?.["modifiedTitles"];
            const modified = Array.isArray(raw)
              ? raw
                  .map((entry) =>
                    typeof entry === "string"
                      ? entry
                      : (entry as { title?: string })?.title,
                  )
                  .filter((title): title is string => Boolean(title))
              : [];
            toast.error("Some items changed after this was applied.", {
              description:
                modified.length > 0
                  ? modified.join(", ")
                  : "Undo anyway will overwrite the newer edits.",
              action: {
                label: "Undo anyway",
                onClick: () => runUndo(true),
              },
            });
          }
        },
      },
    );
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-start gap-2 border-b border-hairline px-3 py-3">
        <Sparkles className="mt-1 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="label-caps">
            Proposal · {proposalStateLabel(proposal)}
          </p>
          <h2 className="serif mt-0.5 break-words text-[17px] leading-snug text-ink">
            {proposalCardSummary(proposal)}
          </h2>
        </div>
        {onClose ? (
          <button
            type="button"
            className="icon-btn -mr-2 h-9 w-9"
            onClick={onClose}
            aria-label="Close proposal review"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {preview.length === 0 ? (
          <p className="text-13 text-muted">This proposal has no items.</p>
        ) : (
          <ul className="space-y-1.5">
            {preview.map((item, index) => (
              <DiffCard
                key={item.operationId || String(index)}
                item={item}
                index={index}
                pending={Boolean(pending)}
                checked={selected.has(index)}
                onToggle={() => toggle(index)}
                listId={overrides[index]?.listId}
                onListChange={(value) =>
                  setOverrides((current) => {
                    const next = { ...current };
                    if (value === undefined) delete next[index];
                    else next[index] = { listId: value };
                    return next;
                  })
                }
                lists={lists}
              />
            ))}
          </ul>
        )}
        <p className="mt-3 text-[11px] leading-relaxed text-faint">
          Nothing changes until you apply. Apply is one atomic transaction.
        </p>
      </div>

      <div className="border-t border-hairline p-3">
        {pending ? (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-primary min-h-10 flex-1"
              disabled={apply.isPending || selected.size === 0}
              aria-busy={apply.isPending}
              onClick={runApply}
            >
              <Check className="h-4 w-4" aria-hidden="true" />
              {apply.isPending
                ? "Applying…"
                : `Apply ${selected.size}/${preview.length}`}
            </button>
            <button
              type="button"
              className="btn btn-secondary min-h-10"
              disabled={dismiss.isPending}
              onClick={() =>
                dismiss.mutate(proposal, {
                  onSuccess: () => onClose?.(),
                })
              }
            >
              Dismiss
            </button>
          </div>
        ) : applied ? (
          <button
            type="button"
            className="btn btn-secondary min-h-10 w-full"
            disabled={undo.isPending}
            aria-busy={undo.isPending}
            onClick={() => runUndo()}
          >
            <Undo2 className="h-4 w-4" aria-hidden="true" />
            {undo.isPending ? "Undoing…" : "Undo all"}
          </button>
        ) : (
          <p className="text-center text-12 text-muted">
            This proposal is {proposalStateLabel(proposal)}.
          </p>
        )}
      </div>
    </div>
  );
}
