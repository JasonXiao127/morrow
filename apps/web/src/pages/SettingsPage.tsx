import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import * as Switch from "@radix-ui/react-switch";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Bell,
  CloudDownload,
  Copy,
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
import { apiErrorMessage, authApi, backupApi, userApi } from "@/api";
import { DialogFrame } from "@/components/DialogFrame";
import { announce } from "@/lib/announce";
import { InstallHelp } from "@/components/InstallHelp";
import { UpdateAvailable } from "@/components/UpdateAvailable";
import {
  BackupRestorePanel,
  CalendarIntegrationPanel,
  CaptureTokensPanel,
  DigestPanel,
  NtfyPanel,
  PasswordPanel,
  PeoplePanel,
  QuietHoursPanel,
  SessionsPanel,
  TagsSettingsPanel,
} from "@/components/SettingsExtras";
import { PageHeader } from "@/components/PageHeader";
import {
  OwnerOnlyNotice,
  Panel,
  Row,
  StatusPill,
} from "@/components/settings/SettingsPrimitives";
import { statusToneForPermission } from "@/lib/status";
import { useOnline } from "@/lib/hooks";
import { isLocalhostOrigin, usePushStatus } from "@/lib/push";
import { useAppData, useUpdateSettings } from "@/lib/queries";
import { queryKeys } from "@/lib/query";
import {
  copyToClipboard,
  hermesConfigSnippet,
  MCP_DEFAULT_URL,
  MCP_TOOL_NAMES,
  useMcpStatus,
  useRevokeMcpToken,
  useRotateMcpToken,
  useToggleMcp,
  type McpToken,
} from "@/lib/mcp";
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

