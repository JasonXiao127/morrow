import { Link } from "@tanstack/react-router";
import { ShieldCheck, Smartphone } from "lucide-react";
import { UpdateAvailable } from "@/components/UpdateAvailable";
import {
  Panel,
  Row,
} from "@/components/settings/SettingsPrimitives";

export function SettingsAboutSection({
  standalone,
}: {
  standalone: boolean;
}) {
  return (
    <div className="space-y-4">
      <div>
        <h2 className="serif text-22">About</h2>
        <p className="mt-1 text-13 text-muted">
          A small, self-hosted reminder app. No feed, no algorithm.
        </p>
      </div>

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
