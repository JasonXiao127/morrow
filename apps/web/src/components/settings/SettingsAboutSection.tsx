import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import {
  Monitor,
  Moon,
  ShieldCheck,
  Smartphone,
  Sun,
} from "lucide-react";
import { UpdateAvailable } from "@/components/UpdateAvailable";
import {
  Panel,
  Row,
} from "@/components/settings/SettingsPrimitives";
import type { ThemePreference } from "@/lib/theme";

export function SettingsAboutSection({
  preference,
  setPreference,
  standalone,
}: {
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => void;
  standalone: boolean;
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
          <Row label="Mode" value={standalone ? "Installed PWA" : "Browser"} />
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
  );
}
