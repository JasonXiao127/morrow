import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Bell,
  CloudDownload,
  Database,
  HardDrive,
  Info,
  KeyRound,
  Lock,
  LogOut,
  Monitor,
  Moon,
  Palette,
  PlugZap,
  ShieldCheck,
  Smartphone,
  Sun,
  Tag as TagIcon,
  UserRound,
} from "lucide-react";
import { toast } from "sonner";
import { apiErrorMessage, authApi, backupApi } from "@/api";
import { DialogFrame } from "@/components/DialogFrame";
import { announce } from "@/lib/announce";
import { InstallHelp } from "@/components/InstallHelp";
import { UpdateAvailable } from "@/components/UpdateAvailable";
import {
  BackupRestorePanel,
  CalendarIntegrationPanel,
  CaptureTokensPanel,
  DigestPanel,
  PasswordPanel,
  PeoplePanel,
  QuietHoursPanel,
  SessionsPanel,
  TagsSettingsPanel,
} from "@/components/SettingsExtras";
import { PageHeader } from "@/components/PageHeader";
import { HermesMcpPanel } from "@/components/settings/HermesMcpPanel";
import {
  OwnerOnlyNotice,
  Panel,
  Row,
  StatusPill,
} from "@/components/settings/SettingsPrimitives";
import { statusToneForPermission } from "@/lib/status";
import { useOnline } from "@/lib/hooks";
import { isLocalhostOrigin, usePushStatus } from "@/lib/push";
import {
  formatStorageBytes,
  getPersistedSnapshotTimestamp,
  getSnapshotPersistStatus,
  getStoragePersistenceState,
  requestPersistentStorage,
  type SnapshotPersistStatus,
  type StoragePersistenceState,
} from "@/lib/storage";
import {
  useAppData,
  useUpdateAccountTimezone,
  useUpdateSettings,
} from "@/lib/queries";
import { queryKeys } from "@/lib/query";
import { endSession } from "@/lib/session";
import { useTheme, type ThemePreference } from "@/lib/theme";
import {
  detectedTimezone,
  localTimeFor,
  timezoneList,
} from "@/lib/timezone";
import { cn, initials } from "@/lib/utils";
import { userDisplayName } from "@/lib/format";

type SettingsSection =
  | "account"
  | "timezone"
  | "mcp"
  | "devices"
  | "tags"
  | "integrations"
  | "backup"
  | "about";

const SECTIONS: Array<{
  id: SettingsSection;
  label: string;
  icon: ReactNode;
}> = [
  { id: "account", label: "Account", icon: <UserRound className="h-4 w-4" /> },
  { id: "timezone", label: "Timezone", icon: <Palette className="h-4 w-4" /> },
  { id: "mcp", label: "Hermes / MCP", icon: <PlugZap className="h-4 w-4" /> },
  { id: "devices", label: "Devices & notifications", icon: <Bell className="h-4 w-4" /> },
  { id: "tags", label: "Tags", icon: <TagIcon className="h-4 w-4" /> },
  { id: "integrations", label: "Integrations", icon: <KeyRound className="h-4 w-4" /> },
  { id: "backup", label: "Backup", icon: <HardDrive className="h-4 w-4" /> },
  { id: "about", label: "About", icon: <Info className="h-4 w-4" /> },
];

/** Global settings the server also restricts to the workspace owner. */
const OWNER_ONLY_SECTIONS: ReadonlySet<SettingsSection> = new Set([
  "timezone",
  "mcp",
  "backup",
]);

/** Old `/settings?section=ai` links land on the MCP panel, not Account. */
function resolveSection(value: string | null): SettingsSection {
  if (value === "ai") return "mcp";
  return SECTIONS.some((section) => section.id === value)
    ? (value as SettingsSection)
    : "account";
}


