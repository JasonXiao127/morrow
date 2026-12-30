import type { ReactNode } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { Panel } from "@/components/settings/SettingsPrimitives";
import type { ThemePreference } from "@/lib/theme";

const PREVIEW_PALETTES = {
  light: {
    sheet: "#f8f2e6",
    sidebar: "#e9dfce",
    line: "#ddd1bd",
    accent: "#b3401a",
  },
  dark: {
    sheet: "#221d17",
    sidebar: "#17130f",
    line: "#3a3127",
    accent: "#e07a4e",
  },
} as const;

function ThemePreview({ id }: { id: ThemePreference }) {
  if (id === "system") {
    return (
      <span
        aria-hidden="true"
        className="relative block h-10 w-16 overflow-hidden rounded-[5px] border border-hairline-strong shadow-sm"
        style={{ background: PREVIEW_PALETTES.light.sheet }}
      >
        <span
          className="absolute inset-0"
          style={{
            background: PREVIEW_PALETTES.dark.sheet,
            clipPath: "polygon(100% 0, 100% 100%, 0 100%)",
          }}
        />
        <span
          className="absolute bottom-1.5 left-1.5 h-1.5 w-1.5 rounded-full"
          style={{ background: PREVIEW_PALETTES.light.accent }}
        />
        <span
          className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full"
          style={{ background: PREVIEW_PALETTES.dark.accent }}
        />
      </span>
    );
  }
  const palette =
    id === "light" ? PREVIEW_PALETTES.light : PREVIEW_PALETTES.dark;
  return (
    <span
      aria-hidden="true"
      className="relative block h-10 w-16 overflow-hidden rounded-[5px] border border-hairline-strong shadow-sm"
      style={{ background: palette.sheet }}
    >
      <span
        className="absolute inset-y-0 left-0 w-[30%] border-r"
        style={{ background: palette.sidebar, borderColor: palette.line }}
      />
      <span
        className="absolute left-[42%] top-2.5 h-1 w-5 rounded-full"
        style={{ background: palette.line }}
      />
      <span
        className="absolute left-[42%] top-[18px] h-1 w-3.5 rounded-full"
        style={{ background: palette.line }}
      />
      <span
        className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full"
        style={{ background: palette.accent }}
      />
    </span>
  );
}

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
    {
      id: "light",
      label: "Paper",
      icon: <Sun className="h-4 w-4" aria-hidden="true" />,
    },
    {
      id: "dark",
      label: "Lamp",
      icon: <Moon className="h-4 w-4" aria-hidden="true" />,
    },
    {
      id: "system",
      label: "System",
      icon: <Monitor className="h-4 w-4" aria-hidden="true" />,
    },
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
              className="flex min-h-28 flex-col items-center justify-center gap-2 rounded-md border border-hairline bg-canvas p-2 text-12 text-muted hover:border-hairline-strong aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-accent"
            >
              <ThemePreview id={option.id} />
              <span className="flex items-center gap-1.5">
                {option.icon}
                {option.label}
              </span>
            </button>
          ))}
        </div>
      </Panel>
    </div>
  );
}
