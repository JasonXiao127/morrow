import { useMemo } from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { PageHeader } from "@/components/PageHeader";
import {
  CalendarIntegrationPanel,
  CaptureTokensPanel,
  TagsSettingsPanel,
} from "@/components/SettingsExtras";
import { HermesMcpPanel } from "@/components/settings/HermesMcpPanel";
import { OwnerOnlyNotice } from "@/components/settings/SettingsPrimitives";
import { SettingsAboutSection } from "@/components/settings/SettingsAboutSection";
import { SettingsAccountSection } from "@/components/settings/SettingsAccountSection";
import { SettingsAppearanceSection } from "@/components/settings/SettingsAppearanceSection";
import { SettingsBackupSection } from "@/components/settings/SettingsBackupSection";
import { SettingsDevicesSection } from "@/components/settings/SettingsDevicesSection";
import { SettingsTimezoneSection } from "@/components/settings/SettingsTimezoneSection";
import {
  OWNER_ONLY_SECTIONS,
  SECTIONS,
  resolveSection,
  type SettingsSection,
} from "@/components/settings/SettingsConfig";
import { useSettingsAccount } from "@/components/settings/useSettingsAccount";
import { useSettingsBackup } from "@/components/settings/useSettingsBackup";
import { useSettingsDevices } from "@/components/settings/useSettingsDevices";
import { useSettingsPushActions } from "@/components/settings/useSettingsPushActions";
import { useOnline } from "@/lib/hooks";
import { usePushStatus } from "@/lib/push";
import { useAppData, useUpdateSettings } from "@/lib/queries";
import { useTheme } from "@/lib/theme";
import { detectedTimezone, timezoneList } from "@/lib/timezone";
import { cn } from "@/lib/utils";

export function SettingsPage() {
  const navigate = useNavigate();
  const searchString = useRouterState({
    select: (state) => state.location.searchStr,
  });
  const requestedSection = new URLSearchParams(searchString).get("section");
  const section: SettingsSection = resolveSection(requestedSection);

  const { user, settings, bootstrap } = useAppData();
  const isOwner = user?.role === "owner";
  const perUserMcp = bootstrap?.mcpTenancy === "per_user";
  const visibleSections = SECTIONS.filter(
    (item) =>
      isOwner ||
      !OWNER_ONLY_SECTIONS.has(item.id) ||
      (item.id === "mcp" && perUserMcp),
  );
  const queryClient = useQueryClient();
  const updateSettings = useUpdateSettings();
  const push = usePushStatus();
  const online = useOnline();
  const devices = useSettingsDevices({ section });
  const { preference, setPreference } = useTheme();
  const zones = useMemo(timezoneList, []);
  const detected = useMemo(detectedTimezone, []);
  const account = useSettingsAccount({
    settings,
    user,
    detected,
    updateSettings,
    navigate,
  });
  const pushActions = useSettingsPushActions(push);
  const backup = useSettingsBackup({ isOwner, section, queryClient });

  const goToSection = (next: SettingsSection) => {
    void navigate({
      to: "/settings",
      search: { section: next },
      replace: true,
    });
  };

  return (
    <div className="mx-auto w-full max-w-5xl px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8">
      <PageHeader
        eyebrow={<span className="label-caps">Morrow · v1.1</span>}
        title="Settings"
        description="Manage your account, sync, and notifications."
      />

      <div className="mt-6 grid gap-7 md:grid-cols-[190px_minmax(0,1fr)]">
        <nav
          aria-label="Settings sections"
          className="min-w-0 md:sticky md:top-6 md:self-start"
        >
          <ul className="scroll-fade-x flex gap-1 overflow-x-auto pb-1 md:[-webkit-mask-image:none] md:mask-none md:flex-col md:overflow-visible md:pb-0 md:pr-0">
            {visibleSections.map((item) => {
              const active = section === item.id;
              return (
                <li key={item.id} className="shrink-0 md:w-full">
                  <button
                    type="button"
                    onClick={() => goToSection(item.id)}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "flex min-h-11 w-full items-center gap-2 whitespace-nowrap rounded-md px-3 text-13 transition-colors",
                      active
                        ? "bg-accent-soft font-semibold text-accent"
                        : "text-muted hover:bg-selection hover:text-ink",
                    )}
                  >
                    <span aria-hidden="true">{item.icon}</span>
                    {item.label}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="min-w-0">
          {!isOwner &&
          OWNER_ONLY_SECTIONS.has(section) &&
          !(section === "mcp" && perUserMcp) ? (
            <OwnerOnlyNotice
              title={
                section === "mcp"
                  ? "Hermes / MCP"
                  : section === "backup"
                    ? "Backup"
                    : "Timezone"
              }
            />
          ) : null}

          {section === "account" ? (
            <SettingsAccountSection
              account={account}
              isOwner={isOwner}
              perUserMcp={perUserMcp}
              user={user}
              settings={settings}
              zones={zones}
              detected={detected}
              updateSettings={updateSettings}
            />
          ) : null}

          {section === "appearance" ? (
            <SettingsAppearanceSection
              preference={preference}
              setPreference={setPreference}
            />
          ) : null}

          {isOwner && section === "timezone" ? (
            <SettingsTimezoneSection
              account={account}
              settings={settings}
              updateSettings={updateSettings}
              zones={zones}
            />
          ) : null}

          {section === "mcp" && (isOwner || perUserMcp) ? (
            <div className="space-y-4">
              <div>
                <h2 className="serif text-22">Hermes / MCP</h2>
                <p className="mt-1 text-13 text-muted">
                  Optional. Reminders, recurrence, push, CalDAV, and backups
                  keep working with MCP disabled and no AI runtime.
                </p>
              </div>
              <HermesMcpPanel isOwner={isOwner} />
            </div>
          ) : null}

          {section === "devices" ? (
            <SettingsDevicesSection
              devices={devices}
              pushActions={pushActions}
              push={push}
              online={online}
              bootstrap={bootstrap}
              isOwner={isOwner}
            />
          ) : null}

          {section === "tags" ? (
            <div className="space-y-4">
              <div>
                <h2 className="serif text-22">Tags</h2>
                <p className="mt-1 text-13 text-muted">
                  Group reminders across lists with reusable labels.
                </p>
              </div>
              <TagsSettingsPanel hideTitle />
            </div>
          ) : null}

          {section === "integrations" ? (
            <div className="space-y-4">
              <div>
                <h2 className="serif text-22">Integrations</h2>
                <p className="mt-1 text-13 text-muted">
                  Capture reminders from Shortcuts, Siri, voice, and scripts.
                </p>
              </div>
              <CaptureTokensPanel />

              <CalendarIntegrationPanel />
            </div>
          ) : null}

          {isOwner && section === "backup" ? (
            <SettingsBackupSection backup={backup} />
          ) : null}

          {section === "about" ? (
            <SettingsAboutSection standalone={push.standalone} />
          ) : null}
        </div>
      </div>
    </div>
  );
}