export function SettingsPage() {
  const navigate = useNavigate();
  const searchString = useRouterState({
    select: (state) => state.location.searchStr,
  });
  const requestedSection = new URLSearchParams(searchString).get("section");
  const section: SettingsSection = resolveSection(requestedSection);

  const { user, settings, bootstrap } = useAppData();
  const isOwner = user?.role === "owner";
  const perUserMcp = bootstrap?.mcpTenancy === "per_user";
  const visibleSections = SECTIONS.filter(
    (item) =>
      isOwner ||
      !OWNER_ONLY_SECTIONS.has(item.id) ||
      (item.id === "mcp" && perUserMcp),
  );
  const queryClient = useQueryClient();
  const updateSettings = useUpdateSettings();
  const push = usePushStatus();
  const online = useOnline();
  const [storageState, setStorageState] =
    useState<StoragePersistenceState | null>(null);
  const [snapshotPersistStatus, setSnapshotPersistStatus] =
    useState<SnapshotPersistStatus | null>(null);
  const [snapshotSavedAt, setSnapshotSavedAt] = useState<number | null>(null);

  // Refresh the offline-storage readout whenever Devices opens; the
  // persist() retry is silent (it never prompts) and protects the
  // IndexedDB outbox/bootstrap from eviction under storage pressure.
  useEffect(() => {
    if (section !== "devices") return;
    let cancelled = false;
    void (async () => {
      await requestPersistentStorage();
      const state = await getStoragePersistenceState();
      if (!cancelled) {
        setStorageState(state);
        setSnapshotPersistStatus(getSnapshotPersistStatus());
        setSnapshotSavedAt(getPersistedSnapshotTimestamp());
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [section]);
  const [isLocalhost] = useState(isLocalhostOrigin);
  const { preference, setPreference } = useTheme();
  const zones = useMemo(timezoneList, []);
  const detected = useMemo(detectedTimezone, []);

  const [timezone, setTimezone] = useState(
    () => settings.timezone || detected,
  );
  const [accountTimezone, setAccountTimezone] = useState(
    () => user?.timezone || detected,
  );
  const [signingOut, setSigningOut] = useState(false);
  const [weekStartsOn, setWeekStartsOn] = useState(
    settings["weekStartsOn"] === 1 ? 1 : 0,
  );
  const [defaultRemindTime, setDefaultRemindTime] = useState(
    typeof settings["defaultRemindTime"] === "string"
      ? (settings["defaultRemindTime"] as string)
      : "09:00",
  );

  useEffect(() => {
    setTimezone(settings.timezone || detected);
  }, [detected, settings.timezone]);

  useEffect(() => {
    setAccountTimezone(user?.timezone || detected);
  }, [detected, user?.timezone]);

  useEffect(() => {
    setWeekStartsOn(settings["weekStartsOn"] === 1 ? 1 : 0);
    setDefaultRemindTime(
      typeof settings["defaultRemindTime"] === "string"
        ? (settings["defaultRemindTime"] as string)
        : "09:00",
    );
  }, [settings]);

  // Account timezone queues offline (settings.patch target "me") via the
  // shared hook; online behavior (toast + bootstrap refresh) is unchanged.
  const updateMyTimezone = useUpdateAccountTimezone();

  const goToSection = (next: SettingsSection) => {
    void navigate({
      to: "/settings",
      search: { section: next },
      replace: true,
    });
  };

  const saveTimezone = async () => {
    try {
      await updateSettings.mutateAsync({ timezone });
    } catch {
      // The mutation surfaces a toast.
    }
  };

  const signOut = async () => {
    setSigningOut(true);
    try {
      await endSession();
      toast.success("Signed out.");
      void navigate({ to: "/login", replace: true });
    } finally {
      setSigningOut(false);
    }
  };

  const [testBusy, setTestBusy] = useState(false);
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const [snapshotPassword, setSnapshotPassword] = useState("");
  const [backupRuns, setBackupRuns] = useState<
    Array<{ id: string; name: string; createdAt: string; status: string }>
  >([]);
  const [backupRunsPending, setBackupRunsPending] = useState(false);

  const refreshBackupRuns = async () => {
    setBackupRunsPending(true);
    try {
      const result = await backupApi.runs();
      setBackupRuns(result.runs ?? []);
    } catch {
      // Backup ledger is best-effort; export still works without it.
    } finally {
      setBackupRunsPending(false);
    }
  };

  useEffect(() => {
    // Backup is owner-only. A member deep link must not fire /api/backup/runs.
    if (isOwner && section === "backup") void refreshBackupRuns();
  }, [isOwner, section]);

  const downloadBackup = async () => {
    if (!snapshotPassword) {
      toast.error("Confirm your password first.", {
        description: "Downloads need a fresh step-up. Enter your password above, then Download JSON.",
      });
      return;
    }
    try {
      await authApi.stepUp(snapshotPassword);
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
      // server caps are raised).
      const restorabilityHeader = response.headers.get(
        "x-morrow-backup-restorable",
      );
      if (restorabilityHeader === "false") {
        toast.error("Backup downloaded, but it exceeds the restore limits", {
          description:
            "This export is larger than the server's BACKUP_MAX_MB / BACKUP_MAX_NODES restore caps, so it cannot be restored as-is. Raise the caps or archive older data, then export again (see docs/SECURITY.md).",
        });
      } else if (restorabilityHeader === "unknown") {
        // Encrypted file the server cannot judge against the restore caps
        // (no restore identity on the server). Download still proceeds.
        toast.warning(
          "Downloaded, but Morrow could not check it against restore caps (encrypted file, no restore identity on the server). Keep the file and your identity together.",
        );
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

  const enableNotifications = async () => {
    // Never re-prompt after denial: Notification.requestPermission() after a
    // denial is a no-op in most browsers and an annoyance in all of them.
    if (push.permission === "denied") return;
    if (!push.secureContext) {
      toast.error("Push needs HTTPS", {
        description:
          "Open Morrow at its secure address before enabling notifications.",
      });
      return;
    }
    const result = await push.requestPermission();
    if (result === "granted") {
      const subscribedNow = await push.refresh();
      if (subscribedNow) {
        toast("Notifications allowed", {
          description: "This device is registered. Send a test ping to confirm.",
        });
      } else {
        toast("Notifications allowed", {
          description:
            "Permission granted but registration is missing — use “Finish device registration”.",
        });
      }
    } else if (result === "denied") {
      toast.error("Push is off", {
        description:
          "Re-enable notifications in your browser’s site settings, then return here.",
      });
    }
  };

  const finishRegistration = async () => {
    if (!push.secureContext) {
      toast.error("Push needs HTTPS", {
        description:
          "Open Morrow at its secure address before registering this device.",
      });
      return;
    }
    const subscription = await push.subscribe();
    await push.refresh();
    if (subscription) {
      toast.success("Device registered.", {
        description: "Send a test ping to confirm delivery.",
      });
    } else {
      toast.error("Registration failed", {
        description:
          push.error ??
          "Push permission was not granted or no service worker is active.",
      });
    }
  };

  const removeDevice = async () => {
    const removed = await push.unsubscribe();
    await push.refresh();
    if (removed) {
      toast.success("Device removed.", {
        description: "This browser will no longer receive pushes.",
      });
    } else {
      toast.error("Could not remove this device.", {
        description: push.error ?? undefined,
      });
    }
  };

  const sendTestPing = async () => {
    setTestBusy(true);
    try {
      const result = await push.sendTest();
      const sent = result.sent ?? 0;
      const failed = result.failed ?? 0;
      const disabled = result.disabled ?? 0;
      if (sent > 0) {
        toast.success(`Test push sent to ${sent} ${sent === 1 ? "device" : "devices"}.`, {
          description:
            failed + disabled > 0
              ? `${failed} failed, ${disabled} disabled. Check the ledger on a task.`
              : "It should arrive within seconds. Check the ledger on a task.",
        });
      } else {
        toast.error("Test push did not send.", {
          description:
            failed > 0 || disabled > 0
              ? `${failed} failed, ${disabled} disabled.`
              : "No push devices are registered for this account.",
        });
      }
    } catch (error) {
      toast.error(apiErrorMessage(error));
    } finally {
      setTestBusy(false);
    }
  };

  const lastBackup = backupRuns.length > 0 ? backupRuns[0]?.createdAt ?? null : null;
  const lastBackupEncrypted =
    backupRuns[0]?.name.endsWith(".json.age") ?? false;

  const themeOptions: Array<{
    id: ThemePreference;
    label: string;
    icon: ReactNode;
  }> = [
    { id: "light", label: "Paper", icon: <Sun className="h-4 w-4" /> },
    { id: "dark", label: "Lamp", icon: <Moon className="h-4 w-4" /> },
    { id: "system", label: "System", icon: <Monitor className="h-4 w-4" /> },
  ];

  return (
    <div className="mx-auto w-full max-w-5xl px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8">
      <PageHeader
        eyebrow={<span className="label-caps">Morrow · v1.1</span>}
        title="Settings"
        description="Account, time, Hermes, delivery, and the quiet parts."
      />

      <div className="mt-6 grid gap-7 md:grid-cols-[190px_minmax(0,1fr)]">
        <nav
          aria-label="Settings sections"
          className="min-w-0 md:sticky md:top-6 md:self-start"
        >
          <ul className="flex gap-1 overflow-x-auto pb-1 md:flex-col md:overflow-visible md:pb-0">
            {visibleSections.map((item) => {
              const active = section === item.id;
              return (
                <li key={item.id} className="shrink-0 md:w-full">
                  <button
                    type="button"
                    onClick={() => goToSection(item.id)}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "flex min-h-11 w-full items-center gap-2 whitespace-nowrap rounded-md px-3 text-13 transition-colors",
                      active
                        ? "bg-accent-soft font-semibold text-accent"
                        : "text-muted hover:bg-selection hover:text-ink",
                    )}
                  >
                    <span aria-hidden="true">{item.icon}</span>
                    {item.label}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="min-w-0">
          {!isOwner &&
          OWNER_ONLY_SECTIONS.has(section) &&
          !(section === "mcp" && perUserMcp) ? (
            <OwnerOnlyNotice
              title={
                section === "mcp"
                  ? "Hermes / MCP"
                  : section === "backup"
                    ? "Backup"
                    : "Timezone"
              }
            />
          ) : null}

          {section === "account" ? (
            <div className="space-y-4">
              <div>
                <h2 className="serif text-22">Account</h2>
                <p className="mt-1 text-13 text-muted">
                  {isOwner
                    ? "Your account. Add more people below; each account starts private."
                    : "Your account. The workspace owner manages additional people."}
                </p>
              </div>

              <Panel title="Signed in">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="flex h-11 w-11 items-center justify-center rounded-full border border-hairline bg-accent-soft text-13 font-semibold text-accent">
                    {initials(userDisplayName(user))}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-13 font-medium text-ink">
                      {userDisplayName(user)}
                    </p>
                    <p className="truncate text-12 text-muted">
                      {user?.email || "Local account · no email"}
                    </p>
                  </div>
                  <StatusPill tone="success">Local</StatusPill>
                </div>
                <div className="mt-4">
                  <Row label="Username" value={user?.username || "owner"} />
                  <Row label="Session" value="7-day idle · 30-day absolute" />
                  <Row label="Workspace" value="Self-hosted · private accounts" />
                </div>
                <div className="mt-4">
                  <label htmlFor="account-timezone" className="field-label">
                    Account timezone
                  </label>
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <select
                      id="account-timezone"
                      className="select w-full min-w-0 flex-1"
                      value={accountTimezone}
                      onChange={(event) =>
                        setAccountTimezone(event.target.value)
                      }
                    >
                      {zones.map((zone) => (
                        <option key={zone} value={zone}>
                          {zone.replace(/_/g, " ")}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() =>
                        updateMyTimezone.mutate(accountTimezone)
                      }
                      disabled={
                        updateMyTimezone.isPending ||
                        accountTimezone === (user?.timezone || detected)
                      }
                      aria-busy={updateMyTimezone.isPending}
                    >
                      {updateMyTimezone.isPending ? "Saving…" : "Save timezone"}
                    </button>
                  </div>
                  <p className="mt-2 text-12 leading-relaxed text-muted">
                    Your reminders, recurrence fallback and shared-list quiet
                    hours are resolved in this zone. {localTimeFor(accountTimezone)} now.
                  </p>
                </div>
                {isOwner || perUserMcp ? (
                  <div className="mt-5 border-t border-hairline pt-4">
                    <p className="text-13 font-semibold text-ink">
                      Calendar & reminders
                    </p>
                    <div className="mt-2 grid gap-3 sm:grid-cols-2">
                      <label className="grid gap-1">
                        <span className="field-label">Week starts on</span>
                        <select
                          className="select"
                          value={weekStartsOn}
                          onChange={(event) =>
                            setWeekStartsOn(
                              event.target.value === "1" ? 1 : 0,
                            )
                          }
                        >
                          <option value={0}>Sunday</option>
                          <option value={1}>Monday</option>
                        </select>
                      </label>
                      <label className="grid gap-1">
                        <span className="field-label">
                          Default reminder time
                        </span>
                        <input
                          type="time"
                          className="input"
                          value={defaultRemindTime}
                          onChange={(event) =>
                            setDefaultRemindTime(event.target.value)
                          }
                        />
                      </label>
                    </div>
                    <div className="mt-2 flex justify-end">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={updateSettings.isPending}
                        onClick={() =>
                          updateSettings.mutate({
                            weekStartsOn,
                            defaultRemindTime,
                          })
                        }
                      >
                        Save preferences
                      </button>
                    </div>
                  </div>
                ) : null}
                <button
                  type="button"
                  className="btn btn-danger mt-4"
                  onClick={() => void signOut()}
                  disabled={signingOut}
                >
                  <LogOut className="h-4 w-4" aria-hidden="true" />
                  {signingOut ? "Signing out…" : "Sign out"}
                </button>
              </Panel>

              <PasswordPanel />

              <SessionsPanel />

              {isOwner ? <PeoplePanel /> : null}
            </div>
          ) : null}

          {isOwner && section === "timezone" ? (
            <div className="space-y-4">
              <div>
                <h2 className="serif text-22">Timezone</h2>
                <p className="mt-1 text-13 text-muted">
                  Floating local times are resolved here. Past occurrences keep
                  their original keys.
                </p>
              </div>
              <Panel
                title="Workspace default timezone"
                description="Seeds new accounts and the owner-only agent fallback. Each person's Account timezone controls their own reminders."
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                  <div className="min-w-0 flex-1">
                    <label htmlFor="settings-timezone" className="field-label">
                      Timezone
                    </label>
                    <select
                      id="settings-timezone"
                      className="select w-full"
                      value={timezone}
                      onChange={(event) => setTimezone(event.target.value)}
                    >
                      {zones.map((zone) => (
                        <option key={zone} value={zone}>
                          {zone.replace(/_/g, " ")}
                        </option>
                      ))}
                    </select>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void saveTimezone()}
                    disabled={
                      updateSettings.isPending || timezone === settings.timezone
                    }
                    aria-busy={updateSettings.isPending}
                  >
                    {updateSettings.isPending ? "Saving…" : "Save timezone"}
                  </button>
                </div>
                <div className="mt-4 rounded-md border border-hairline bg-canvas px-3 py-2.5">
                  <p className="text-12 text-muted">Local time now</p>
                  <p className="mono mt-0.5 text-15 text-ink">
                    {localTimeFor(timezone)}
                  </p>
                </div>
                <p className="mt-3 text-12 leading-relaxed text-muted">
                  Server timestamps stay UTC. All-day tasks keep a local date and
                  never cross a UTC midnight.
                </p>
              </Panel>
            </div>
          ) : null}

          {section === "mcp" && (isOwner || perUserMcp) ? (
            <div className="space-y-4">
              <div>
                <h2 className="serif text-22">Hermes / MCP</h2>
                <p className="mt-1 text-13 text-muted">
                  Optional. Reminders, recurrence, push, CalDAV, and backups
                  keep working with MCP disabled and no AI runtime.
                </p>
              </div>
              <HermesMcpPanel isOwner={isOwner} />
            </div>
          ) : null}

          {section === "devices" ? (
            <div className="space-y-4">
              <div>
                <h2 className="serif text-22">Devices &amp; notifications</h2>
                <p className="mt-1 text-13 text-muted">
                  Reminders stay inside the app until push is connected. No fake
                  “all set.”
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
                  Push needs a secure HTTPS origin. Open Morrow at its HTTPS
                  address (not a plain HTTP LAN address) before enabling
                  notifications.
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
                    label="Last sync"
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
                    value={
                      !snapshotPersistStatus
                        ? "Checking…"
                        : snapshotPersistStatus.status === "cap"
                          ? `Snapshot too large — offline copy may be stale${snapshotSavedAt ? ` (last saved ${new Date(snapshotSavedAt).toLocaleString()})` : ""}`
                          : snapshotPersistStatus.status === "error"
                            ? `Snapshot save failed — offline copy may be stale${snapshotSavedAt ? ` (last saved ${new Date(snapshotSavedAt).toLocaleString()})` : ""}`
                            : snapshotSavedAt
                              ? `Last saved ${new Date(snapshotSavedAt).toLocaleString()}`
                              : "No offline snapshot saved yet"
                    }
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
                    Your own push devices above still work normally.
                  </p>
                </Panel>
              )}
            </div>
          ) : null}

          {section === "tags" ? (
            <div className="space-y-4">
              <div>
                <h2 className="serif text-22">Tags</h2>
                <p className="mt-1 text-13 text-muted">
                  Group reminders across lists with reusable labels.
                </p>
              </div>
              <TagsSettingsPanel />
            </div>
          ) : null}

          {section === "integrations" ? (
            <div className="space-y-4">
              <div>
                <h2 className="serif text-22">Integrations</h2>
                <p className="mt-1 text-13 text-muted">
                  Capture reminders from Shortcuts, Siri, voice, and scripts.
                </p>
              </div>
              <CaptureTokensPanel />

              <CalendarIntegrationPanel />
            </div>
          ) : null}

          {isOwner && section === "backup" ? (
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
                          ? new Date(lastBackup).toLocaleString()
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
                  Downloads are plain JSON unless BACKUP_AGE_RECIPIENT is
                  set on the server.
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
          ) : null}

          {section === "about" ? (
            <div className="space-y-4">
              <div>
                <h2 className="serif text-22">About</h2>
                <p className="mt-1 text-13 text-muted">
                  A small, self-hosted reminder app. No feed, no algorithm.
                </p>
              </div>

              <Panel title="Appearance" description="Theme follows the system unless you choose otherwise.">
                <div className="grid grid-cols-3 gap-2">
                  {themeOptions.map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      aria-pressed={preference === option.id}
                      onClick={() => setPreference(option.id)}
                      className="flex min-h-16 flex-col items-center justify-center gap-1.5 rounded-md border border-hairline bg-canvas text-12 text-muted hover:border-hairline-strong aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-accent"
                    >
                      {option.icon}
                      {option.label}
                    </button>
                  ))}
                </div>
              </Panel>

              <Panel title="This build">
                <UpdateAvailable />
                <div>
                  <Row label="Version" value="1.1.0" />
                  <Row label="Mode" value={push.standalone ? "Installed PWA" : "Browser"} />
                  <Row
                    label="Service worker"
                    value={
                      "serviceWorker" in navigator
                        ? "Supported"
                        : "Unsupported in this browser"
                    }
                  />
                  <Row label="Deployment" value="Self-hosted · private accounts" />
                  <Row label="Data" value="SQLite on your volume · JSON backups" />
                </div>
                <div className="mt-4 flex flex-wrap gap-2">
                  <Link to="/install" className="btn btn-secondary">
                    <Smartphone className="h-4 w-4" aria-hidden="true" />
                    Install help
                  </Link>
                  <Link to="/trash" className="btn btn-secondary">
                    Recently deleted
                  </Link>
                </div>
              </Panel>

              <div className="flex items-start gap-3 rounded-md border border-hairline bg-surface p-4 text-12 leading-relaxed text-muted">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden="true" />
                <p>
                  Session cookies are HttpOnly and SameSite=Strict. Local caches
                  and the offline outbox are purged on sign-out. Reminder delivery
                  is at-least-once, never “exactly once.”
                </p>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
