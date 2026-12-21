import { useId, useState, type FormEvent } from "react";
import * as Switch from "@radix-ui/react-switch";
import { Pencil, Plus, Send, Trash2 } from "lucide-react";
import { Panel, StatusPill } from "@/components/settings/SettingsPrimitives";
import {
  notificationTargetCapabilitiesCopy,
  notificationTargetErrorHint,
  notificationTargetErrorMessage,
  useCreateNotificationTarget,
  useDeleteNotificationTarget,
  useNotificationTargets,
  useTestNotificationTarget,
  useUpdateNotificationTarget,
  type NotificationTarget,
  type NotificationTargetConfig,
  type NotificationTargetKind,
  type TestNotificationTargetResult,
  type UpdateNotificationTargetInput,
  type WebhookAuthMode,
} from "@/lib/notifications";
import type { StatusTone } from "@/lib/status";

const NTFY_PRIORITY_LABELS: Record<number, string> = {
  1: "min",
  2: "low",
  3: "default",
  4: "high",
  5: "urgent",
};

/** Shared Radix switch styling, matching HermesMcpPanel. */
const SWITCH_CLASS =
  "relative h-6 w-10 shrink-0 rounded-full bg-hairline-strong before:absolute before:-inset-[10px] before:content-[''] data-[state=checked]:bg-accent disabled:opacity-60";
const SWITCH_THUMB_CLASS =
  "block h-5 w-5 translate-x-0.5 rounded-full bg-canvas transition-transform data-[state=checked]:translate-x-[18px]";

function formatTimestamp(value: string | null): string {
  if (!value) return "Never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function targetHealth(target: NotificationTarget): {
  tone: StatusTone;
  label: string;
} {
  if (target.lastError) return { tone: "danger", label: "error" };
  const status = target.lastStatus?.toLowerCase();
  if (status === "dead" || status === "failed" || status === "error") {
    return { tone: "danger", label: status };
  }
  if (status === "skipped") return { tone: "warning", label: status };
  if (status === "retry" || status === "pending") {
    return { tone: "warning", label: status };
  }
  if (target.lastSuccessAt) return { tone: "success", label: "ok" };
  if (status === "sent" || status === "ok") {
    return { tone: "success", label: "sent" };
  }
  if (target.failCount > 0) return { tone: "danger", label: "failing" };
  return { tone: "muted", label: "never sent" };
}

function targetConfigSummary(target: NotificationTarget): string {
  if (target.kind === "ntfy") {
    const baseUrl = target.config.baseUrl || "Server URL not set";
    const topic = target.config.topic || "topic not set";
    const priority = target.config.priority ?? 3;
    return `${baseUrl} · topic ${topic} · priority ${priority}`;
  }
  return `${target.config.url || "URL not set"} · auth ${target.config.authMode ?? "none"}`;
}

function authModeFrom(value: string): WebhookAuthMode {
  return value === "bearer" || value === "hmac" ? value : "none";
}

interface FormError {
  message: string;
  hint: string | null;
}

