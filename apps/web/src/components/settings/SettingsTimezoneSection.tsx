import { Panel } from "@/components/settings/SettingsPrimitives";
import type { useAppData, useUpdateSettings } from "@/lib/queries";
import { localTimeFor } from "@/lib/timezone";
import type { SettingsAccountState } from "./useSettingsAccount";

export function SettingsTimezoneSection({
  account,
  settings,
  updateSettings,
  zones,
}: {
  account: SettingsAccountState;
  settings: ReturnType<typeof useAppData>["settings"];
  updateSettings: ReturnType<typeof useUpdateSettings>;
  zones: string[];
}) {
  const { timezone, setTimezone, saveTimezone } = account;

  return (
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
          <p className="text-12 text-muted">
            Local time now ·{" "}
            <span className="text-ink-soft">
              {timezone.replace(/_/g, " ")}
            </span>
          </p>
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
  );
}
