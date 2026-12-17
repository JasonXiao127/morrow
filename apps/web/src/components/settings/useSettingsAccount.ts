import { useEffect, useRef, useState } from "react";
import type { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import {
  useUpdateAccountTimezone,
  useUpdateSettings,
  type useAppData,
} from "@/lib/queries";
import { endSession } from "@/lib/session";

export function useSettingsAccount({
  settings,
  user,
  detected,
  updateSettings,
  navigate,
}: {
  settings: ReturnType<typeof useAppData>["settings"];
  user: ReturnType<typeof useAppData>["user"];
  detected: string;
  updateSettings: ReturnType<typeof useUpdateSettings>;
  navigate: ReturnType<typeof useNavigate>;
}) {
  const [timezone, setTimezone] = useState(
    () => settings.timezone || detected,
  );
  const [accountTimezone, setAccountTimezone] = useState(
    () => user?.timezone || detected,
  );
  const [signingOut, setSigningOut] = useState(false);
  const signingOutRef = useRef(false);
  const savedWeekStartsOn = settings["weekStartsOn"] === 1 ? 1 : 0;
  const savedDefaultRemindTime =
    typeof settings["defaultRemindTime"] === "string"
      ? (settings["defaultRemindTime"] as string)
      : "09:00";
  const [weekStartsOn, setWeekStartsOn] = useState(savedWeekStartsOn);
  const [defaultRemindTime, setDefaultRemindTime] = useState(
    savedDefaultRemindTime,
  );

  useEffect(() => {
    setTimezone(settings.timezone || detected);
  }, [detected, settings.timezone]);

  useEffect(() => {
    setAccountTimezone(user?.timezone || detected);
  }, [detected, user?.timezone]);

  useEffect(() => {
    setWeekStartsOn(savedWeekStartsOn);
  }, [savedWeekStartsOn]);

  useEffect(() => {
    setDefaultRemindTime(savedDefaultRemindTime);
  }, [savedDefaultRemindTime]);

  // Account timezone queues offline (settings.patch target "me") via the
  // shared hook; online behavior (toast + bootstrap refresh) is unchanged.
  const updateMyTimezone = useUpdateAccountTimezone();

  const saveTimezone = async () => {
    try {
      await updateSettings.mutateAsync({ timezone });
    } catch {
      // The mutation surfaces a toast.
    }
  };

  const signOut = async () => {
    if (signingOutRef.current) return;
    signingOutRef.current = true;
    setSigningOut(true);
    try {
      await endSession();
      toast.success("Signed out.");
      void navigate({ to: "/login", replace: true });
    } catch {
      toast.error("Could not sign out", {
        description: "Check your connection and try again.",
      });
    } finally {
      signingOutRef.current = false;
      setSigningOut(false);
    }
  };

  return {
    timezone,
    setTimezone,
    accountTimezone,
    setAccountTimezone,
    signingOut,
    weekStartsOn,
    setWeekStartsOn,
    defaultRemindTime,
    setDefaultRemindTime,
    updateMyTimezone,
    saveTimezone,
    signOut,
  };
}

export type SettingsAccountState = ReturnType<typeof useSettingsAccount>;