export function SettingsNotificationTargetsPanel() {
  const targetsQuery = useNotificationTargets();
  const createTarget = useCreateNotificationTarget();
  const updateTarget = useUpdateNotificationTarget();
  const deleteTarget = useDeleteNotificationTarget();
  const testTarget = useTestNotificationTarget();

  const uid = useId();
  const fieldId = (name: string) => `${uid}-${name}`;

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<NotificationTarget | null>(null);
  const [kind, setKind] = useState<NotificationTargetKind>("ntfy");
  const [label, setLabel] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [privacyMode, setPrivacyMode] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [topic, setTopic] = useState("");
  const [priority, setPriority] = useState("3");
  const [url, setUrl] = useState("");
  const [authMode, setAuthMode] = useState<WebhookAuthMode>("none");
  const [secret, setSecret] = useState("");
  const [clearSecret, setClearSecret] = useState(false);
  const [formError, setFormError] = useState<FormError | null>(null);
  const [actionError, setActionError] = useState<FormError | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, TestNotificationTargetResult>
  >({});

  const targets = targetsQuery.data?.targets ?? [];
  const capabilities = targetsQuery.data?.capabilities;
  const capabilitiesCopy = notificationTargetCapabilitiesCopy(capabilities);
  const saving = createTarget.isPending || updateTarget.isPending;

  const errorState = (error: unknown): FormError => ({
    message: notificationTargetErrorMessage(error),
    hint: notificationTargetErrorHint(error),
  });

  const resetFormFields = () => {
    setKind("ntfy");
    setLabel("");
    setEnabled(true);
    setPrivacyMode(false);
    setBaseUrl("");
    setTopic("");
    setPriority("3");
    setUrl("");
    setAuthMode("none");
    setSecret("");
    setClearSecret(false);
    setFormError(null);
  };

  const openCreate = () => {
    setEditing(null);
    resetFormFields();
    setActionError(null);
    setFormOpen(true);
  };

  const openEdit = (target: NotificationTarget) => {
    setEditing(target);
    setKind(target.kind);
    setLabel(target.label);
    setEnabled(target.enabled);
    setPrivacyMode(target.privacyMode);
    setBaseUrl(target.config.baseUrl ?? "");
    setTopic(target.config.topic ?? "");
    setPriority(String(target.config.priority ?? 3));
    setUrl(target.config.url ?? "");
    setAuthMode(target.config.authMode ?? "none");
    setSecret("");
    setClearSecret(false);
    setFormError(null);
    setActionError(null);
    setFormOpen(true);
  };

  const closeForm = () => {
    setFormOpen(false);
    setEditing(null);
    setSecret("");
    setClearSecret(false);
    setFormError(null);
  };

  const submitForm = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    setFormError(null);

    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      setFormError({ message: "Label is required.", hint: null });
      return;
    }

    let config: NotificationTargetConfig;
    if (kind === "ntfy") {
      const trimmedBaseUrl = baseUrl.trim();
      const trimmedTopic = topic.trim();
      const parsedPriority = Number(priority);
      if (!trimmedBaseUrl) {
        setFormError({ message: "Server URL is required.", hint: null });
        return;
      }
      if (!trimmedTopic) {
        setFormError({ message: "Topic is required.", hint: null });
        return;
      }
      if (
        !Number.isInteger(parsedPriority) ||
        parsedPriority < 1 ||
        parsedPriority > 5
      ) {
        setFormError({
          message: "Priority must be an integer from 1 to 5.",
          hint: null,
        });
        return;
      }
      config = {
        baseUrl: trimmedBaseUrl,
        topic: trimmedTopic,
        priority: parsedPriority,
      };
    } else {
      const trimmedUrl = url.trim();
      if (!trimmedUrl) {
        setFormError({ message: "Target URL is required.", hint: null });
        return;
      }
      config = { url: trimmedUrl, authMode };
    }

    const trimmedSecret = secret.trim();
    try {
      if (editing) {
        const patch: UpdateNotificationTargetInput = {
          label: trimmedLabel,
          enabled,
          privacyMode,
          config,
          rev: editing.rev,
        };
        if (clearSecret) {
          patch.clearSecret = true;
        } else if (
          trimmedSecret &&
          (kind === "ntfy" || authMode !== "none")
        ) {
          patch.secret = trimmedSecret;
        }
        await updateTarget.mutateAsync({ id: editing.id, patch });
      } else {
        await createTarget.mutateAsync({
          kind,
          label: trimmedLabel,
          enabled,
          privacyMode,
          config,
          ...(trimmedSecret && (kind === "ntfy" || authMode !== "none")
            ? { secret: trimmedSecret }
            : {}),
        });
      }
      closeForm();
    } catch (error) {
      // Toast is handled by the mutation; keep the form open with the detail.
      setFormError(errorState(error));
    }
  };

  const toggleEnabled = async (
    target: NotificationTarget,
    enabled: boolean,
  ) => {
    setActionError(null);
    try {
      await updateTarget.mutateAsync({
        id: target.id,
        patch: { enabled, rev: target.rev },
      });
    } catch (error) {
      setActionError(errorState(error));
    }
  };

  const runTest = async (target: NotificationTarget) => {
    setActionError(null);
    setTestResults((previous) => {
      const next = { ...previous };
      delete next[target.id];
      return next;
    });
    try {
      const result = await testTarget.mutateAsync(target.id);
      setTestResults((previous) => ({ ...previous, [target.id]: result }));
    } catch (error) {
      setActionError(errorState(error));
    }
  };

  const removeTarget = async (target: NotificationTarget) => {
    setActionError(null);
    try {
      await deleteTarget.mutateAsync(target.id);
      setTestResults((previous) => {
        const next = { ...previous };
        delete next[target.id];
        return next;
      });
      if (editing?.id === target.id) closeForm();
    } catch (error) {
      setActionError(errorState(error));
    }
  };

  const editingHasSecret = Boolean(editing?.hasSecret);
  const showSecretField = kind === "ntfy" || authMode !== "none";
  const secretLabel =
    kind === "webhook" && authMode === "hmac"
      ? "Signing secret (optional)"
      : "Bearer token (optional)";
  const secretPlaceholder = clearSecret
    ? "Stored secret will be removed"
    : editingHasSecret
      ? "Stored (hidden)"
      : kind === "webhook" && authMode === "hmac"
        ? "HMAC signing secret"
        : "Bearer token";

  return (
    <Panel
      title="External notification channels"
      description="Deliver reminders, briefs, and Hermes proposal alerts to ntfy or a generic webhook. Each account manages its own channels; they work over plain HTTP without browser push."
    >
      {targetsQuery.isPending ? (
        <div className="space-y-2" aria-busy="true" aria-live="polite">
          <div className="skeleton h-16 w-full" />
          <div className="skeleton h-16 w-full" />
        </div>
      ) : targetsQuery.isError ? (
        <div role="alert" className="text-12 leading-relaxed text-danger">
          <p>
            Couldn’t load notification channels:{" "}
            {notificationTargetErrorMessage(targetsQuery.error)}
          </p>
          <button
            type="button"
            className="btn btn-secondary mt-2"
            onClick={() => void targetsQuery.refetch()}
          >
            Try again
          </button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {capabilitiesCopy ? (
              <p
                data-testid="notification-capabilities"
                className="text-12 leading-relaxed text-muted"
              >
                {capabilitiesCopy}
              </p>
            ) : (
              <p className="text-12 leading-relaxed text-muted">
                URL policy follows the server’s notification settings.
              </p>
            )}
            {!formOpen ? (
              <button
                type="button"
                className="btn btn-secondary min-h-11 px-3 text-12"
                onClick={openCreate}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                Add channel
              </button>
            ) : null}
          </div>

          {actionError ? (
            <div
              role="alert"
              className="mt-3 rounded-md border border-danger/30 bg-danger-soft px-3 py-2.5 text-12 leading-relaxed text-danger"
            >
              <p>{actionError.message}</p>
              {actionError.hint ? (
                <p className="mt-1">{actionError.hint}</p>
              ) : null}
            </div>
          ) : null}

          {formOpen ? (
            <form
              data-testid="notification-target-form"
              className="mt-3 rounded-md border border-hairline bg-canvas px-3 py-3"
              onSubmit={(event) => void submitForm(event)}
              noValidate
            >
              <h4 className="text-13 font-semibold text-ink">
                {editing ? `Edit ${editing.label}` : "Add notification channel"}
              </h4>
              {editing ? (
                <p className="mt-0.5 text-12 leading-relaxed text-muted">
                  Kind cannot be changed after creation. Add a new channel for
                  a different kind.
                </p>
              ) : null}

              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div className="grid gap-1">
                  <label htmlFor={fieldId("kind")} className="field-label">
                    Kind
                  </label>
                  <select
                    id={fieldId("kind")}
                    className="select"
                    value={kind}
                    disabled={editing !== null}
                    onChange={(event) => {
                      setKind(
                        event.target.value === "webhook" ? "webhook" : "ntfy",
                      );
                      setFormError(null);
                    }}
                  >
                    <option value="ntfy">ntfy</option>
                    <option value="webhook">Webhook</option>
                  </select>
                </div>

                <div className="grid gap-1">
                  <label htmlFor={fieldId("label")} className="field-label">
                    Label
                  </label>
                  <input
                    id={fieldId("label")}
                    className="input"
                    value={label}
                    maxLength={80}
                    placeholder="e.g. Phone ntfy"
                    onChange={(event) => setLabel(event.target.value)}
                  />
                </div>

                {kind === "ntfy" ? (
                  <>
                    <div className="grid gap-1 sm:col-span-2">
                      <label
                        htmlFor={fieldId("base-url")}
                        className="field-label"
                      >
                        Server URL
                      </label>
                      <input
                        id={fieldId("base-url")}
                        className="input mono text-13"
                        value={baseUrl}
                        placeholder="https://ntfy.sh or http://ntfy:80"
                        autoComplete="off"
                        aria-describedby={fieldId("base-url-help")}
                        onChange={(event) => setBaseUrl(event.target.value)}
                      />
                      <p id={fieldId("base-url-help")} className="field-help">
                        Full base URL of the ntfy server. Plain-HTTP or
                        private/LAN addresses depend on the server’s
                        NOTIFY_ALLOW_* settings.
                      </p>
                    </div>
                    <div className="grid gap-1">
                      <label htmlFor={fieldId("topic")} className="field-label">
                        Topic
                      </label>
                      <input
                        id={fieldId("topic")}
                        className="input"
                        value={topic}
                        placeholder="morrow-reminders"
                        autoComplete="off"
                        onChange={(event) => setTopic(event.target.value)}
                      />
                    </div>
                    <div className="grid gap-1">
                      <label
                        htmlFor={fieldId("priority")}
                        className="field-label"
                      >
                        Priority
                      </label>
                      <select
                        id={fieldId("priority")}
                        className="select"
                        value={priority}
                        onChange={(event) => setPriority(event.target.value)}
                      >
                        {[1, 2, 3, 4, 5].map((value) => (
                          <option key={value} value={String(value)}>
                            {value} — {NTFY_PRIORITY_LABELS[value]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="grid gap-1 sm:col-span-2">
                      <label htmlFor={fieldId("url")} className="field-label">
                        Target URL
                      </label>
                      <input
                        id={fieldId("url")}
                        className="input mono text-13"
                        value={url}
                        placeholder="https://hooks.example.com/morrow or http://gotify:80/message"
                        autoComplete="off"
                        aria-describedby={fieldId("url-help")}
                        onChange={(event) => setUrl(event.target.value)}
                      />
                      <p id={fieldId("url-help")} className="field-help">
                        Receives a JSON POST for each reminder, brief, or
                        Hermes proposal alert. Plain-HTTP and private/LAN
                        addresses depend on the server’s NOTIFY_ALLOW_*
                        settings.
                      </p>
                    </div>
                    <div className="grid gap-1">
                      <label
                        htmlFor={fieldId("auth-mode")}
                        className="field-label"
                      >
                        Auth mode
                      </label>
                      <select
                        id={fieldId("auth-mode")}
                        className="select"
                        value={authMode}
                        onChange={(event) => {
                          setAuthMode(authModeFrom(event.target.value));
                          setFormError(null);
                        }}
                      >
                        <option value="none">None</option>
                        <option value="bearer">Bearer token</option>
                        <option value="hmac">HMAC-SHA256</option>
                      </select>
                    </div>
                  </>
                )}
              </div>

              {showSecretField ? (
                <div className="mt-3 grid gap-1">
                  <label htmlFor={fieldId("secret")} className="field-label">
                    {secretLabel}
                  </label>
                  <input
                    id={fieldId("secret")}
                    type="password"
                    className="input"
                    value={secret}
                    disabled={clearSecret}
                    autoComplete="new-password"
                    placeholder={secretPlaceholder}
                    aria-describedby={fieldId("secret-help")}
                    onChange={(event) => setSecret(event.target.value)}
                  />
                  <p id={fieldId("secret-help")} className="field-help">
                    {editingHasSecret
                      ? "A secret is stored write-only and can’t be shown again. Leave blank to keep it."
                      : "Write-only: stored on the server and never shown again."}
                  </p>
                </div>
              ) : null}

              {editingHasSecret ? (
                <label
                  htmlFor={fieldId("clear-secret")}
                  className="mt-2 flex items-center gap-2 text-12 text-ink-soft"
                >
                  <input
                    id={fieldId("clear-secret")}
                    type="checkbox"
                    checked={clearSecret}
                    onChange={(event) => {
                      setClearSecret(event.target.checked);
                      if (event.target.checked) setSecret("");
                    }}
                  />
                  Clear stored secret on save
                </label>
              ) : null}

              <div className="mt-3 flex flex-wrap items-start justify-between gap-3 rounded-md border border-hairline bg-surface px-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-13 font-medium text-ink">Enabled</p>
                  <p className="mt-0.5 text-12 leading-relaxed text-muted">
                    Deliver reminders, briefs, and Hermes proposal alerts to
                    this channel.
                  </p>
                </div>
                <Switch.Root
                  checked={enabled}
                  onCheckedChange={setEnabled}
                  aria-label="Channel enabled"
                  className={SWITCH_CLASS}
                >
                  <Switch.Thumb className={SWITCH_THUMB_CLASS} />
                </Switch.Root>
              </div>

              <div className="mt-3 flex flex-wrap items-start justify-between gap-3 rounded-md border border-hairline bg-surface px-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-13 font-medium text-ink">
                    Privacy mode (hide task titles and details)
                  </p>
                  <p className="mt-0.5 text-12 leading-relaxed text-muted">
                    Sends content-free alerts such as “Reminder due in Morrow”
                    or “Hermes proposal waiting.” Useful for public ntfy topics
                    or third-party relays.
                  </p>
                </div>
                <Switch.Root
                  checked={privacyMode}
                  onCheckedChange={setPrivacyMode}
                  aria-label="Privacy mode (hide task titles and details)"
                  className={SWITCH_CLASS}
                >
                  <Switch.Thumb className={SWITCH_THUMB_CLASS} />
                </Switch.Root>
              </div>

              {formError ? (
                <div
                  role="alert"
                  className="mt-3 rounded-md border border-danger/30 bg-danger-soft px-3 py-2.5 text-12 leading-relaxed text-danger"
                >
                  <p>{formError.message}</p>
                  {formError.hint ? (
                    <p className="mt-1">{formError.hint}</p>
                  ) : null}
                </div>
              ) : null}

              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={saving}
                  aria-busy={saving}
                >
                  {saving
                    ? "Saving…"
                    : editing
                      ? "Save changes"
                      : "Create channel"}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={closeForm}
                  disabled={saving}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : null}

          {targets.length === 0 ? (
            <div className="mt-3 rounded-md border border-dashed border-hairline-strong bg-canvas px-3 py-3 text-12 leading-relaxed text-muted">
              <p className="font-semibold text-ink-soft">
                No external channels yet.
              </p>
              <p className="mt-1">
                Add ntfy or a webhook to deliver reminders, briefs, and Hermes
                proposal alerts even when this browser is closed.
              </p>
            </div>
          ) : (
            <ul className="mt-3 divide-y divide-hairline rounded-md border border-hairline bg-canvas">
              {targets.map((target) => {
                const health = targetHealth(target);
                const updatingThis =
                  updateTarget.isPending &&
                  updateTarget.variables?.id === target.id;
                const deletingThis =
                  deleteTarget.isPending &&
                  deleteTarget.variables === target.id;
                const testingThis =
                  testTarget.isPending &&
                  testTarget.variables === target.id;
                const rowBusy = updatingThis || deletingThis;
                const result = testResults[target.id];
                return (
                  <li
                    key={target.id}
                    data-testid="notification-target-row"
                    className="px-3 py-3"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="min-w-0 break-words text-13 font-semibold text-ink">
                        {target.label}
                      </p>
                      <StatusPill tone="muted">{target.kind}</StatusPill>
                      <StatusPill
                        tone={target.privacyMode ? "success" : "muted"}
                      >
                        {target.privacyMode ? "privacy mode" : "full content"}
                      </StatusPill>
                      <StatusPill tone={health.tone}>{health.label}</StatusPill>
                    </div>
                    <p className="mono mt-1 break-all text-12 text-muted">
                      {targetConfigSummary(target)}
                      {target.hasSecret ? " · secret stored (hidden)" : ""}
                    </p>
                    <p className="mt-1 text-12 leading-relaxed text-muted">
                      {target.lastSuccessAt
                        ? `Last success ${formatTimestamp(target.lastSuccessAt)}`
                        : "No successful delivery yet"}
                      {target.failCount > 0
                        ? ` · ${target.failCount} failure${target.failCount === 1 ? "" : "s"}`
                        : ""}
                      {target.lastStatus
                        ? ` · last status ${target.lastStatus}`
                        : ""}
                    </p>
                    {target.lastError ? (
                      <p className="mt-1 break-words text-12 leading-relaxed text-danger">
                        Last error: {target.lastError}
                      </p>
                    ) : null}
                    {result ? (
                      <p
                        role={
                          result.ok || result.status === "skipped"
                            ? "status"
                            : "alert"
                        }
                        className={`mt-1 text-12 leading-relaxed ${
                          result.ok
                            ? "text-success"
                            : result.status === "skipped"
                              ? "text-warning"
                              : "text-danger"
                        }`}
                      >
                        {result.ok
                          ? `Test notification sent${
                              result.statusCode
                                ? ` (HTTP ${result.statusCode})`
                                : ""
                            }.`
                          : `Test ${result.status}${
                              result.statusCode
                                ? ` (HTTP ${result.statusCode})`
                                : ""
                            }: ${result.error || "No error detail returned."}`}
                      </p>
                    ) : null}

                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <div className="mr-1 flex items-center gap-2">
                        <Switch.Root
                          checked={target.enabled}
                          disabled={rowBusy}
                          onCheckedChange={(checked) =>
                            void toggleEnabled(target, checked)
                          }
                          aria-label={`Enable ${target.label}`}
                          className={SWITCH_CLASS}
                        >
                          <Switch.Thumb className={SWITCH_THUMB_CLASS} />
                        </Switch.Root>
                        <span className="text-12 text-muted">
                          {target.enabled ? "Enabled" : "Disabled"}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary min-h-11 px-3 text-12"
                        onClick={() => void runTest(target)}
                        disabled={testingThis}
                        aria-busy={testingThis}
                        aria-label={`Send test notification to ${target.label}`}
                      >
                        <Send className="h-4 w-4" aria-hidden="true" />
                        {testingThis ? "Sending…" : "Send test"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary min-h-11 px-3 text-12"
                        onClick={() => openEdit(target)}
                        disabled={
                          deletingThis || (saving && editing?.id === target.id)
                        }
                        aria-label={`Edit ${target.label}`}
                      >
                        <Pencil className="h-4 w-4" aria-hidden="true" />
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost min-h-11 px-2 text-12 text-danger"
                        onClick={() => void removeTarget(target)}
                        disabled={deletingThis}
                        aria-busy={deletingThis}
                        aria-label={`Delete ${target.label}`}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                        {deletingThis ? "Deleting…" : "Delete"}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </Panel>
  );
}
