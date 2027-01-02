import { LogOut } from "lucide-react";
import {
  PasswordPanel,
  PeoplePanel,
  SessionsPanel,
} from "@/components/SettingsExtras";
import {
  Panel,
  Row,
  StatusPill,
} from "@/components/settings/SettingsPrimitives";
import type { useAppData, useUpdateSettings } from "@/lib/queries";
import { localTimeFor } from "@/lib/timezone";
import { initials } from "@/lib/utils";
import { userDisplayName } from "@/lib/format";
import type { SettingsAccountState } from "./useSettingsAccount";

export function SettingsAccountSection({
  account,
  isOwner,
  perUserMcp,
  user,
  settings,
  zones,
  detected,
  updateSettings,
}: {
  account: SettingsAccountState;
  isOwner: boolean;
  perUserMcp: boolean;
  user: ReturnType<typeof useAppData>["user"];
  settings: ReturnType<typeof useAppData>["settings"];
  zones: string[];
  detected: string;
  updateSettings: ReturnType<typeof useUpdateSettings>;
}) {
  const {
    accountTimezone,
    setAccountTimezone,
    signingOut,
    weekStartsOn,
    setWeekStartsOn,
    defaultRemindTime,
    setDefaultRemindTime,
    updateMyTimezone,
    signOut,
  } = account;

  const savedAccountTimezone = user?.timezone || detected;
  const timezoneDirty = accountTimezone !== savedAccountTimezone;
  const savedWeekStartsOn = settings["weekStartsOn"] === 1 ? 1 : 0;
  const savedDefaultRemindTime =
    typeof settings["defaultRemindTime"] === "string"
      ? (settings["defaultRemindTime"] as string)
      : "09:00";
  const preferencesDirty =
    weekStartsOn !== savedWeekStartsOn ||
    defaultRemindTime !== savedDefaultRemindTime;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="serif text-22">Account</h2>
        <p className="mt-1 text-13 text-muted">
          Profile, timezone, and workspace accounts.
        </p>
      </div>

      <Panel title="Signed in">
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex h-11 w-11 items-center justify-center rounded-full border border-hairline bg-accent-soft text-13 font-semibold text-accent">
            {initials(userDisplayName(user))}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-13 font-medium text-ink">
              {userDisplayName(user)}
            </p>
            <p className="truncate text-12 text-muted">
              {user?.email || "Local account · no email"}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone="success">Local</StatusPill>
            <button
              type="button"
              className="btn btn-danger shrink-0"
              onClick={() => void signOut()}
              disabled={signingOut}
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              {signingOut ? "Signing out…" : "Sign out"}
            </button>
          </div>
        </div>
        <div className="mt-4">
          <Row label="Username" value={user?.username || "owner"} />
          <Row label="Session" value="7-day idle · 30-day absolute" />
          <Row label="Workspace" value="Self-hosted · private accounts" />
        </div>
      </Panel>

      <Panel title="Preferences">
        <div>
          <label htmlFor="account-timezone" className="field-label">
            Account timezone
          </label>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <select
              id="account-timezone"
              className="select w-full min-w-0 flex-1"
              value={accountTimezone}
              onChange={(event) =>
                setAccountTimezone(event.target.value)
              }
            >
              {zones.map((zone) => (
                <option key={zone} value={zone}>
                  {zone.replace(/_/g, " ")}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={
                timezoneDirty ? "btn btn-primary" : "btn btn-secondary"
              }
              onClick={() =>
                updateMyTimezone.mutate(accountTimezone)
              }
              disabled={updateMyTimezone.isPending || !timezoneDirty}
              aria-busy={updateMyTimezone.isPending}
            >
              {updateMyTimezone.isPending ? "Saving…" : "Save timezone"}
            </button>
          </div>
          <p className="mt-2 text-12 leading-relaxed text-muted">
            Your reminders, recurrence fallback and shared-list quiet
            hours are resolved in this zone. {localTimeFor(accountTimezone)} now.
          </p>
        </div>
        {isOwner || perUserMcp ? (
          <div className="mt-5 border-t border-hairline pt-4">
            <p className="text-13 font-semibold text-ink">
              Calendar & reminders
            </p>
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <label className="grid gap-1">
                <span className="field-label">Week starts on</span>
                <select
                  className="select"
                  value={weekStartsOn}
                  onChange={(event) =>
                    setWeekStartsOn(
                      event.target.value === "1" ? 1 : 0,
                    )
                  }
                >
                  <option value={0}>Sunday</option>
                  <option value={1}>Monday</option>
                </select>
              </label>
              <label className="grid gap-1">
                <span className="field-label">
                  Default reminder time
                </span>
                <input
                  type="time"
                  className="input date-input max-w-[160px]"
                  value={defaultRemindTime}
                  onChange={(event) =>
                    setDefaultRemindTime(event.target.value)
                  }
                />
              </label>
            </div>
            <div className="mt-2 flex justify-end">
              <button
                type="button"
                className={
                  preferencesDirty ? "btn btn-primary" : "btn btn-secondary"
                }
                disabled={updateSettings.isPending || !preferencesDirty}
                onClick={() =>
                  updateSettings.mutate({
                    weekStartsOn,
                    defaultRemindTime,
                  })
                }
              >
                Save preferences
              </button>
            </div>
          </div>
        ) : null}
      </Panel>

      <PasswordPanel />

      <SessionsPanel />

      {isOwner ? <PeoplePanel /> : null}
    </div>
  );
}
