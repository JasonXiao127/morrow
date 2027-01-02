import { Link } from "@tanstack/react-router";
import { Bell, Lock } from "lucide-react";
import { InstallHelp } from "@/components/InstallHelp";
import {
  DigestPanel,
  QuietHoursPanel,
} from "@/components/SettingsExtras";
import {
  Panel,
  Row,
  StatusPill,
} from "@/components/settings/SettingsPrimitives";
import { formatTimestamp } from "@/lib/format";
import type { PushStatus } from "@/lib/push";
import { useAppData } from "@/lib/queries";
import { statusToneForPermission } from "@/lib/status";
import { formatStorageBytes } from "@/lib/storage";
import type { SettingsDevicesState } from "./useSettingsDevices";
import type { SettingsPushActions } from "./useSettingsPushActions";
import { SettingsNotificationTargetsPanel } from "./SettingsNotificationTargetsPanel";

export function SettingsDevicesSection({
  devices,
  pushActions,
  push,
  online,
  bootstrap,
  isOwner,
}: {
  devices: SettingsDevicesState;
  pushActions: SettingsPushActions;
  push: PushStatus;
  online: boolean;
  bootstrap: ReturnType<typeof useAppData>["bootstrap"];
  isOwner: boolean;
}) {
  const { storageState, snapshotPersistStatus, snapshotSavedAt, isLocalhost } =
    devices;
  const { user } = useAppData();
  const {
    testBusy,
    enableNotifications,
    finishRegistration,
    removeDevice,
    sendTestPing,
  } = pushActions;
  const snapshotDate = snapshotSavedAt ? new Date(snapshotSavedAt) : null;
  const snapshotSavedLabel =
    snapshotDate && !Number.isNaN(snapshotDate.getTime())
      ? formatTimestamp(snapshotDate.toISOString(), user?.timezone ?? undefined)
      : null;
  const snapshotValue = !snapshotPersistStatus
    ? "Checking…"
    : snapshotPersistStatus.status === "cap"
      ? `Snapshot too large — offline copy may be stale${snapshotSavedLabel ? ` (last saved ${snapshotSavedLabel})` : ""}`
      : snapshotPersistStatus.status === "error"
        ? `Snapshot save failed — offline copy may be stale${snapshotSavedLabel ? ` (last saved ${snapshotSavedLabel})` : ""}`
        : snapshotSavedLabel
          ? `Last saved ${snapshotSavedLabel}`
          : "No offline snapshot saved yet";

  return (
    <div className="space-y-4">
      <div>
        <h2 className="serif text-22">Devices &amp; notifications</h2>
        <p className="mt-1 text-13 text-muted">
          Browser notifications and connected delivery channels.
        </p>
      </div>

      {push.ios && !push.standalone ? (
        <div
          className="rounded-md border border-warning/30 bg-warning-soft px-3 py-2.5 text-12 leading-relaxed text-warning"
          role="note"
        >
          iPhone/iPad detected in a browser tab. iOS push needs iOS 16.4+
          and an installed Home Screen app — install first, then enable
          notifications.{" "}
          <Link
            to="/install"
            className="font-semibold underline underline-offset-2"
          >
            Install help
          </Link>
        </div>
      ) : null}

      {!push.secureContext ? (
        <div
          className="rounded-md border border-warning/30 bg-warning-soft px-3 py-2.5 text-12 leading-relaxed text-warning"
          role="note"
        >
          <Lock className="mr-1 inline h-3.5 w-3.5" aria-hidden="true" />
          Browser Web Push, Service Worker offline precache, and Home Screen
          install require HTTPS. External notification channels below (ntfy /
          webhook) work over plain HTTP.
        </div>
      ) : null}

      <Panel
        title="This device"
        description="Push subscription and install state are checked at launch. A granted permission with a missing subscription is repaired automatically."
      >
        <div aria-live="polite">
          <Row
            label="Notifications"
            value={
              push.permission === "unsupported"
                ? "Unsupported browser"
                : push.permission === "default"
                  ? "Not asked yet"
                  : push.permission === "granted"
                    ? "Allowed"
                    : "Blocked"
            }
            status={
              <StatusPill tone={statusToneForPermission(push.permission)}>
                {push.permission}
              </StatusPill>
            }
          />
          <Row
            label="Push subscription"
            value={
              push.unconfigured
                ? "Not registered"
                : push.subscribed
                  ? "Registered"
                  : "Not registered"
            }
            status={
              push.unconfigured ? (
                <StatusPill tone="warning">unconfigured</StatusPill>
              ) : (
                <StatusPill tone={push.subscribed ? "success" : "warning"}>
                  {push.subscribed ? "subscribed" : "missing"}
                </StatusPill>
              )
            }
          />
          <Row
            label="Installed"
            value={push.standalone ? "Standalone window" : "Browser tab"}
            status={
              <StatusPill tone={push.standalone ? "success" : "muted"}>
                {push.standalone ? "installed" : "browser"}
              </StatusPill>
            }
          />
          <Row
            label="iOS"
            value={
              push.ios
                ? "Push requires a Home Screen install (16.4+)"
                : "Not an iOS device"
            }
          />
          <Row
            label="Connection"
            value={online ? "Online" : "Offline"}
            status={
              <StatusPill tone={online ? "success" : "warning"}>
                {online ? "online" : "offline"}
              </StatusPill>
            }
          />
          <Row
            label="Offline storage"
            value={
              !storageState || storageState.persisted === null
                ? "Unavailable in this browser"
                : storageState.persisted
                  ? "Protected from automatic clearing"
                  : "May be cleared by the browser"
            }
            status={
              <StatusPill
                tone={
                  storageState?.persisted
                    ? "success"
                    : storageState?.persisted === false
                      ? "warning"
                      : "muted"
                }
              >
                {storageState?.persisted === null || !storageState
                  ? "unavailable"
                  : storageState.persisted
                    ? "persisted"
                    : "not persisted"}
              </StatusPill>
            }
          />
          <Row
            label="Offline snapshot"
            value={<span className="tabular">{snapshotValue}</span>}
            status={
              !snapshotPersistStatus ? (
                <StatusPill tone="muted">checking</StatusPill>
              ) : snapshotPersistStatus.status === "cap" ? (
                <StatusPill tone="warning">too large</StatusPill>
              ) : snapshotPersistStatus.status === "error" ? (
                <StatusPill tone="danger">save failed</StatusPill>
              ) : (
                <StatusPill tone="success">saved</StatusPill>
              )
            }
          />
          <Row
            label="Storage used"
            value={
              storageState
                ? `${formatStorageBytes(storageState.usage)} of ${formatStorageBytes(storageState.quota)}`
                : "Checking…"
            }
          />
          {bootstrap?.tasksTruncated ? (
            <p className="mt-2 text-12 leading-relaxed text-warning">
              Offline snapshot includes first 5,000 of{" "}
              {(
                bootstrap.tasksTotal ?? bootstrap.tasks?.length ?? 0
              ).toLocaleString("en-US")}{" "}
              tasks
            </p>
          ) : null}
        </div>

        {push.error ? (
          <p role="alert" className="mt-3 text-12 leading-relaxed text-danger">
            {push.error}
          </p>
        ) : null}

        <div className="mt-4 flex flex-wrap gap-2">
          {push.permission === "default" && !push.subscribed ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void enableNotifications()}
              disabled={
                !push.supported ||
                !push.secureContext ||
                push.busy ||
                push.unconfigured
              }
              aria-busy={push.busy}
              title={
                push.unconfigured
                  ? "Web Push is not configured on this server"
                  : undefined
              }
            >
              <Bell className="h-4 w-4" aria-hidden="true" />
              {push.busy ? "Enabling…" : "Enable notifications"}
            </button>
          ) : null}
          {push.permission === "granted" && !push.subscribed ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void finishRegistration()}
              disabled={!push.secureContext || push.busy || push.unconfigured}
              aria-busy={push.busy}
              title={
                push.unconfigured
                  ? "Web Push is not configured on this server"
                  : undefined
              }
            >
              <Bell className="h-4 w-4" aria-hidden="true" />
              {push.busy ? "Registering…" : "Finish device registration"}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void sendTestPing()}
            disabled={!push.subscribed || push.busy || testBusy || push.unconfigured}
            aria-busy={testBusy}
            title={
              push.unconfigured
                ? "Web Push is not configured on this server"
                : push.subscribed
                  ? "Send an immediate TTL-0 test push"
                  : "Register this device first"
            }
          >
            <Bell className="h-4 w-4" aria-hidden="true" />
            {testBusy ? "Sending…" : "Send test ping"}
          </button>
          {push.subscribed ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => void removeDevice()}
              disabled={push.busy}
            >
              Remove this device
            </button>
          ) : null}
        </div>
        {push.unconfigured ? (
          <div
            className="mt-3 rounded-md border border-warning/30 bg-warning-soft px-3 py-2.5 text-12 leading-relaxed text-warning"
            role="note"
          >
            <p className="font-semibold">
              Not registered — Web Push is not configured on this server.
            </p>
            <p className="mt-1">
              Any subscription this browser already holds cannot receive
              pushes until the server is configured with VAPID keys.
              Reminders will wait inside the app. Once the server
              reports a key, launch resync registers this device again.
            </p>
          </div>
        ) : null}

        {/* Denied guidance composes with the unconfigured note above
            rather than being replaced by it: both fixes are the user's. */}
        {push.permission === "denied" ? (
          <div
            className="mt-3 rounded-md border border-danger/30 bg-danger-soft px-3 py-2.5 text-12 leading-relaxed text-danger"
            role="note"
          >
            <p className="font-semibold">
              Push is off. Reminders will wait inside the app.
            </p>
            <p className="mt-1">
              Re-enable notifications in your browser’s site settings
              (address bar → site settings → Notifications → Allow), then
              return here and register the device. Morrow will not ask
              again on its own.
            </p>
          </div>
        ) : push.unconfigured ? null : push.permission === "granted" && !push.subscribed ? (
          <p className="mt-3 text-12 leading-relaxed text-muted">
            Permission is granted but no subscription was found (iOS never
            reports replacements). Registration repairs itself at launch;
            the button above retries it now.
          </p>
        ) : !push.subscribed ? (
          <p className="mt-3 text-12 leading-relaxed text-muted">
            Notifications are asked for only when you tap the button —
            never at launch, never again after a denial.
          </p>
        ) : (
          <p className="mt-3 text-12 leading-relaxed text-muted">
            Registered. The test ping sends immediately (TTL 0) and the
            result is reported honestly. Per-task state lives in the
            delivery ledger on each task.
          </p>
        )}
        {isLocalhost ? (
          <p className="mt-3 rounded-md border border-hairline bg-canvas px-3 py-2.5 text-12 leading-relaxed text-muted" role="note">
            You are on localhost. Desktop Chrome/Firefox push works
            here, but Apple&apos;s push service rejects localhost and
            non-HTTPS origins: iPhone delivery needs this instance
            served over HTTPS with a real VAPID subject (a{" "}
            <code className="mono">mailto:</code> or{" "}
            <code className="mono">https:</code> contact). Until then,
            iOS reminders wait inside the app.
          </p>
        ) : null}
      </Panel>

      <SettingsNotificationTargetsPanel />

      <Panel title="Install" description="Installable on desktop and mobile.">
        <InstallHelp />
      </Panel>

      {isOwner ? (
        <>
          <QuietHoursPanel />

          <DigestPanel />
        </>
      ) : (
        <Panel
          title="Workspace delivery settings"
          description="Quiet hours and briefs are shared by everyone on this server."
        >
          <p className="text-13 leading-relaxed text-muted">
            The workspace owner manages these global delivery channels.
            Your own push devices and external channels above still work
            normally.
          </p>
        </Panel>
      )}
    </div>
  );
}
