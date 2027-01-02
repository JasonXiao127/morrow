import { useState } from "react";
import { AlertTriangle, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { apiErrorMessage } from "@/api";
import type { ConflictReport } from "@/lib/conflict";
import { formatTaskDate } from "@/lib/format";
import { useAppData } from "@/lib/queries";
import { DialogFrame } from "./DialogFrame";

function numericRev(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Resolve the two sides of a revision mismatch when the report exposes them:
 * the server copy's `rev` (authoritative) and the revision the pending edit
 * was based on, either attached explicitly by the reporter or encoded in its
 * detail string (for example "rev 4 → rev 5" or "(rev 5, expected 4)").
 */
function revisionInfo(report: ConflictReport | null): {
  server: number | null;
  yours: number | null;
} {
  if (!report) return { server: null, yours: null };
  const extra = report as unknown as Record<string, unknown>;
  const extraRev = (...keys: string[]): number | null => {
    for (const key of keys) {
      const value = numericRev(extra[key]);
      if (value !== null) return value;
    }
    return null;
  };
  const detail = report.detail ?? "";
  let server = numericRev(report.currentTask?.rev) ?? extraRev("serverRev");
  let yours = extraRev(
    "yourRev",
    "yourEditRev",
    "expectedRev",
    "expectedRevision",
    "baseRev",
    "baseRevision",
    "clientRev",
  );

  if (server === null) {
    const current = detail.match(
      /\bcurrent rev(?:ision)?(?:\s+is)?\s+(\d+)\b/i,
    );
    if (current) server = Number(current[1]);
  }
  if (yours === null || server === null) {
    const arrow =
      detail.match(/\brev\s+(\d+)\s*(?:→|->)\s*rev\s+(\d+)\b/i) ??
      detail.match(/\brev\s+(\d+)\s*(?:→|->)\s*(\d+)\b/i);
    if (arrow) {
      if (yours === null) yours = Number(arrow[1]);
      if (server === null) server = Number(arrow[2]);
    }
  }
  if (yours === null) {
    const expected = detail.match(
      /\bexpected(?:\s+rev(?:ision)?)?\s*[:=]?\s*(\d+)\b/i,
    );
    if (expected) yours = Number(expected[1]);
  }
  if (server === null) {
    const parenthetical = detail.match(/\(\s*rev\s+(\d+)\b/i);
    if (parenthetical) server = Number(parenthetical[1]);
  }
  // A mismatch needs two different revisions; ignore a duplicate hint.
  if (server !== null && yours === server) yours = null;
  return { server, yours };
}

/**
 * 412/428/409 resolver (plan §5). Shows the current server copy and requires
 * an explicit choice: reload (discard the pending edit) or overwrite the
 * current revision. There is no silent last-write-wins path.
 */
export function ConflictDialog({
  report,
  onClose,
}: {
  report: ConflictReport | null;
  onClose: () => void;
}) {
  const { user } = useAppData();
  const [busy, setBusy] = useState<"reload" | "overwrite" | null>(null);
  const revisions = revisionInfo(report);

  const run = async (kind: "reload" | "overwrite") => {
    const action = kind === "reload" ? report?.reload : report?.overwrite;
    if (!action) return;
    setBusy(kind);
    try {
      await action();
      onClose();
    } catch (error) {
      toast.error(apiErrorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <DialogFrame
      open={Boolean(report)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={report?.title ?? "This changed somewhere else"}
      description={report?.message ?? "Reload the latest copy before saving."}
    >
      <div className="p-5 md:p-6">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <span className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-warning/30 bg-warning-soft text-warning">
              <AlertTriangle className="h-5 w-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 className="serif text-22">
                {report?.title ?? "This changed somewhere else"}
              </h2>
              <p className="mt-1.5 text-13 leading-relaxed text-muted">
                {report?.message ??
                  "Reload the latest copy before saving. Nothing was overwritten."}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn -mr-2 -mt-2 shrink-0"
            aria-label="Close"
            onClick={onClose}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {report?.currentTask ? (
          <div className="mt-5 rounded-md border border-hairline bg-canvas p-3 text-13">
            <p className="label-caps">Latest on the server</p>
            <p className="mt-1.5 font-medium text-ink">
              {report.currentTask.title}
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-12 text-muted">
              <span>
                {formatTaskDate(
                  report.currentTask,
                  user?.timezone ?? undefined,
                )}
              </span>
              {revisions.server !== null ? (
                <span className="meta-pill">
                  server rev {revisions.server}
                </span>
              ) : null}
              {revisions.yours !== null ? (
                <span className="meta-pill">
                  your edit rev {revisions.yours}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {!report?.currentTask &&
        (revisions.server !== null || revisions.yours !== null) ? (
          <div className="mt-4 flex flex-wrap items-center gap-1.5 text-12 text-muted">
            {revisions.server !== null ? (
              <span className="meta-pill">server rev {revisions.server}</span>
            ) : null}
            {revisions.yours !== null ? (
              <span className="meta-pill">your edit rev {revisions.yours}</span>
            ) : null}
          </div>
        ) : null}

        {report?.detail ? (
          <p className="mt-3 text-12 leading-relaxed text-faint">{report.detail}</p>
        ) : null}

        <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClose}
            disabled={busy !== null}
          >
            Keep editing
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void run("reload")}
            disabled={busy !== null || !report?.reload}
            aria-busy={busy === "reload"}
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            {busy === "reload" ? "Reloading…" : "Reload latest"}
          </button>
          {report?.overwrite ? (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void run("overwrite")}
              disabled={busy !== null}
              aria-busy={busy === "overwrite"}
            >
              {busy === "overwrite" ? "Overwriting…" : "Overwrite anyway"}
            </button>
          ) : null}
        </div>
        <p className="mt-3 text-12 leading-relaxed text-faint">
          “Overwrite anyway” re-reads the current revision and applies your
          change to it. Reload discards your pending change.
        </p>
      </div>
    </DialogFrame>
  );
}
