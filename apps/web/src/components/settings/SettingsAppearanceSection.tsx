import type { ReactNode } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { Panel } from "@/components/settings/SettingsPrimitives";
import type { ThemePreference } from "@/lib/theme";

export function SettingsAppearanceSection({
  preference,
  setPreference,
}: {
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => void;
}) {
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
    <div className="space-y-4">
      <div>
        <h2 className="serif text-22">Appearance</h2>
        <p className="mt-1 text-13 text-muted">
          Choose a theme or follow the system setting.
        </p>
      </div>

      <Panel
        title="Theme"
        description="Theme follows the system unless you choose otherwise."
      >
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
    </div>
  );
}
