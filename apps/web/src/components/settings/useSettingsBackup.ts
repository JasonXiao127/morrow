import { useEffect, useRef, useState } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiErrorMessage, authApi, backupApi } from "@/api";
import { announce } from "@/lib/announce";
import type { SettingsSection } from "./SettingsConfig";

export function useSettingsBackup({
  isOwner,
  section,
  queryClient,
}: {
  isOwner: boolean;
  section: SettingsSection;
  queryClient: QueryClient;
}) {
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const [snapshotPassword, setSnapshotPassword] = useState("");
  const [backupRuns, setBackupRuns] = useState<
    Array<{ id: string; name: string; createdAt: string; status: string }>
  >([]);
  const [backupRunsPending, setBackupRunsPending] = useState(false);
  const backupRunsSeqRef = useRef(0);
  const downloadingRef = useRef(false);

  const refreshBackupRuns = async () => {
    const requestSeq = ++backupRunsSeqRef.current;
    setBackupRunsPending(true);
    try {
      const result = await backupApi.runs();
      if (requestSeq === backupRunsSeqRef.current) {
        setBackupRuns(result.runs ?? []);
      }
    } catch {
      // Backup ledger is best-effort; export still works without it.
    } finally {
      if (requestSeq === backupRunsSeqRef.current) {
        setBackupRunsPending(false);
      }
    }
  };

  useEffect(() => {
    // Backup is owner-only. A member deep link must not fire /api/backup/runs.
    if (!isOwner || section !== "backup") return;
    void refreshBackupRuns();
    return () => {
      backupRunsSeqRef.current += 1;
      setBackupRunsPending(false);
    };
  }, [isOwner, section]);

  const downloadBackup = async () => {
    if (downloadingRef.current) return;
    downloadingRef.current = true;
    try {
      if (!snapshotPassword) {
        toast.error("Confirm your password first.", {
          description: "Downloads need a fresh step-up. Enter your password above, then Download JSON.",
        });
        return;
      }
      try {
        await authApi.stepUp(snapshotPassword);
        setSnapshotPassword("");
        // Fetch instead of navigating: a failure must stay inside the app rather
        // than replacing the SPA with a problem+json page.
        const response = await fetch("/api/backup/export", {
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!response.ok) {
          const problem = (await response.json().catch(() => null)) as {
            detail?: string;
          } | null;
          throw new Error(
            problem?.detail ?? `Export failed (HTTP ${response.status}).`,
          );
        }
        // The export succeeds even when it exceeds the restore caps; surface
        // that loudly instead of letting the user file away an unrestorable
        // backup. The download still proceeds (the file restores once the
        // server caps are raised). `/api/backup/export` only emits "false" or
        // omits this header; "unknown" belongs to stored-run downloads
        // (`/api/backup/download/:id`), which this panel does not call.
        const restorabilityHeader = response.headers.get(
          "x-morrow-backup-restorable",
        );
        if (restorabilityHeader === "false") {
          toast.error("Backup downloaded, but it exceeds the restore limits", {
            description:
              "This export is larger than the server's BACKUP_MAX_MB / BACKUP_MAX_NODES restore caps, so it cannot be restored as-is. Raise the caps or archive older data, then export again (see docs/SECURITY.md).",
          });
        }
        const blob = await response.blob();
        const disposition = response.headers.get("content-disposition") ?? "";
        const filename =
          /filename="?([^";]+)"?/.exec(disposition)?.[1] ?? "morrow-backup.json";
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      } catch (error) {
        toast.error(apiErrorMessage(error));
      }
    } finally {
      downloadingRef.current = false;
    }
  };

  const runSnapshotNow = async () => {
    if (snapshotBusy) return;
    setSnapshotBusy(true);
    try {
      let runResult: unknown;
      try {
        runResult = await backupApi.run();
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          (error as { code?: string }).code === "step_up_required"
        ) {
          if (!snapshotPassword) {
            toast.error("Confirm your password first.", {
              description: "Enter your Morrow password above, then Snapshot now.",
            });
            return;
          }
          await authApi.stepUp(snapshotPassword);
          setSnapshotPassword("");
          runResult = await backupApi.run();
        } else {
          throw error;
        }
      }
      setSnapshotPassword("");
      await Promise.all([queryClient.invalidateQueries(), refreshBackupRuns()]);
      // The server reports whether the snapshot is restorable at the current
      // caps; warn only on an explicit `restorable: false` (older servers
      // omit the field entirely and keep today's success path).
      const restorability = (
        runResult as { restorability?: { restorable?: unknown } } | null
      )?.restorability;
      if (restorability?.restorable === false) {
        toast.error("Snapshot saved, but it cannot be restored at current limits", {
          description:
            "This snapshot exceeds the server's restore caps (BACKUP_MAX_MB / BACKUP_MAX_NODES), so it is unrestorable as-is. Raise the caps or archive older data, then snapshot again (see docs/SECURITY.md).",
        });
        announce("Backup snapshot saved, but it cannot be restored at current limits.");
      } else {
        toast.success("Snapshot saved.", {
          description: "Backup recorded.",
        });
        announce("Backup snapshot saved.");
      }
    } catch (error) {
      toast.error(apiErrorMessage(error));
    } finally {
      setSnapshotBusy(false);
    }
  };

  const lastBackup = backupRuns.length > 0 ? backupRuns[0]?.createdAt ?? null : null;
  const lastBackupEncrypted =
    backupRuns[0]?.name.endsWith(".json.age") ?? false;

  return {
    snapshotBusy,
    snapshotPassword,
    setSnapshotPassword,
    backupRuns,
    backupRunsPending,
    downloadBackup,
    runSnapshotNow,
    lastBackup,
    lastBackupEncrypted,
  };
}

export type SettingsBackupState = ReturnType<typeof useSettingsBackup>;