function formatTimestamp(value: string | null): string {
  if (!value) return "Never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function McpTokenList({
  tokens,
  onRevoke,
  revokingId,
}: {
  tokens: McpToken[];
  onRevoke: (token: McpToken) => void;
  revokingId: string | null;
}) {
  if (tokens.length === 0) {
    return (
      <div className="rounded-md border border-dashed border-hairline-strong bg-canvas px-3 py-3 text-12 leading-relaxed text-muted">
        <p className="font-semibold text-ink-soft">No tokens yet.</p>
        <p className="mt-1">
          A zero-token MCP listener still starts and rejects every request with
          401. Mint a token to connect Hermes; no restart is needed.
        </p>
      </div>
    );
  }

  return (
    <ul className="divide-y divide-[var(--hairline)] rounded-md border border-hairline">
      {tokens.map((token) => (
        <li
          key={token.id}
          data-testid="mcp-token-row"
          className="flex flex-wrap items-start gap-3 px-3 py-3"
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-13 font-semibold text-ink">{token.name}</p>
              <StatusPill tone={token.revokedAt ? "danger" : "success"}>
                {token.revokedAt ? "revoked" : "active"}
              </StatusPill>
            </div>
            <p className="mono mt-0.5 truncate text-12 text-muted">{token.id}</p>
            <p className="mt-1 text-12 leading-relaxed text-muted">
              Created {formatTimestamp(token.createdAt)} · Last used{" "}
              {token.lastUsedAt ? formatTimestamp(token.lastUsedAt) : "never"}
              {token.revokedAt
                ? ` · Revoked ${formatTimestamp(token.revokedAt)}`
                : ""}
            </p>
            <p className="mt-0.5 text-12 text-faint">
              Scopes: {token.scopes.join(", ") || "none"}
              {token.expiresAt
                ? ` · Expires ${formatTimestamp(token.expiresAt)}`
                : ""}
            </p>
          </div>
          {token.revokedAt ? null : (
            <button
              type="button"
              className="btn btn-ghost min-h-11 px-2 text-12 text-danger"
              onClick={() => onRevoke(token)}
              disabled={revokingId !== null}
              aria-busy={revokingId === token.id}
            >
              Revoke
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

function HermesMcpPanel() {
  const statusQuery = useMcpStatus();
  const toggle = useToggleMcp();
  const rotate = useRotateMcpToken();
  const revoke = useRevokeMcpToken();
  const [password, setPassword] = useState("");
  const [plaintext, setPlaintext] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  const status = statusQuery.data;
  const tokens = status?.tokens ?? [];
  const activeTokens = tokens.filter((token) => !token.revokedAt);
  const snippet = hermesConfigSnippet(plaintext);

  const confirmStepUp = async (): Promise<boolean> => {
    if (!password) {
      toast.error("Enter your Morrow password first.", {
        description: "MCP changes need a fresh step-up confirmation.",
      });
      return false;
    }
    try {
      await authApi.stepUp(password);
      return true;
    } catch (error) {
      toast.error(apiErrorMessage(error));
      return false;
    }
  };

  const toggleListener = async (enabled: boolean): Promise<void> => {
    if (!(await confirmStepUp())) return;
    toggle.mutate(enabled);
  };

  const mintToken = async (): Promise<void> => {
    if (!(await confirmStepUp())) return;
    rotate.mutate(undefined, {
      onSuccess: (result) => {
        setPlaintext(result.token);
        setCopiedField(null);
      },
    });
  };

  const revokeToken = async (token: McpToken): Promise<void> => {
    if (!(await confirmStepUp())) return;
    revoke.mutate(token.id);
  };

  const copy = async (value: string, field: string): Promise<void> => {
    const copied = await copyToClipboard(value);
    setCopiedField(copied ? field : null);
    if (copied) {
      toast.success("Copied to clipboard.");
    } else {
      toast.error("Couldn’t copy automatically.", {
        description: "Select the text and copy it manually.",
      });
    }
  };

  return (
    <Panel
      title="Hermes / MCP"
      description="Hermes is an external agent. Morrow exposes its 11 reminder tools over MCP and keeps every bulk change as a proposal you approve; there is no delete, shell, file, or web tool."
    >
      {statusQuery.isPending ? (
        <div className="space-y-2" aria-busy="true" aria-live="polite">
          <div className="skeleton h-11 w-full" />
          <div className="skeleton h-11 w-full" />
        </div>
      ) : statusQuery.isError ? (
        <div role="alert" className="text-12 leading-relaxed text-danger">
          <p>Couldn’t load MCP status: {apiErrorMessage(statusQuery.error)}</p>
          <button
            type="button"
            className="btn btn-secondary mt-2"
            onClick={() => void statusQuery.refetch()}
          >
            Try again
          </button>
        </div>
      ) : (
        <>
          <div className="rounded-md border border-hairline bg-canvas px-3 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-13 font-medium text-ink">
                  MCP listener enabled
                </p>
                <p className="mt-0.5 text-12 leading-relaxed text-muted">
                  A kill switch for new MCP requests. A deployment-level{" "}
                  <code className="mono text-12">MCP_ENABLED=false</code> always
                  wins, and revoking tokens never touches your reminders.
                </p>
              </div>
              <Switch.Root
                checked={Boolean(status?.enabled)}
                disabled={toggle.isPending}
                onCheckedChange={(checked) => void toggleListener(checked)}
                aria-label="Enable MCP listener"
                className="relative h-6 w-10 shrink-0 rounded-full bg-hairline-strong before:absolute before:-inset-[10px] before:content-[''] data-[state=checked]:bg-accent disabled:opacity-60"
              >
                <Switch.Thumb className="block h-5 w-5 translate-x-0.5 rounded-full bg-canvas transition-transform data-[state=checked]:translate-x-[18px]" />
              </Switch.Root>
            </div>
            <div className="mt-3">
              <Row
                label="Endpoint"
                value={<span className="mono text-12">{MCP_DEFAULT_URL}</span>}
                status={
                  <StatusPill tone={status?.enabled ? "success" : "muted"}>
                    {status?.enabled ? "on" : "off"}
                  </StatusPill>
                }
              />
              <Row
                label="Tool surface"
                value={`${MCP_TOOL_NAMES.length} reminders_* tools · propose-only for bulk changes`}
              />
              <Row label="Owner" value="Workspace owner only" />
            </div>
          </div>

          <div className="mt-4">
            <label htmlFor="mcp-step-up-password" className="field-label">
              Morrow password (for MCP changes)
            </label>
            <input
              id="mcp-step-up-password"
              type="password"
              className="input"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              placeholder="Your Morrow password"
            />
            <p className="field-help">
              Minting, rotating, revoking, and the kill switch need a fresh
              step-up confirmation. The password stays in this page only.
            </p>
          </div>

          <div className="mt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-13 font-semibold text-ink">Tokens</h4>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void mintToken()}
                disabled={rotate.isPending}
                aria-busy={rotate.isPending}
              >
                {rotate.isPending
                  ? "Minting…"
                  : activeTokens.length > 0
                    ? "Rotate token"
                    : "Mint token"}
              </button>
            </div>
            <p className="mt-1 text-12 leading-relaxed text-muted">
              Rotating revokes every live token, including a{" "}
              <code className="mono text-12">REMINDERS_MCP_TOKEN</code>{" "}
              bootstrap. Existing Hermes configs must be updated.
            </p>
            <div className="mt-3">
              <McpTokenList
                tokens={tokens}
                onRevoke={(token) => void revokeToken(token)}
                revokingId={revoke.isPending ? (revoke.variables ?? null) : null}
              />
            </div>
          </div>

          {plaintext ? (
            <div
              className="mt-4 rounded-md border border-warning/30 bg-warning-soft px-3 py-3"
              role="note"
            >
              <p className="text-13 font-semibold text-warning">
                Copy this token now.
              </p>
              <p className="mt-1 text-12 leading-relaxed text-warning">
                Morrow stores only a SHA-256 hash. The plaintext is never shown
                again, and rotating it revokes the previous token.
              </p>
              <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
                <input
                  id="mcp-token-plaintext"
                  className="input mono min-w-0 flex-1 text-12"
                  value={plaintext}
                  readOnly
                  aria-label="New MCP token"
                  onFocus={(event) => event.currentTarget.select()}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void copy(plaintext, "token")}
                >
                  <Copy className="h-4 w-4" aria-hidden="true" />
                  {copiedField === "token" ? "Copied" : "Copy token"}
                </button>
              </div>
            </div>
          ) : null}

          <div className="mt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-13 font-semibold text-ink">
                Hermes config snippet
              </h4>
              <button
                type="button"
                className="btn btn-ghost min-h-11 px-2 text-12"
                onClick={() => void copy(snippet, "snippet")}
              >
                <Copy className="h-4 w-4" aria-hidden="true" />
                {copiedField === "snippet" ? "Copied" : "Copy config"}
              </button>
            </div>
            <pre
              id="mcp-config-snippet"
              className="mono mt-2 max-h-72 overflow-auto rounded-md border border-hairline bg-canvas px-3 py-3 text-12 leading-relaxed text-ink-soft"
            >
              {snippet}
            </pre>
            <p className="mt-2 text-12 leading-relaxed text-muted">
              Use <code className="mono text-12">127.0.0.1:3001</code> for a
              host-run Hermes. In Docker, use the Compose service address on the{" "}
              <code className="mono text-12">agent</code> network and add that
              hostname to <code className="mono text-12">MCP_ALLOWED_HOSTS</code>
              . Never attach this server to a general shell or web profile.
            </p>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <Link to="/proposals" className="btn btn-secondary">
              <ShieldCheck className="h-4 w-4" aria-hidden="true" />
              Open proposal inbox
            </Link>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => void statusQuery.refetch()}
            >
              Refresh status
            </button>
          </div>
        </>
      )}
    </Panel>
  );
}

export function SettingsPage() {
  const navigate = useNavigate();
  const searchString = useRouterState({
    select: (state) => state.location.searchStr,
  });
  const requestedSection = new URLSearchParams(searchString).get("section");
  const section: SettingsSection = resolveSection(requestedSection);

  const { user, settings } = useAppData();
  const isOwner = user?.role === "owner";
  const visibleSections = SECTIONS.filter(
    (item) => isOwner || !OWNER_ONLY_SECTIONS.has(item.id),
  );
  const queryClient = useQueryClient();
  const updateSettings = useUpdateSettings();
  const push = usePushStatus();
  const online = useOnline();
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

  useEffect(() => {
    setTimezone(settings.timezone || detected);
  }, [detected, settings.timezone]);

  useEffect(() => {
    setAccountTimezone(user?.timezone || detected);
  }, [detected, user?.timezone]);

  const updateMyTimezone = useMutation({
    mutationFn: (next: string) => userApi.updateTimezone(next),
    onSuccess: async () => {
      toast.success("Account timezone saved.");
      await queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap });
    },
    onError: (error: unknown) => {
      toast.error(apiErrorMessage(error));
    },
  });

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
        description: "Downloads need a fresh step-up. Enter your password below.",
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
      try {
        await backupApi.run();
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          (error as { code?: string }).code === "step_up_required"
        ) {
          if (!snapshotPassword) {
            toast.error("Confirm your password first.", {
              description: "Enter your Morrow password below, then Snapshot now.",
            });
            return;
          }
          await authApi.stepUp(snapshotPassword);
          setSnapshotPassword("");
          await backupApi.run();
        } else {
          throw error;
        }
      }
      await Promise.all([queryClient.invalidateQueries(), refreshBackupRuns()]);
      toast.success("Snapshot saved.", {
        description: "A fresh backup is recorded below.",
      });
      announce("Backup snapshot saved.");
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
        eyebrow={<span className="label-caps">Morrow · v0.3</span>}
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
          {!isOwner && OWNER_ONLY_SECTIONS.has(section) ? (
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

          {isOwner && section === "mcp" ? (
            <div className="space-y-4">
              <div>
                <h2 className="serif text-22">Hermes / MCP</h2>
                <p className="mt-1 text-13 text-muted">
                  Optional. Reminders, recurrence, push, CalDAV, and backups
                  keep working with MCP disabled and no AI runtime.
                </p>
              </div>
              <HermesMcpPanel />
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
                    value={push.subscribed ? "Registered" : "Not registered"}
                    status={
                      <StatusPill tone={push.subscribed ? "success" : "warning"}>
                        {push.subscribed ? "subscribed" : "missing"}
                      </StatusPill>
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
                      disabled={!push.supported || !push.secureContext || push.busy}
                      aria-busy={push.busy}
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
                      disabled={!push.secureContext || push.busy}
                      aria-busy={push.busy}
                    >
                      <Bell className="h-4 w-4" aria-hidden="true" />
                      {push.busy ? "Registering…" : "Finish device registration"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void sendTestPing()}
                    disabled={!push.subscribed || push.busy || testBusy}
                    aria-busy={testBusy}
                    title={
                      push.subscribed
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
                ) : push.permission === "granted" && !push.subscribed ? (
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

                  <NtfyPanel />
                </>
              ) : (
                <Panel
                  title="Workspace delivery settings"
                  description="Quiet hours, briefs, and ntfy are shared by everyone on this server."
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
                    label="Last backup"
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
                  <Row label="Format" value="morrow.backup · schema 3 · SHA-256 / age" />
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
                <div className="mt-3">
                  <label htmlFor="snapshot-password" className="field-label">
                    Password (for Snapshot now)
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
                  <Row label="Version" value="0.3.0" status={<StatusPill tone="muted">Beta</StatusPill>} />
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
