/**
 * Hermes / MCP administration (ADR-01, ADR-06).
 *
 * The server exposes `/api/mcp*` without the removed assistant service. Tokens
 * are write-only: the plaintext is returned once by rotate, stored only as a
 * SHA-256 hash, and never echoed by status. In per-user mode a member manages
 * their own bearer; the listener kill switch remains owner-only.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiErrorMessage, apiFetch } from "@/api";

export interface McpToken {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface McpStatus {
  enabled: boolean;
  tenancy: "owner" | "per_user";
  tokens: McpToken[];
}

export interface McpRotateResult {
  token: string;
  tokenId: string;
  scopes: string[];
}

/**
 * Whether this session may open proposals and Plan my day. The owner always
 * can; a member only when the workspace explicitly runs per-user tenancy.
 * Missing or malformed tenancy data stays owner-only.
 */
export function canUseMcpProposals(
  bootstrap?: {
    mcpTenancy?: "owner" | "per_user";
    user?: { role?: string | null } | null;
  } | null,
  user?: { role?: string | null } | null,
): boolean {
  const role = user?.role ?? bootstrap?.user?.role;
  return role === "owner" || bootstrap?.mcpTenancy === "per_user";
}

/** The exact tool surface Hermes is allowed to carry (no delete/shell/web). */
export const MCP_TOOL_NAMES = [
  "reminders_list",
  "reminders_get",
  "reminders_search",
  "reminders_lists",
  "reminders_day",
  "reminders_create",
  "reminders_update",
  "reminders_complete",
  "reminders_snooze",
  "reminders_skip",
  "reminders_propose",
] as const;

export const MCP_DEFAULT_URL = "http://127.0.0.1:3001/mcp";

export const mcpApi = {
  status(): Promise<McpStatus> {
    return apiFetch("/mcp/status");
  },

  toggle(
    enabled: boolean,
  ): Promise<{ ok: boolean; enabled: boolean; running: boolean }> {
    return apiFetch("/mcp", { method: "PATCH", body: { enabled } });
  },

  rotateToken(): Promise<McpRotateResult> {
    return apiFetch("/mcp/tokens/rotate", { method: "POST" });
  },

  revokeToken(id: string): Promise<{ revoked: boolean }> {
    return apiFetch(`/mcp/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },
};

export const mcpKeys = {
  status: ["mcp", "status"] as const,
};

export function useMcpStatus(enabled = true) {
  return useQuery({
    queryKey: mcpKeys.status,
    queryFn: () => mcpApi.status(),
    staleTime: 10_000,
    retry: false,
    enabled,
  });
}

export function useToggleMcp() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => mcpApi.toggle(enabled),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: mcpKeys.status });
      if (result.enabled && !result.running) {
        toast.warning("MCP setting saved, but the listener is not running.", {
          description:
            "Check MCP_HOST/MCP_PORT and the server logs, then try again.",
        });
        return;
      }
      toast.success(result.enabled ? "MCP listener enabled." : "MCP listener disabled.", {
        description: result.enabled
          ? "A deployment-level MCP_ENABLED=false still wins on restart."
          : "Tasks, reminders, push, and proposals are untouched.",
      });
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}

export function useRotateMcpToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => mcpApi.rotateToken(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: mcpKeys.status });
      toast.success("Token minted.", {
        description: "Copy it now — Morrow stores only its hash.",
      });
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}

export function useRevokeMcpToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => mcpApi.revokeToken(id),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: mcpKeys.status });
      toast.success(result.revoked ? "Token revoked." : "Token was already revoked.");
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}

/** Copyable Hermes snippet with the exact URL, bearer, and 11 tools. */
export function hermesConfigSnippet(
  token: string | null = null,
  url: string = MCP_DEFAULT_URL,
): string {
  const authorization = token ? `Bearer ${token}` : "Bearer <token>";
  return [
    "mcp_servers:",
    "  morrow:",
    `    url: "${url}"`,
    "    headers:",
    `      Authorization: "${authorization}"`,
    "    tools:",
    "      include:",
    ...MCP_TOOL_NAMES.map((name) => `        - ${name}`),
  ].join("\n");
}

/** Clipboard API first; a hidden textarea keeps non-secure/test clients working. */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    return copied;
  } catch {
    return false;
  }
}
