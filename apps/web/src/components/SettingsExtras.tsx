import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Copy,
  KeyRound,
  Plus,
  Power,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Tag as TagIcon,
  Trash2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { authApi, userApi, type Tag } from "@/api";
import { apiErrorMessage } from "@/api";
import { formatTimestamp } from "@/lib/format";
import { copyToClipboard } from "@/lib/mcp";
import { useAppData, useUpdateSettings } from "@/lib/queries";
import { Panel } from "@/components/settings/SettingsPrimitives";
import {
  useBackupImport,
  useCaptureTokenMutations,
  useCaptureTokens,
  useCreateTag,
  useDeleteTag,
  useSessionMutations,
  useSessions,
  useTags,
  useUpdateTag,
} from "@/lib/product";

function describeUserAgent(raw: string | null | undefined): string {
  const ua = (raw ?? "").trim();
  if (!ua) return "Unknown device";
  const browser =
    /Edg\//.test(ua)
      ? "Edge"
      : /OPR\//.test(ua)
        ? "Opera"
        : /Chrome\/|CriOS\//.test(ua)
          ? "Chrome"
          : /Firefox\/|FxiOS\//.test(ua)
            ? "Firefox"
            : /Safari\//.test(ua)
              ? "Safari"
              : null;
  const os =
    /Android/.test(ua)
      ? "Android"
      : /iPhone|iPad|iPod/.test(ua)
        ? "iOS"
        : /CrOS/.test(ua)
          ? "ChromeOS"
          : /Windows NT/.test(ua)
            ? "Windows"
            : /Mac OS X|Macintosh/.test(ua)
              ? "macOS"
              : /Linux|X11/.test(ua)
                ? "Linux"
                : null;
  if (browser && os) return `${browser} on ${os}`;
  if (browser) return browser;
  if (os) return os;
  return ua;
}

