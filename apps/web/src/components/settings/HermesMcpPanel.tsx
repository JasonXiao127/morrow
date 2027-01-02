import { useState } from "react";
import { Link } from "@tanstack/react-router";
import * as Switch from "@radix-ui/react-switch";
import { Copy, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { apiErrorMessage, authApi } from "@/api";
import { formatTimestamp } from "@/lib/format";
import { useAppData, useUpdateSettings } from "@/lib/queries";
import {
  Panel,
  Row,
  StatusPill,
} from "@/components/settings/SettingsPrimitives";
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

function McpTokenList({
  tokens,
  onRevoke,
  revokingId,
  timeZone,
}: {
  tokens: McpToken[];
  onRevoke: (token: McpToken) => void;
  revokingId: string | null;
  timeZone?: string;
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
              Created {formatTimestamp(token.createdAt, timeZone)} · Last used{" "}
              {token.lastUsedAt
                ? formatTimestamp(token.lastUsedAt, timeZone)
                : "never"}
              {token.revokedAt
                ? ` · Revoked ${formatTimestamp(token.revokedAt, timeZone)}`
                : ""}
            </p>
            <p className="mt-0.5 text-12 text-faint">
              Scopes: {token.scopes.join(", ") || "none"}
              {token.expiresAt
                ? ` · Expires ${formatTimestamp(token.expiresAt, timeZone)}`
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
              aria-label={`Revoke MCP token ${token.name}`}
            >
              Revoke
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

export function HermesMcpPanel({ isOwner = true }: { isOwner?: boolean }) {
  const statusQuery = useMcpStatus();
  const toggle = useToggleMcp();
  const rotate = useRotateMcpToken();
  const revoke = useRevokeMcpToken();
  const [password, setPassword] = useState("");
  const [plaintext, setPlaintext] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const { settings, user } = useAppData();
  const updateSettings = useUpdateSettings();
  const [mode, setMode] = useState(
    typeof settings["hermesMode"] === "string"
      ? (settings["hermesMode"] as string)
      : "off",
  );
  const [approvalPolicy, setApprovalPolicy] = useState(
    typeof settings["hermesApprovalPolicy"] === "string"
      ? (settings["hermesApprovalPolicy"] as string)
      : "always_review",
  );
  const [gatewayUrl, setGatewayUrl] = useState(
    typeof settings["hermesGatewayUrl"] === "string"
      ? (settings["hermesGatewayUrl"] as string)
      : "",
  );
  // Absent on older servers/workspace settings means ON (effective default).
  const [notifyProposals, setNotifyProposals] = useState(
    typeof settings["hermesNotifyProposals"] === "boolean"
      ? (settings["hermesNotifyProposals"] as boolean)
      : true,
  );

  const status = statusQuery.data;
  const tokens = status?.tokens ?? [];
  const activeTokens = tokens.filter((token) => !token.revokedAt);
  const snippet = hermesConfigSnippet(plaintext);

  const savedMode =
    typeof settings["hermesMode"] === "string"
      ? (settings["hermesMode"] as string)
      : "off";
  const savedApprovalPolicy =
    typeof settings["hermesApprovalPolicy"] === "string"
      ? (settings["hermesApprovalPolicy"] as string)
      : "always_review";
  const savedGatewayUrl =
    typeof settings["hermesGatewayUrl"] === "string"
      ? (settings["hermesGatewayUrl"] as string)
      : "";
  // Absent on older servers/workspace settings means ON (effective default).
  const currentNotifyProposals =
    typeof settings["hermesNotifyProposals"] === "boolean"
      ? (settings["hermesNotifyProposals"] as boolean)
      : true;
  const hermesChanged =
    mode !== savedMode ||
    approvalPolicy !== savedApprovalPolicy ||
    gatewayUrl.trim() !== savedGatewayUrl ||
    notifyProposals !== currentNotifyProposals;

  const confirmStepUp = async (): Promise<boolean> => {
    if (!password) {
      toast.error("Enter your Morrow password first.", {
        description: "This change needs a fresh step-up confirmation.",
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

  const saveHermesSettings = async (): Promise<void> => {
    // Absent means ON (effective default), so only include the key when the
    // user actually changed it: an untouched absent setting stays absent.
    const next = {
      hermesMode: mode,
      hermesApprovalPolicy: approvalPolicy,
      hermesGatewayUrl: gatewayUrl.trim(),
      ...(notifyProposals !== currentNotifyProposals
        ? { hermesNotifyProposals: notifyProposals }
        : {}),
    };
    // Changing Hermes configuration needs a fresh step-up, like the MCP
    // actions above; a same-value save is a server no-op and must not prompt.
    if (hermesChanged && !(await confirmStepUp())) return;
    updateSettings.mutate(next);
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
      description="Hermes is optional. Morrow exposes four coarse morrow_* tools over MCP and keeps structural changes as proposals you approve. AI-off remains a supported deployment."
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
          {isOwner ? (
            <div className="mb-4 rounded-md border border-hairline bg-canvas px-3 py-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="text-13 font-medium text-ink">
                    In-app Hermes
                  </p>
                  <p className="mt-0.5 text-12 leading-relaxed text-muted">
                    Off by default. Direct LLM uses{" "}
                    <code className="mono text-12">HERMES_LLM_API_KEY</code>{" "}
                    (or <code className="mono text-12">OPENAI_API_KEY</code>);
                    the gateway forwards to an owner-configured endpoint.
                    Credentials never enter bootstrap, settings, or backups.
                  </p>
                </div>
                <StatusPill tone={mode === "off" ? "muted" : "success"}>
                  {mode === "off" ? "off" : "on"}
                </StatusPill>
              </div>
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <label className="grid gap-1">
                  <span className="field-label">Mode</span>
                  <select
                    className="select"
                    value={mode}
                    onChange={(event) => setMode(event.target.value)}
                    aria-label="Hermes mode"
                  >
                    <option value="off">Off (AI disabled)</option>
                    <option value="direct_llm">Direct LLM</option>
                    <option value="hermes_gateway">Hermes gateway</option>
                  </select>
                </label>
                <label className="grid gap-1">
                  <span className="field-label">Approval policy</span>
                  <select
                    className="select"
                    value={approvalPolicy}
                    onChange={(event) => setApprovalPolicy(event.target.value)}
                    aria-label="Hermes approval policy"
                  >
                    <option value="always_review">Always review</option>
                    <option value="auto_apply_simple_adds">
                      Auto-apply up to 5 simple adds
                    </option>
                  </select>
                </label>
              </div>
              {mode === "hermes_gateway" ? (
                <label className="mt-2 grid gap-1">
                  <span className="field-label">Gateway URL</span>
                  <input
                    className="input mono text-12"
                    value={gatewayUrl}
                    onChange={(event) => setGatewayUrl(event.target.value)}
                    placeholder="https://hermes.example.ts.net/ask"
                    aria-label="Hermes gateway URL"
                  />
                  <span className="field-help">
                    HTTPS only by default. Private/loopback hosts need{" "}
                    <code className="mono text-12">
                      HERMES_GATEWAY_ALLOW_PRIVATE=1
                    </code>
                    ; plain HTTP needs{" "}
                    <code className="mono text-12">
                      HERMES_GATEWAY_ALLOW_HTTP=1
                    </code>
                    .
                  </span>
                </label>
              ) : null}
              <div className="mt-3 flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-13 font-medium text-ink">
                    Notify me about Hermes proposals
                  </p>
                  <p className="mt-0.5 text-12 leading-relaxed text-muted">
                    Notification when Hermes creates a proposal for your
                    review. Only takes effect when Hermes is enabled and Web
                    Push is configured on this server.
                  </p>
                </div>
                <Switch.Root
                  checked={notifyProposals}
                  disabled={mode === "off"}
                  onCheckedChange={setNotifyProposals}
                  aria-label="Notify me about Hermes proposals"
                  className="relative h-6 w-10 shrink-0 rounded-full before:absolute before:-inset-[10px] before:content-['']"
                >
                  <Switch.Thumb className="block h-5 w-5 translate-x-0.5 rounded-full transition-transform data-[state=checked]:translate-x-[18px]" />
                </Switch.Root>
              </div>
              <div className="mt-3 flex justify-end">
                <button
                  type="button"
                  className={
                    hermesChanged ? "btn btn-primary" : "btn btn-secondary"
                  }
                  disabled={updateSettings.isPending}
                  aria-busy={updateSettings.isPending}
                  onClick={() => void saveHermesSettings()}
                >
                  {updateSettings.isPending ? "Saving…" : "Save Hermes settings"}
                </button>
              </div>
            </div>
          ) : null}

          <div className="rounded-md border border-hairline bg-canvas px-3 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-13 font-medium text-ink">
                  MCP listener enabled
                </p>
                <p className="mt-0.5 text-12 leading-relaxed text-muted">
                  {isOwner ? (
                    <>
                      A kill switch for new MCP requests. A deployment-level{" "}
                      <code className="mono text-12">MCP_ENABLED=false</code>{" "}
                      always wins, and revoking tokens never touches your
                      reminders.
                    </>
                  ) : (
                    "Workspace-wide switch. The owner controls it; your token stops working when the listener is off."
                  )}
                </p>
              </div>
              {isOwner ? (
                <Switch.Root
                  checked={Boolean(status?.enabled)}
                  disabled={toggle.isPending}
                  onCheckedChange={(checked) => void toggleListener(checked)}
                  aria-label="Enable MCP listener"
                  className="relative h-6 w-10 shrink-0 rounded-full before:absolute before:-inset-[10px] before:content-['']"
                >
                  <Switch.Thumb className="block h-5 w-5 translate-x-0.5 rounded-full transition-transform data-[state=checked]:translate-x-[18px]" />
                </Switch.Root>
              ) : (
                <StatusPill tone={status?.enabled ? "success" : "muted"}>
                  {status?.enabled ? "on" : "off"}
                </StatusPill>
              )}
            </div>
            <div className="mt-3">
              <Row
                label="Endpoint"
                value={
                  <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="mono text-12">{MCP_DEFAULT_URL}</span>
                    <span className="text-12 text-muted">
                      host-loopback fallback
                    </span>
                  </span>
                }
                status={
                  <StatusPill tone={status?.enabled ? "success" : "muted"}>
                    {status?.enabled ? "on" : "off"}
                  </StatusPill>
                }
              />
              <Row
                label="Tool surface"
                value={`${MCP_TOOL_NAMES.length} morrow_* tools · propose-first for structural changes`}
              />
              <Row
                label="Scope"
                value={
                  isOwner
                    ? "This account; members are isolated"
                    : "This account only"
                }
              />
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
              Minting, rotating, revoking, the kill switch, and changing
              Hermes settings need a fresh step-up confirmation. The password
              stays in this page only.
            </p>
          </div>

          <div className="mt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-13 font-semibold text-ink">Tokens</h4>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void mintToken()}
                disabled={rotate.isPending || !password}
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
              Rotating revokes every live token for this account, including a{" "}
              <code className="mono text-12">REMINDERS_MCP_TOKEN</code>{" "}
              bootstrap. Existing Hermes configs must be updated.
            </p>
            <div className="mt-3">
              <McpTokenList
                tokens={tokens}
                onRevoke={(token) => void revokeToken(token)}
                revokingId={revoke.isPending ? (revoke.variables ?? null) : null}
                timeZone={user?.timezone ?? undefined}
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
