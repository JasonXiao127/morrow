import { useRef, useState } from "react";
import { toast } from "sonner";
import { apiErrorMessage } from "@/api";
import type { PushStatus } from "@/lib/push";

export function useSettingsPushActions(push: PushStatus) {
  const [testBusy, setTestBusy] = useState(false);
  // Async subscribe/unsubscribe resolves after the hook publishes its latest
  // error, so read the newest prop instead of the pre-await closure.
  const pushRef = useRef(push);
  pushRef.current = push;

  const enableNotifications = async () => {
    // Never re-prompt after denial: Notification.requestPermission() after a
    // denial is a no-op in most browsers and an annoyance in all of them.
    if (push.permission === "denied") return;
    if (!push.secureContext) {
      toast.error("Push needs HTTPS", {
        description:
          "Open Morrow at its secure address before enabling notifications.",
      });
      return;
    }
    const result = await push.requestPermission();
    if (result === "granted") {
      const subscribedNow = await push.refresh();
      if (subscribedNow) {
        toast("Notifications allowed", {
          description: "This device is registered. Send a test ping to confirm.",
        });
      } else {
        toast("Notifications allowed", {
          description:
            "Permission granted but registration is missing — use “Finish device registration”.",
        });
      }
    } else if (result === "denied") {
      toast.error("Push is off", {
        description:
          "Re-enable notifications in your browser’s site settings, then return here.",
      });
    }
  };

  const finishRegistration = async () => {
    if (!push.secureContext) {
      toast.error("Push needs HTTPS", {
        description:
          "Open Morrow at its secure address before registering this device.",
      });
      return;
    }
    const subscription = await push.subscribe();
    await push.refresh();
    if (subscription) {
      toast.success("Device registered.", {
        description: "Send a test ping to confirm delivery.",
      });
    } else {
      toast.error("Registration failed", {
        description:
          pushRef.current.error ??
          "Push permission was not granted or no service worker is active.",
      });
    }
  };

  const removeDevice = async () => {
    const removed = await push.unsubscribe();
    await push.refresh();
    if (removed) {
      toast.success("Device removed.", {
        description: "This browser will no longer receive pushes.",
      });
    } else {
      toast.error("Could not remove this device.", {
        description: pushRef.current.error ?? undefined,
      });
    }
  };

  const sendTestPing = async () => {
    setTestBusy(true);
    try {
      const result = await push.sendTest();
      const sent = result.sent ?? 0;
      const failed = result.failed ?? 0;
      const disabled = result.disabled ?? 0;
      if (sent > 0) {
        toast.success(`Test push sent to ${sent} ${sent === 1 ? "device" : "devices"}.`, {
          description:
            failed + disabled > 0
              ? `${failed} failed, ${disabled} disabled. Check the ledger on a task.`
              : "It should arrive within seconds. Check the ledger on a task.",
        });
      } else {
        toast.error("Test push did not send.", {
          description:
            failed > 0 || disabled > 0
              ? `${failed} failed, ${disabled} disabled.`
              : "No push devices are registered for this account.",
        });
      }
    } catch (error) {
      toast.error(apiErrorMessage(error));
    } finally {
      setTestBusy(false);
    }
  };

  return {
    testBusy,
    enableNotifications,
    finishRegistration,
    removeDevice,
    sendTestPing,
  };
}

export type SettingsPushActions = ReturnType<typeof useSettingsPushActions>;
