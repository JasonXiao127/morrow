import type { ReactNode } from "react";
import {
  Bell,
  Clock,
  HardDrive,
  Info,
  KeyRound,
  Palette,
  PlugZap,
  Tag as TagIcon,
  UserRound,
} from "lucide-react";

export type SettingsSection =
  | "account"
  | "appearance"
  | "timezone"
  | "mcp"
  | "devices"
  | "tags"
  | "integrations"
  | "backup"
  | "about";

export const SECTIONS: Array<{
  id: SettingsSection;
  label: string;
  icon: ReactNode;
}> = [
  { id: "account", label: "Account", icon: <UserRound className="h-4 w-4" /> },
  { id: "appearance", label: "Appearance", icon: <Palette className="h-4 w-4" /> },
  { id: "timezone", label: "Timezone", icon: <Clock className="h-4 w-4" /> },
  { id: "mcp", label: "Hermes / MCP", icon: <PlugZap className="h-4 w-4" /> },
  { id: "devices", label: "Devices & notifications", icon: <Bell className="h-4 w-4" /> },
  { id: "tags", label: "Tags", icon: <TagIcon className="h-4 w-4" /> },
  { id: "integrations", label: "Integrations", icon: <KeyRound className="h-4 w-4" /> },
  { id: "backup", label: "Backup", icon: <HardDrive className="h-4 w-4" /> },
  { id: "about", label: "About", icon: <Info className="h-4 w-4" /> },
];

/** Global settings the server also restricts to the workspace owner. */
export const OWNER_ONLY_SECTIONS: ReadonlySet<SettingsSection> = new Set([
  "timezone",
  "mcp",
  "backup",
]);

/** Old `/settings?section=ai` links land on the MCP panel, not Account. */
export function resolveSection(value: string | null): SettingsSection {
  if (value === "ai") return "mcp";
  return SECTIONS.some((section) => section.id === value)
    ? (value as SettingsSection)
    : "account";
}
