import { useCallback, useEffect, useState } from "react";
import { requestPersistentStorage } from "./storage";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let initialized = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function isIos(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

function isAndroid(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Android/.test(navigator.userAgent);
}

/**
 * Chrome/Firefox on iOS (CriOS/FxiOS) are not Safari: their "Add to Home
 * Screen" only bookmarks the page — no installable standalone app and no
 * Web Push. Detect them so the install help can route to Safari instead
 * of showing steps that cannot work there.
 */
export function isIosThirdPartyBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  return /CriOS|FxiOS/.test(navigator.userAgent) && isIos();
}

export type InstallPlatform = "ios" | "android" | "desktop";

/** Called once from main.tsx so the install prompt is captured app-wide. */
export function initInstallPrompt(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    notify();
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    notify();
    // Install is a strong "keep this app's data" signal: retry persistence
    // (silent — persist() never prompts) so the offline outbox survives.
    void requestPersistentStorage();
  });

  const media = window.matchMedia("(display-mode: standalone)");
  media.addEventListener("change", () => {
    notify();
    if (media.matches) void requestPersistentStorage();
  });
}

export function useInstallPrompt(): {
  available: boolean;
  installed: boolean;
  ios: boolean;
  iosThirdParty: boolean;
  android: boolean;
  platform: InstallPlatform;
  promptInstall: () => Promise<"accepted" | "dismissed" | "unavailable">;
} {
  const [available, setAvailable] = useState(Boolean(deferredPrompt));
  const [installed, setInstalled] = useState(isStandalone);
  const ios = isIos();
  const iosThirdParty = isIosThirdPartyBrowser();
  const android = !ios && isAndroid();

  useEffect(() => {
    initInstallPrompt();
    const update = () => {
      setAvailable(Boolean(deferredPrompt));
      setInstalled(isStandalone());
    };
    listeners.add(update);
    update();
    return () => {
      listeners.delete(update);
    };
  }, []);

  const promptInstall = useCallback(async () => {
    if (!deferredPrompt) return "unavailable" as const;
    await deferredPrompt.prompt();
    const choice = await deferredPrompt.userChoice;
    if (choice.outcome === "accepted") {
      deferredPrompt = null;
      notify();
      void requestPersistentStorage();
    }
    return choice.outcome;
  }, []);

  return {
    available,
    installed,
    ios,
    iosThirdParty,
    android,
    platform: ios ? "ios" : android ? "android" : "desktop",
    promptInstall,
  };
}
