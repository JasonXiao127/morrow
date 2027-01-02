import { CloudDownload, Database } from "lucide-react";
import { BackupRestorePanel } from "@/components/SettingsExtras";
import { formatTimestamp } from "@/lib/format";
import { useAppData } from "@/lib/queries";
import {
  Panel,
  Row,
  StatusPill,
} from "@/components/settings/SettingsPrimitives";
import type { SettingsBackupState } from "./useSettingsBackup";

export function SettingsBackupSection({
  backup,
}: {
  backup: SettingsBackupState;
}) {
  const { user } = useAppData();
  const {
    snapshotBusy,
    snapshotPassword,
    setSnapshotPassword,
    backupRuns,
    backupRunsPending,
    downloadBackup,
    runSnapshotNow,
    lastBackup,
    lastBackupEncrypted,
  } = backup;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="serif text-22">Backup</h2>
        <p className="mt-1 text-13 text-muted">
          Portable JSON, written nightly and on demand.
        </p>
      </div>
      <Panel
        title="Export"
        description="Download a versioned JSON snapshot. Secrets and session tokens are excluded."
      >
        <div>
          <Row
            label="Last server-side backup"
            value={
              backupRunsPending
                ? "Checking…"
                : lastBackup
                  ? formatTimestamp(lastBackup, user?.timezone ?? undefined)
                  : "No backup recorded yet"
            }
            status={
              <StatusPill tone={lastBackup ? "success" : "warning"}>
                {backupRunsPending
                  ? "checking"
                  : lastBackup
                    ? `recorded${backupRuns.length > 1 ? ` · ${backupRuns.length}` : ""}`
                    : "none yet"}
              </StatusPill>
            }
          />
          <Row label="Retention" value="14 daily · 8 weekly · 6 monthly" />
          <Row
            label="Format"
            value={
              backupRuns.length === 0
                ? "JSON"
                : lastBackupEncrypted
                  ? "JSON (encrypted)"
                  : "JSON (plain text)"
            }
          />
        </div>
        <div className="mt-4">
          <label htmlFor="snapshot-password" className="field-label">
            Password
          </label>
          <input
            id="snapshot-password"
            type="password"
            className="input"
            value={snapshotPassword}
            onChange={(event) => setSnapshotPassword(event.target.value)}
            autoComplete="current-password"
            placeholder="Your Morrow password"
          />
          <p className="field-help">
            Snapshots need a fresh confirmation. Enter your password once, then Snapshot now.
            Downloads use the same confirmation.
          </p>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void downloadBackup()}
          >
            <CloudDownload className="h-4 w-4" aria-hidden="true" />
            Download JSON
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void runSnapshotNow()}
            disabled={snapshotBusy}
            aria-busy={snapshotBusy}
          >
            <Database className="h-4 w-4" aria-hidden="true" />
            {snapshotBusy ? "Saving…" : "Snapshot now"}
          </button>
        </div>
        <p className="mt-3 text-12 leading-relaxed text-muted">
          Downloads are plain JSON unless{" "}
          <code className="mono">BACKUP_AGE_RECIPIENT</code> is set on the
          server.
        </p>
        <p className="mt-3 text-12 leading-relaxed text-muted">
          Restore replaces current tasks. Morrow keeps a copy first and
          requires a typed confirmation.
        </p>
      </Panel>

      <BackupRestorePanel />

      <Panel
        title="Run your own copy"
        description="The SQLite file lives on your volume; JSON is the portable copy."
      >
        <p className="text-13 leading-relaxed text-muted">
          Keep the backup directory on a different disk or machine. A
          backup that lives beside the database is not a backup.
        </p>
      </Panel>
    </div>
  );
}