export function PasswordPanel() {
  const { changePassword } = useSessionMutations();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setError(null);
    if (newPassword.length < 12) {
      setError("New password must be at least 12 characters.");
      return;
    }
    if (newPassword !== confirm) {
      setError("The new passwords do not match.");
      return;
    }
    try {
      await changePassword.mutateAsync({ currentPassword, newPassword });
      setCurrentPassword("");
      setNewPassword("");
      setConfirm("");
    } catch (err) {
      setError(apiErrorMessage(err));
    }
  };

  return (
    <Panel
      title="Password"
      description="Changing your password signs out every other session."
    >
      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label className="oc-field grid gap-1.5 sm:col-span-2">
          <span className="field-label">Current password</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
          />
        </label>
        <label className="grid gap-1.5">
          <span className="field-label">New password</span>
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
          />
        </label>
        <label className="grid gap-1.5">
          <span className="field-label">Confirm new password</span>
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
          />
        </label>
        {error ? (
          <p role="alert" className="text-13 text-danger sm:col-span-2">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end sm:col-span-2">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={changePassword.isPending || !currentPassword || !newPassword}
          >
            <KeyRound className="h-4 w-4" aria-hidden="true" />
            {changePassword.isPending ? "Saving…" : "Change password"}
          </button>
        </div>
      </form>
    </Panel>
  );
}

export function SessionsPanel() {
  const query = useSessions();
  const { user } = useAppData();
  const timeZone = user?.timezone ?? undefined;
  const { revoke } = useSessionMutations();
  const [password, setPassword] = useState("");
  const revokeOther = async (id: string): Promise<void> => {
    if (!password) {
      toast.error("Enter your Morrow password first.", {
        description: "Revoking another device needs a fresh step-up.",
      });
      return;
    }
    try {
      await authApi.stepUp(password);
      revoke.mutate(id);
    } catch {
      toast.error("That password didn't match.");
    }
  };
  return (
    <Panel
      title="Signed-in sessions"
      description="Revoke a device you no longer use. Revoking another device needs a fresh password step-up."
    >
      <div className="mb-3">
        <label htmlFor="sessions-step-up" className="field-label">
          Password (step-up)
        </label>
        <input
          id="sessions-step-up"
          type="password"
          className="input"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoComplete="current-password"
          placeholder="Your Morrow password"
        />
      </div>
      <div className="space-y-2">
        {(query.data ?? []).map((session) => {
          const rawAgent = session.userAgent?.trim() || null;
          const deviceLabel = describeUserAgent(rawAgent);
          return (
            <div
              key={session.id}
              className="flex flex-wrap items-start gap-2 rounded-md border border-hairline bg-canvas px-3 py-2"
            >
              <Smartphone
                className="mt-0.5 h-4 w-4 shrink-0 text-muted"
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p
                    className="truncate text-13 text-ink-soft"
                    title={rawAgent ?? undefined}
                  >
                    {deviceLabel}
                  </p>
                  {session.current ? (
                    <span className="inline-flex shrink-0 items-center rounded-full border border-success/30 bg-success-soft px-2 py-0.5 text-12 font-medium text-success">
                      This device
                    </span>
                  ) : null}
                </div>
                <p className="mt-0.5 flex flex-wrap gap-x-1 text-12 text-faint tabular">
                  <span className="whitespace-nowrap">
                    Last seen {formatTimestamp(session.lastSeenAt, timeZone)}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="whitespace-nowrap">
                    expires {formatTimestamp(session.expiresAt, timeZone)}
                  </span>
                </p>
              </div>
              {session.current ? null : (
                <button
                  type="button"
                  className="btn btn-ghost min-h-11 px-2 text-12 text-danger"
                  onClick={() => void revokeOther(session.id)}
                  disabled={revoke.isPending}
                  aria-label={`Revoke session for ${deviceLabel} (last seen ${formatTimestamp(session.lastSeenAt, timeZone)})`}
                >
                  Revoke
                </button>
              )}
            </div>
          );
        })}
        {query.data?.length === 0 ? (
          <p className="text-13 text-muted">No active sessions.</p>
        ) : null}
      </div>
    </Panel>
  );
}

export function PeoplePanel() {
  const { settings } = useAppData();
  const queryClient = useQueryClient();
  const users = useQuery({
    queryKey: ["users"],
    queryFn: () => userApi.list(),
    staleTime: 15_000,
  });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [stepUpPassword, setStepUpPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    setError(null);
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(username.trim())) {
      setError("Username must be 2–64 letters, numbers, dots, underscores, or hyphens.");
      return;
    }
    if (password.length < 12) {
      setError("Password must be at least 12 characters.");
      return;
    }
    if (!stepUpPassword) {
      setError("Confirm your own password to add an account.");
      return;
    }
    setBusy(true);
    try {
      await authApi.stepUp(stepUpPassword);
      await userApi.create({
        username: username.trim().toLowerCase(),
        password,
        timezone: settings.timezone ?? "UTC",
      });
      setUsername("");
      setPassword("");
      setStepUpPassword("");
      await queryClient.invalidateQueries({ queryKey: ["users"] });
      toast.success("Account added.", {
        description: "It has its own private lists and tasks.",
      });
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="People"
      description="Additional accounts have private lists, tasks, reminders, and push devices. Share an individual list from its menu."
    >
      <ul className="divide-y divide-hairline overflow-hidden rounded-md border border-hairline bg-canvas">
        {(users.data ?? []).map((user) => (
          <li key={user.id} className="flex min-h-11 items-center gap-2 px-3 py-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-full border border-hairline bg-surface text-12 font-semibold text-accent">
              {user.username.slice(0, 1).toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-13 text-ink-soft">{user.username}</p>
              <p className="text-12 text-faint">{user.timezone}</p>
            </div>
            {user.current ? (
              <span className="rounded-full border border-success/30 bg-success-soft px-2 py-0.5 text-12 text-success">
                you
              </span>
            ) : null}
          </li>
        ))}
      </ul>

      <form
        className="mt-4 grid gap-3 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <label className="grid gap-1.5">
          <span className="field-label">New username</span>
          <input
            className="input"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            autoCapitalize="none"
            spellCheck={false}
          />
        </label>
        <label className="grid gap-1.5">
          <span className="field-label">New password (≥12 chars)</span>
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        <label className="grid gap-1.5 sm:col-span-2">
          <span className="field-label">Your password (step-up)</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            value={stepUpPassword}
            onChange={(event) => setStepUpPassword(event.target.value)}
          />
        </label>
        {error ? (
          <p role="alert" className="text-13 text-danger sm:col-span-2">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end sm:col-span-2">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || !username.trim() || !password || !stepUpPassword}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {busy ? "Adding…" : "Add account"}
          </button>
        </div>
      </form>
    </Panel>
  );
}

export function QuietHoursPanel() {
  const { settings } = useAppData();
  const updateSettings = useUpdateSettings();
  const quiet = (settings.quietHours ?? {}) as {
    enabled?: boolean;
    start?: string;
    end?: string;
  };
  const [enabled, setEnabled] = useState(Boolean(quiet.enabled));
  const [start, setStart] = useState((quiet.start ?? "22:00").slice(0, 5));
  const [end, setEnd] = useState((quiet.end ?? "07:00").slice(0, 5));

  useEffect(() => {
    setEnabled(Boolean(quiet.enabled));
    setStart((quiet.start ?? "22:00").slice(0, 5));
    setEnd((quiet.end ?? "07:00").slice(0, 5));
  }, [quiet.enabled, quiet.start, quiet.end]);

  const savedEnabled = Boolean(quiet.enabled);
  const savedStart = (quiet.start ?? "22:00").slice(0, 5);
  const savedEnd = (quiet.end ?? "07:00").slice(0, 5);
  const dirty =
    enabled !== savedEnabled || start !== savedStart || end !== savedEnd;

  const save = () => {
    updateSettings.mutate({
      quietHours: {
        enabled,
        start: start.length === 5 ? `${start}:00` : start,
        end: end.length === 5 ? `${end}:00` : end,
      },
    });
  };

  return (
    <Panel
      title="Quiet hours"
      description="Non-urgent reminders wait until quiet hours end. Urgent tasks (priority High or Urgent) still fire."
    >
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-13 text-ink-soft">
          <input
            type="checkbox"
            className="h-4 w-4 accent-[var(--accent)]"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          Enable quiet hours
        </label>
        <label className="grid gap-1">
          <span className="field-label">From</span>
          <input
            type="time"
            className="input date-input max-w-[160px]"
            value={start}
            disabled={!enabled}
            onChange={(event) => setStart(event.target.value)}
          />
        </label>
        <label className="grid gap-1">
          <span className="field-label">Until</span>
          <input
            type="time"
            className="input date-input max-w-[160px]"
            value={end}
            disabled={!enabled}
            onChange={(event) => setEnd(event.target.value)}
          />
        </label>
        <button
          type="button"
          className={dirty ? "btn btn-primary" : "btn btn-secondary"}
          onClick={save}
          disabled={updateSettings.isPending || !dirty}
        >
          Save quiet hours
        </button>
      </div>
    </Panel>
  );
}

export function DigestPanel() {
  const { settings } = useAppData();
  const updateSettings = useUpdateSettings();
  const digest = (settings.digest ?? {}) as {
    morning?: { enabled?: boolean; time?: string };
    weekly?: { enabled?: boolean; day?: number; time?: string };
  };
  const [morning, setMorning] = useState(Boolean(digest.morning?.enabled));
  const [morningTime, setMorningTime] = useState(
    (digest.morning?.time ?? "08:00").slice(0, 5),
  );
  const [weekly, setWeekly] = useState(Boolean(digest.weekly?.enabled));
  const [weeklyDay, setWeeklyDay] = useState(String(digest.weekly?.day ?? 1));
  const [weeklyTime, setWeeklyTime] = useState(
    (digest.weekly?.time ?? "08:00").slice(0, 5),
  );

  useEffect(() => {
    setMorning(Boolean(digest.morning?.enabled));
    setMorningTime((digest.morning?.time ?? "08:00").slice(0, 5));
    setWeekly(Boolean(digest.weekly?.enabled));
    setWeeklyDay(String(digest.weekly?.day ?? 1));
    setWeeklyTime((digest.weekly?.time ?? "08:00").slice(0, 5));
  }, [
    digest.morning?.enabled,
    digest.morning?.time,
    digest.weekly?.enabled,
    digest.weekly?.day,
    digest.weekly?.time,
  ]);

  const savedMorning = Boolean(digest.morning?.enabled);
  const savedMorningTime = (digest.morning?.time ?? "08:00").slice(0, 5);
  const savedWeekly = Boolean(digest.weekly?.enabled);
  const savedWeeklyDay = String(digest.weekly?.day ?? 1);
  const savedWeeklyTime = (digest.weekly?.time ?? "08:00").slice(0, 5);
  const dirty =
    morning !== savedMorning ||
    morningTime !== savedMorningTime ||
    weekly !== savedWeekly ||
    weeklyDay !== savedWeeklyDay ||
    weeklyTime !== savedWeeklyTime;

  const save = () => {
    updateSettings.mutate({
      digest: {
        morning: { enabled: morning, time: morningTime },
        weekly: {
          enabled: weekly,
          day: Number.parseInt(weeklyDay, 10),
          time: weeklyTime,
        },
      },
    });
  };

  return (
    <Panel
      title="Briefs"
      description="A morning overview and a weekly review, delivered through your enabled channels."
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-13 text-ink-soft">
            <input
              type="checkbox"
              className="h-4 w-4 accent-[var(--accent)]"
              checked={morning}
              onChange={(event) => setMorning(event.target.checked)}
            />
            Morning brief
          </label>
          <input
            type="time"
            className="input date-input max-w-[160px]"
            value={morningTime}
            disabled={!morning}
            onChange={(event) => setMorningTime(event.target.value)}
            aria-label="Morning brief time"
          />
        </div>
        <div className="grid items-center gap-2.5 sm:grid-cols-[auto_minmax(130px,1fr)_160px]">
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-13 text-ink-soft">
            <input
              type="checkbox"
              className="h-4 w-4 accent-[var(--accent)]"
              checked={weekly}
              onChange={(event) => setWeekly(event.target.checked)}
            />
            Weekly review
          </label>
          <select
            className="select"
            value={weeklyDay}
            disabled={!weekly}
            onChange={(event) => setWeeklyDay(event.target.value)}
            aria-label="Weekly review day"
          >
            {["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map(
              (day, index) => (
                <option key={day} value={index}>
                  {day}
                </option>
              ),
            )}
          </select>
          <input
            type="time"
            className="input date-input max-w-[160px] sm:max-w-none"
            value={weeklyTime}
            disabled={!weekly}
            onChange={(event) => setWeeklyTime(event.target.value)}
            aria-label="Weekly review time"
          />
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            className={dirty ? "btn btn-primary" : "btn btn-secondary"}
            onClick={save}
            disabled={updateSettings.isPending || !dirty}
          >
            Save briefs
          </button>
        </div>
      </div>
    </Panel>
  );
}

export function TagsSettingsPanel({
  hideTitle = false,
}: {
  hideTitle?: boolean;
} = {}) {
  const tags = useTags();
  const create = useCreateTag();
  const update = useUpdateTag();
  const remove = useDeleteTag();
  const [name, setName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");

  const submit = async () => {
    if (!name.trim()) return;
    try {
      await create.mutateAsync({ name: name.trim() });
      setName("");
    } catch {
      // Toast is handled by the mutation.
    }
  };

  const content = (
    <>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <input
          className="input flex-1"
          value={name}
          maxLength={80}
          placeholder="New tag name"
          onChange={(event) => setName(event.target.value)}
        />
        <button className="btn btn-secondary" type="submit" disabled={!name.trim() || create.isPending}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          Add
        </button>
      </form>
      <ul className="mt-3 divide-y divide-hairline overflow-hidden rounded-md border border-hairline bg-canvas">
        {tags.map((tag: Tag) => (
          <li key={tag.id} className="flex min-h-11 items-center gap-2 px-3 py-2">
            <TagIcon className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
            {editingId === tag.id ? (
              <input
                className="input min-h-11 flex-1"
                value={editingName}
                onChange={(event) => setEditingName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    if (editingName.trim()) {
                      update.mutate(
                        { tag, patch: { name: editingName.trim() } },
                        {
                          onSuccess: () => {
                            setEditingId(null);
                            setEditingName("");
                          },
                        },
                      );
                    }
                  }
                }}
                autoFocus
              />
            ) : (
              <span className="flex min-w-0 flex-1 items-center gap-2 text-13 text-ink-soft">
                <span className="min-w-0 truncate">{tag.name}</span>
                <span className="status-pill bg-surface-sunken text-muted">
                  {tag.openCount ?? 0}
                </span>
              </span>
            )}
            {editingId === tag.id ? (
              <button
                type="button"
                className="icon-btn h-11 w-11 text-success"
                aria-label={`Save ${tag.name}`}
                onClick={() =>
                  editingName.trim() &&
                  update.mutate(
                    { tag, patch: { name: editingName.trim() } },
                    {
                      onSuccess: () => {
                        setEditingId(null);
                        setEditingName("");
                      },
                    },
                  )
                }
              >
                <Check className="h-4 w-4" />
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-ghost min-h-11 px-2 text-12"
                onClick={() => {
                  setEditingId(tag.id);
                  setEditingName(tag.name);
                }}
              >
                Rename
              </button>
            )}
            <button
              type="button"
              className="icon-btn h-11 w-11 text-faint hover:text-danger"
              aria-label={`Delete ${tag.name}`}
              onClick={() => remove.mutate(tag)}
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </li>
        ))}
        {tags.length === 0 ? (
          <li className="px-3 py-3 text-13 text-muted">No tags yet.</li>
        ) : null}
      </ul>
    </>
  );

  if (hideTitle) {
    return (
      <section className="rounded-md border border-hairline bg-surface p-4 md:p-5">
        <p className="text-12 leading-relaxed text-muted">
          Labels shared across lists. Task details can add or remove them.
        </p>
        <div className="mt-4">{content}</div>
      </section>
    );
  }

  return (
    <Panel
      title="Tags"
      description="Labels shared across lists. Task details can add or remove them."
    >
      {content}
    </Panel>
  );
}

export function CaptureTokensPanel() {
  const query = useCaptureTokens();
  const { user } = useAppData();
  const timeZone = user?.timezone ?? undefined;
  const { create, revoke } = useCaptureTokenMutations();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"capture" | "caldav">("capture");
  const [stepUpPassword, setStepUpPassword] = useState("");
  // Snapshot of the minted token with the kind/name chosen at creation
  // time, so editing the form afterwards cannot relabel the fresh token.
  const [freshToken, setFreshToken] = useState<{
    token: string;
    kind: "capture" | "caldav";
    name: string;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const submit = async () => {
    if (!name.trim() || submitting) return;
    if (kind === "caldav" && !stepUpPassword) {
      toast.error("Enter your Morrow password to confirm the CalDAV credential.");
      return;
    }
    setSubmitting(true);
    try {
      // CalDAV tokens are persistent read/write credentials, so the server
      // requires a fresh password proof before minting one.
      if (kind === "caldav") await authApi.stepUp(stepUpPassword);
      const mintedName = name.trim();
      const mintedKind = kind;
      const token = await create.mutateAsync({ name: mintedName, kind: mintedKind });
      setFreshToken(
        token.token
          ? { token: token.token, kind: mintedKind, name: mintedName }
          : null,
      );
      setStepUpPassword("");
    } catch (error) {
      toast.error(apiErrorMessage(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Panel
      title="Capture & CalDAV tokens"
      description="Capture tokens can only create reminders (Shortcuts, Siri, email). CalDAV tokens can only read/write the calendar. They are not interchangeable."
    >
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <input
          className="input min-w-[12rem] flex-1"
          value={name}
          maxLength={80}
          placeholder="Token name"
          aria-describedby="capture-token-name-help"
          onChange={(event) => setName(event.target.value)}
        />
        <select
          className="select w-auto"
          value={kind}
          onChange={(event) => {
            // Changing the purpose for the next token must not destroy an
            // uncopied fresh token: the box snapshots the minted kind and
            // badges it, so it stays unambiguous while the select moves on.
            setKind(event.target.value === "caldav" ? "caldav" : "capture");
          }}
          aria-label="Token purpose"
        >
          <option value="capture">Capture / email</option>
          <option value="caldav">CalDAV</option>
        </select>
        {kind === "caldav" ? (
          <input
            className="input min-w-[12rem] flex-1"
            type="password"
            autoComplete="current-password"
            placeholder="Password (step-up)"
            value={stepUpPassword}
            onChange={(event) => setStepUpPassword(event.target.value)}
            aria-label="Password step-up for CalDAV token"
          />
        ) : null}
        <button
          className="btn btn-secondary"
          type="submit"
          disabled={
            !name.trim() ||
            submitting ||
            create.isPending ||
            (kind === "caldav" && !stepUpPassword)
          }
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          Create token
        </button>
      </form>
      <p id="capture-token-name-help" className="mt-1.5 text-12 text-faint">
        e.g. Siri or script
      </p>

      {freshToken ? (
        <div className="mt-3 rounded-md border border-warning/30 bg-warning-soft p-3">
          <p className="text-12 font-semibold text-warning">
            Copy this token now. It will not be shown again.
          </p>
          <p className="mt-1 text-12 text-ink-soft">
            {freshToken.name}
            <span className="ml-2 rounded-full border border-hairline bg-surface px-1.5 py-0.5 text-12 uppercase tracking-wide text-muted">
              {freshToken.kind === "caldav" ? "CalDAV" : "Capture"}
            </span>{" "}
            -{" "}
            {freshToken.kind === "caldav"
              ? "CalDAV token - paste as calendar password"
              : "Capture token - Shortcuts, Siri and email"}
          </p>
          <div className="mt-2 flex gap-2">
            <input className="input mono flex-1 text-12" readOnly value={freshToken.token} />
            <button
              type="button"
              className="btn btn-secondary"
              onClick={async () => {
                const copied = await copyToClipboard(freshToken.token);
                if (copied) {
                  toast.success("Token copied.");
                } else {
                  toast.error("Couldn’t copy automatically.", {
                    description: "Select the token and copy it manually.",
                  });
                }
              }}
            >
              <Copy className="h-4 w-4" />
              Copy
            </button>
          </div>
        </div>
      ) : null}

      <div className="mt-4 rounded-md border border-hairline bg-canvas p-3 text-12 leading-relaxed text-muted">
        <p className="font-semibold text-ink-soft">Shortcuts / Siri</p>
        <p className="mt-1">
          Use <span className="mono">Get Contents of URL</span> with method{" "}
          <span className="mono">POST</span> to{" "}
          <span className="mono">{typeof window !== "undefined" ? window.location.origin : ""}/api/capture/quick</span>.
          Add header <span className="mono">Authorization: Bearer &lt;token&gt;</span> and
          JSON body <span className="mono">{`{"text":"call Sam tomorrow at 9 #p2 @Work"}`}</span>.
        </p>
      </div>

      <ul className="mt-3 divide-y divide-hairline overflow-hidden rounded-md border border-hairline bg-canvas">
        {(query.data ?? []).map((token) => (
          <li key={token.id} className="flex min-h-11 items-center gap-2 px-3 py-2">
            <KeyRound className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-13 text-ink-soft">
                {token.name}
                <span className="ml-2 rounded-full border border-hairline bg-surface px-1.5 py-0.5 text-12 uppercase tracking-wide text-muted">
                  {token.kind === "caldav" ? "CalDAV" : "Capture"}
                </span>
              </p>
              <p className="font-mono text-12 text-faint tabular">
                last used {formatTimestamp(token.lastUsedAt, timeZone)}
                {token.expiresAt
                  ? ` · expires ${formatTimestamp(token.expiresAt, timeZone)}`
                  : " · no expiry (legacy)"}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-ghost min-h-11 px-2 text-12 text-danger"
              onClick={() => revoke.mutate(token.id)}
              disabled={revoke.isPending}
              aria-label={`Revoke ${token.kind === "caldav" ? "CalDAV" : "Capture"} token ${token.name}`}
            >
              Revoke
            </button>
          </li>
        ))}
        {(query.data ?? []).length === 0 ? (
          <li className="px-3 py-3 text-13 text-muted">No tokens yet.</li>
        ) : null}
      </ul>
    </Panel>
  );
}

export function CalendarIntegrationPanel() {
  const origin =
    typeof window !== "undefined" ? window.location.origin : "https://morrow.example.com";
  const feedUrl = `${origin}/api/calendar.ics?token=<caldav-token>`;
  const caldavUrl = `${origin}/caldav/`;
  const [copiedField, setCopiedField] = useState<"feed" | "caldav" | null>(
    null,
  );
  const copy = async (value: string, field: "feed" | "caldav") => {
    const copied = await copyToClipboard(value);
    setCopiedField(copied ? field : null);
    if (copied) {
      toast.success("Copied to clipboard.");
    } else {
      toast.error("Couldn’t copy automatically.", {
        description: "Select the URL and copy it manually.",
      });
    }
  };
  return (
    <Panel
      title="Calendar (ICS / CalDAV)"
      description="Subscribe from Apple Calendar, Thunderbird, DAVx5, or any CalDAV client. Calendar credentials are separate from capture tokens — create a CalDAV token above."
    >
      <div className="space-y-3 text-12 leading-relaxed text-muted">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold text-ink-soft">Read-only feed</p>
            <button
              type="button"
              className="btn btn-ghost min-h-11 px-2 text-12"
              onClick={() => void copy(feedUrl, "feed")}
              aria-label="Copy read-only feed URL"
            >
              <Copy className="h-4 w-4" aria-hidden="true" />
              {copiedField === "feed" ? "Copied" : "Copy"}
            </button>
          </div>
          <p className="mono mt-1 break-all rounded-md border border-hairline bg-canvas px-2.5 py-2 text-12">
            {feedUrl}
          </p>
        </div>
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold text-ink-soft">CalDAV server</p>
            <button
              type="button"
              className="btn btn-ghost min-h-11 px-2 text-12"
              onClick={() => void copy(caldavUrl, "caldav")}
              aria-label="Copy CalDAV server URL"
            >
              <Copy className="h-4 w-4" aria-hidden="true" />
              {copiedField === "caldav" ? "Copied" : "Copy"}
            </button>
          </div>
          <p className="mono mt-1 break-all rounded-md border border-hairline bg-canvas px-2.5 py-2 text-12">
            {caldavUrl}
          </p>
          <p className="mt-1">
            Username <span className="mono">owner</span>; password is a token
            created with purpose <span className="mono">CalDAV</span>. CalDAV
            clients read and write VTODO tasks, not VEVENT events; the feed
            above is the read-only event view. Deletes are soft-deletes and
            appear in Recently deleted. Use the per-list or Inbox collections:
            the legacy <span className="mono">/caldav/calendars/morrow/</span>{" "}
            alias is read-only. Recurrence overrides/EXDATE and read-only
            attachments are supported.
          </p>
        </div>
        <div>
          <p className="font-semibold text-ink-soft">Email ingestion</p>
          <p className="mt-1">
            Point an email-to-webhook service at{" "}
            <span className="mono">POST /api/inbound/email?token=&lt;capture-token&gt;</span>{" "}
            with JSON <span className="mono">{`{"subject":"…","text":"…"}`}</span>.
          </p>
        </div>
      </div>
    </Panel>
  );
}

interface RestorePreviewDiff {
  totals?: { added?: number; updated?: number; deleted?: number };
  settings?: { added?: string[]; removed?: string[]; changed?: string[] };
  conflicts?: Array<{ table?: string; id?: string }>;
}

export function BackupRestorePanel() {
  const importBackup = useBackupImport();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [preview, setPreview] = useState<{
    counts: Record<string, number>;
    diff?: RestorePreviewDiff;
    activityTruncated?: boolean;
    warnings?: string[];
  } | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requireFile = (): File | null => {
    if (!file) {
      setError("Choose a Morrow JSON backup first.");
      return null;
    }
    return file;
  };

  const previewRestore = async () => {
    const chosen = requireFile();
    if (!chosen) return;
    setError(null);
    setAcknowledged(false);
    if (!password) {
      setError("Enter your Morrow password to preview a restore.");
      return;
    }
    try {
      await authApi.stepUp(password);
      const result = await importBackup.mutateAsync({
        file: chosen,
        dryRun: true,
      });
      const warnings = Array.isArray(result.warnings)
        ? result.warnings.filter(
            (warning): warning is string =>
              typeof warning === "string" && warning.trim().length > 0,
          )
        : [];
      setPreview({
        counts: result.counts,
        diff: result.diff as RestorePreviewDiff | undefined,
        activityTruncated: result.activityTruncated === true,
        warnings: warnings.length > 0 ? warnings : undefined,
      });
    } catch (err) {
      setError(apiErrorMessage(err));
    }
  };
  const restore = async () => {
    const chosen = requireFile();
    if (!chosen) return;
    setError(null);
    if (confirm !== "RESTORE") {
      setError('Type "RESTORE" to confirm.');
      return;
    }
    if (!password) {
      setError("Enter your Morrow password to restore.");
      return;
    }
    try {
      await authApi.stepUp(password);
      await importBackup.mutateAsync({
        file: chosen,
        dryRun: false,
        confirm: "RESTORE",
      });
      // Clear local caches/outbox deterministically before the redirect; the
      // restore replaced the server DB, so a stale outbox must not replay.
      const { endSession } = await import("@/lib/session");
      await endSession({ expired: true });
      window.location.assign("/login");
    } catch (err) {
      setError(apiErrorMessage(err));
    }
  };

  return (
    <Panel
      title="Restore from backup"
      description="Accepts .json and age-encrypted .json.age. A restore replaces current data, writes a pre-restore snapshot, then signs out every session."
    >
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={fileRef}
          type="file"
          accept="application/json,application/octet-stream,.json,.age,.json.age"
          className="sr-only"
          onChange={(event) => {
            setFile(event.target.files?.[0] ?? null);
            setPreview(null);
            setAcknowledged(false);
            setConfirm("");
            event.target.value = "";
          }}
        />
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => fileRef.current?.click()}
        >
          <Upload className="h-4 w-4" aria-hidden="true" />
          Choose backup
        </button>
        <span className="min-w-0 truncate text-13 text-muted">
          {file ? file.name : "No file chosen"}
        </span>
      </div>

      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1.5">
          <span className="field-label">Morrow password</span>
          <input
            type="password"
            className="input"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        <label className="grid gap-1.5">
          <span className="field-label">Type RESTORE to confirm</span>
          <input
            className="input mono"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            placeholder="RESTORE"
          />
        </label>
      </div>

      {preview ? (
        <div className="mt-3 rounded-md border border-hairline bg-canvas p-3 text-12 text-muted">
          <p className="font-semibold text-ink-soft">Preview</p>
          <p className="mt-1">
            {preview.counts.lists ?? 0} lists · {preview.counts.tasks ?? 0} tasks ·{" "}
            {preview.counts.taskCompletions ?? 0} completions ·{" "}
            {preview.counts.settings ?? 0} settings
          </p>
          {(() => {
            const warnings = preview.warnings ?? [];
            const alreadyWarnsTruncation = warnings.some((warning) =>
              /activity[_\s-]*truncated|truncated.*activity/i.test(warning),
            );
            const showDerivedTruncationWarning =
              preview.activityTruncated === true && !alreadyWarnsTruncation;
            if (warnings.length === 0 && !showDerivedTruncationWarning) {
              return null;
            }
            const retainedActivityRows = preview.counts.activity;
            const derivedTruncationWarning =
              typeof retainedActivityRows === "number"
                ? `Activity history in this backup was truncated (${retainedActivityRows} activity rows included); older activity history is not in the backup, and undoing a batch that straddles the cut may restore only part of it.`
                : "Activity history in this backup was truncated; older activity history is not in the backup, and undoing a batch that straddles the cut may restore only part of it.";
            return (
              <div
                role="status"
                className="mt-2 rounded-md border border-warning/30 bg-warning-soft p-2 text-warning"
              >
                <p className="font-semibold">Restore warnings</p>
                {warnings.length > 0 ? (
                  <ul className="mt-1 list-disc space-y-1 pl-4">
                    {warnings.map((warning, index) => (
                      <li key={`${index}-${warning}`}>{warning}</li>
                    ))}
                  </ul>
                ) : null}
                {showDerivedTruncationWarning ? (
                  <p className="mt-1">{derivedTruncationWarning}</p>
                ) : null}
              </div>
            );
          })()}
          {(() => {
            const diff = preview.diff;
            if (!diff) return null;
            const deleted = diff.totals?.deleted ?? 0;
            const updated = diff.totals?.updated ?? 0;
            const added = diff.totals?.added ?? 0;
            const removed = diff.settings?.removed ?? [];
            const conflicts = diff.conflicts ?? [];
            const plural = (count: number, one: string): string =>
              `${count} ${count === 1 ? one : `${one}s`}`;
            return (
              <div
                role="alert"
                className="mt-2 rounded-md border border-danger/30 bg-danger-soft p-2 text-danger"
              >
                <p>
                  {plural(deleted, "existing record")} will be deleted;{" "}
                  {plural(updated, "record")} updated; {plural(added, "record")}{" "}
                  added.
                </p>
                {removed.length > 0 ? (
                  <p>{plural(removed.length, "setting")} will be removed.</p>
                ) : null}
                {conflicts.length > 0 ? (
                  <p>
                    {plural(conflicts.length, "newer record")} will be
                    overwritten.
                  </p>
                ) : null}
              </div>
            );
          })()}
          <label className="mt-2 flex items-start gap-2 text-12 text-ink-soft">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
              checked={acknowledged}
              onChange={(event) => setAcknowledged(event.target.checked)}
            />
            <span>I understand this replaces the current workspace data.</span>
          </label>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="mt-3 text-13 text-danger">
          {error}
        </p>
      ) : null}

      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void previewRestore()}
          disabled={importBackup.isPending || !file}
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          Preview restore
        </button>
        <button
          type="button"
          className="btn btn-danger"
          onClick={() => void restore()}
          disabled={
            importBackup.isPending ||
            !file ||
            !password ||
            confirm !== "RESTORE" ||
            !preview ||
            !acknowledged
          }
        >
          <Power className="h-4 w-4" aria-hidden="true" />
          Restore and sign out
        </button>
      </div>
    </Panel>
  );
}
